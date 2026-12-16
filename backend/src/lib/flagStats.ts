import type { ExperimentMetric, ExperimentResults, ExperimentVariantStat, Flag, FlagUsage, Goal } from '../contract';
import { parseRange, pickBucket } from './analytics';
import { query } from './db';
import { fieldExpression, flaggedSql } from './filters';
import { getFlag } from './flags';
import { listGoals, matchedEvents } from './goals';
import { HttpError } from './http';
import { projectRetention } from './retention';
import { chances, mean, propTest, sampleSize, srm, uplift, welch, wilson, type Moments } from './stats';
import { rawQuery } from './store/duck';

/**
 * Usage of feature flags and results of experiments, from the custom events the SDK sends when a visitor was exposed
 * (sdk/src/flags): `feature_flag` {flag_id, flag_key, value, rule} and `experiment_exposure` {experiment_id,
 * experiment_key, variant}, once per session. Other events are joined to them by session (flags) or by the bucketing
 * unit (experiments: the browser's anon id, or the user id): only what happened after the first exposure counts.
 */

const DAY = 86_400_000;
const MIN_USERS = 100;
const MIN_DAYS = 7;
const DIMENSIONS = ['device', 'browser', 'country'] as const;
const prop = (k: string) => `json_extract_string(props, '$."props"."${k}"')`;

// ---------------------------------------------------------------- flags

/** GET /flags/{id}/usage?from&to: who was exposed to the flag, to which value, where, and whether it hurt. */
export async function flagUsage(pid: string, id: string, p: Record<string, string | undefined>): Promise<FlagUsage> {
  const flag = await getFlag(pid, id);
  if (flag.kind !== 'flag') throw new HttpError(400, 'Usage is for flags; experiments have results');
  const r = parseRange(p, 7 * DAY);
  const bucket = pickBucket(r);
  const params: unknown[] = [pid, r.from, r.to, id];
  const x = `x AS (
      SELECT session_id, anon_id, ts, path, device, browser, country, ${prop('value')} AS v, TRY_CAST(${prop('rule')} AS INTEGER) AS rule
        FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND type = 'custom' AND name = 'feature_flag'
         AND ${prop('flag_id')} = $4 AND session_id IS NOT NULL${flaggedSql(p)})`;
  const q = <T>(sql: string, extra: unknown[] = []) => rawQuery<T>(pid, r, `WITH ${x} ${sql}`, [...params, ...extra]);
  const [values, series, rules, pages, breakdown, health, last] = await Promise.all([
    q<{ v: string; sessions: number; users: number }>('SELECT v, count(DISTINCT session_id)::int AS sessions, count(DISTINCT anon_id)::int AS users FROM x GROUP BY v ORDER BY v'),
    q<{ b: number; v: string; n: number }>(
      'SELECT floor(extract(epoch from (ts - $2::TIMESTAMP)) / $5::double)::int AS b, v, count(DISTINCT session_id)::int AS n FROM x GROUP BY 1, 2', [bucket]),
    q<{ rule: number | null; n: number }>('SELECT rule, count(DISTINCT session_id)::int AS n FROM x GROUP BY 1 ORDER BY 2 DESC'),
    q<{ path: string; n: number }>('SELECT path, count(DISTINCT session_id)::int AS n FROM x WHERE path IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 10'),
    q<{ dim: string; key: string | null; v: string; n: number }>(DIMENSIONS.map((d) =>
      `SELECT '${d}' AS dim, ${d} AS key, v, count(DISTINCT session_id)::int AS n FROM x GROUP BY 2, 3`).join(' UNION ALL ')),
    // sessions per value with an error / a failed request after their first exposure
    q<{ v: string; sessions: number; err: number; failed: number }>(
      `, s AS (SELECT session_id, arg_min(v, ts) AS v, min(ts) AS t0 FROM x GROUP BY 1),
         bad AS (SELECT s.session_id, max(CASE WHEN e.type = 'error' THEN 1 ELSE 0 END) AS err, max(CASE WHEN e.type = 'http_error' THEN 1 ELSE 0 END) AS failed
                   FROM events e JOIN s ON e.session_id = s.session_id AND e.ts >= s.t0
                  WHERE e.project_id = $1 AND e.ts >= $2 AND e.ts < $3 AND e.type IN ('error', 'http_error') GROUP BY 1)
       SELECT s.v, count(*)::int AS sessions, coalesce(sum(bad.err), 0)::int AS err, coalesce(sum(bad.failed), 0)::int AS failed
         FROM s LEFT JOIN bad USING (session_id) GROUP BY 1`),
    q<{ last: Date | null }>('SELECT max(ts) AS last FROM x'),
  ]);
  const starts = Math.floor(r.from.getTime() / 1000 / bucket) * bucket * 1000;
  const n = Math.ceil((r.to.getTime() - starts) / 1000 / bucket);
  const buckets = Array.from({ length: Math.max(0, n) }, (_, i) => ({ t: new Date(r.from.getTime() + i * bucket * 1000).toISOString(), values: {} as Record<string, number> }));
  for (const s of series) if (s.b >= 0 && s.b < buckets.length && s.v) buckets[s.b].values[s.v] = s.n;
  const byDim = DIMENSIONS.map((d) => {
    const rows = new Map<string, Record<string, number>>();
    for (const b of breakdown) {
      if (b.dim !== d || !b.v) continue;
      const k = b.key ?? 'Unknown';
      rows.set(k, { ...rows.get(k), [b.v]: b.n });
    }
    const list = [...rows].map(([key, values]) => ({ key, values }));
    list.sort((a, b) => sum(b.values) - sum(a.values));
    return { dimension: d, rows: list.slice(0, 10) };
  });
  const total = await rawQuery<{ sessions: number; users: number }>(pid, r,
    `WITH ${x} SELECT count(DISTINCT session_id)::int AS sessions, count(DISTINCT anon_id)::int AS users FROM x`, params);
  return {
    from: r.from.toISOString(), to: r.to.toISOString(),
    sessions: total[0]?.sessions ?? 0, users: total[0]?.users ?? 0,
    lastExposureAt: last[0]?.last ? new Date(last[0].last).toISOString() : null,
    values: values.filter((v) => v.v).map((v) => ({ value: v.v, sessions: v.sessions, users: v.users })),
    series: buckets, bucket,
    rules: rules.map((x) => ({ rule: x.rule ?? -1, sessions: x.n })),
    pages: pages.map((x) => ({ path: x.path, sessions: x.n })),
    breakdown: byDim,
    health: health.filter((h) => h.v).map((h) => ({ value: h.v, sessions: h.sessions, errorSessions: h.err, failedSessions: h.failed })),
  };
}

const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);

// ---------------------------------------------------------------- experiments

/** The window results cover: from the start (cut off at the raw retention) to the end, or the caller's range. */
async function window(pid: string, f: Flag, p: Record<string, string | undefined>, now = Date.now()) {
  if (p.from || p.to) return { ...parseRange(p, 30 * DAY), clamped: false };
  const days = await projectRetention(pid);
  const keep = now - days * DAY;
  const start = f.startedAt ? Date.parse(f.startedAt) : now - 30 * DAY;
  const end = f.endedAt ? Date.parse(f.endedAt) : now;
  const from = new Date(Math.max(start, keep));
  return { from, to: new Date(Math.max(end, from.getTime() + 60_000)), clamped: start < keep };
}

const cache = new Map<string, { at: number; v: ExperimentResults }>();

/** GET /flags/{id}/results?from&to[&mde]: per-variant exposures, goals, guardrails and their statistics. */
export async function experimentResults(pid: string, id: string, p: Record<string, string | undefined>): Promise<ExperimentResults> {
  const f = await getFlag(pid, id);
  if (f.kind !== 'experiment') throw new HttpError(400, 'Results are for experiments; flags have usage');
  const mde = Math.min(Math.max(Number(p.mde) || 0.1, 0.01), 5);
  const key = `${pid}|${id}|${f.updatedAt}|${p.from ?? ''}|${p.to ?? ''}|${mde}|${p.bots ?? ''}|${p.dev ?? ''}`;
  const hit = cache.get(key);
  if (hit && hit.at > Date.now() - 60_000) return hit.v;
  const v = await compute(pid, f, p, mde);
  cache.set(key, { at: Date.now(), v });
  if (cache.size > 500) cache.delete(cache.keys().next().value!);
  return v;
}

interface UnitRow { v: string; users: number }

async function compute(pid: string, f: Flag, p: Record<string, string | undefined>, mde: number): Promise<ExperimentResults> {
  const w = await window(pid, f, p);
  const unit = (a = '') => (f.unit === 'user' ? `coalesce(${a}user_id, ${a}anon_id)` : `${a}anon_id`);
  const allGoals = await listGoals(pid);
  const pick = (gid: string | null | undefined) => allGoals.find((g) => g.id === gid);
  const primary = pick(f.goals.primary);
  const secondary = f.goals.secondary.map(pick).filter((g): g is Goal => !!g);
  const valueGoal = f.goals.value ? pick(f.goals.value.goal) : undefined;
  // index 0 is the primary goal (or a goal that matches nothing), then the secondary ones, then the value goal
  const goals: Goal[] = [primary ?? { id: '', name: '', filters: [{ field: 'type', op: 'eq', value: '__none__' }], steps: [], createdBy: '', createdAt: '' }, ...secondary];
  const valueIdx = valueGoal ? goals.push(valueGoal) - 1 : -1;

  const params: unknown[] = [pid, w.from, w.to, f.id];
  const goalSql = matchedEvents(goals, params, '');
  const valueSql = f.goals.value && valueIdx >= 0 ? `TRY_CAST(${fieldExpression('events', f.goals.value.field, params)} AS DOUBLE)` : 'NULL';
  // x: first exposure per unit and variant; u: units seen in exactly one variant; g: goal events (with the value);
  // ev: their events from the exposure session on (`after`: from the exposure on; session metrics take the whole session)
  const base = `
    x AS (SELECT ${unit()} AS uid, ${prop('variant')} AS v, min(ts) AS t0, arg_min(session_id, ts) AS sid,
                 arg_min(device, ts) AS device, arg_min(browser, ts) AS browser, arg_min(country, ts) AS country
            FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND type = 'custom' AND name = 'experiment_exposure'
             AND ${prop('experiment_id')} = $4 AND ${unit()} IS NOT NULL AND ${prop('variant')} IS NOT NULL${flaggedSql(p)}
           GROUP BY 1, 2),
    nv AS (SELECT uid, count(*) AS n FROM x GROUP BY 1),
    u AS (SELECT x.* FROM x JOIN nv USING (uid) WHERE nv.n = 1),
    g AS (SELECT goal.i AS gi, ${unit()} AS uid, ts, ${valueSql} AS val ${goalSql}),
    conv AS (SELECT g.gi, u.uid, u.v, sum(g.val) AS val FROM u JOIN g ON g.uid = u.uid AND g.ts >= u.t0 GROUP BY 1, 2, 3),
    ev AS (SELECT u.v, u.uid, e.session_id, e.type, e.ts, e.props, e.ts >= u.t0 AS after
             FROM events e JOIN u ON ${unit('e.')} = u.uid AND (e.ts >= u.t0 OR e.session_id = u.sid)
            WHERE e.project_id = $1 AND e.ts >= $2 AND e.ts < $3 AND e.type IN ('pageview', 'error', 'http_error', 'click', 'vitals'))`;
  const q = <T>(sql: string) => rawQuery<T>(pid, w, `WITH ${base} ${sql}`, params);

  const [units, excluded, goalRows, valueRows, userGuards, sessions, vitals, series, breakdown, sids] = await Promise.all([
    q<UnitRow & { sessions: number }>(
      `SELECT u.v, count(*)::int AS users, coalesce(max(s.n), 0)::int AS sessions
         FROM u LEFT JOIN (SELECT v, count(DISTINCT session_id) AS n FROM ev GROUP BY 1) s USING (v) GROUP BY 1`),
    q<{ n: number }>('SELECT count(*)::int AS n FROM nv WHERE n > 1'),
    q<{ gi: number; v: string; c: number }>('SELECT gi, v, count(*)::int AS c FROM conv GROUP BY 1, 2'),
    valueIdx >= 0
      ? q<{ v: string; n: number; s: number; ss: number }>(`SELECT v, count(*)::int AS n, sum(val)::double AS s, sum(val * val)::double AS ss FROM conv WHERE gi = ${valueIdx} AND val IS NOT NULL GROUP BY 1`)
      : Promise.resolve([]),
    q<{ v: string; err: number; failed: number; rage: number }>(
      `SELECT v, count(DISTINCT uid) FILTER (WHERE type = 'error')::int AS err, count(DISTINCT uid) FILTER (WHERE type = 'http_error')::int AS failed,
              count(DISTINCT uid) FILTER (WHERE type = 'click' AND COALESCE(TRY_CAST(json_extract_string(props, '$.rage') AS DOUBLE), 0) >= 3)::int AS rage
         FROM ev WHERE after GROUP BY 1`),
    q<{ v: string; n: number; bounce: number; pv: number; pv2: number; dur: number; dur2: number }>(
      `SELECT v, count(*)::int AS n, count(*) FILTER (WHERE pv <= 1)::int AS bounce, sum(pv)::double AS pv, sum(pv * pv)::double AS pv2,
              sum(dur)::double AS dur, sum(dur * dur)::double AS dur2
         FROM (SELECT v, session_id, count(*) FILTER (WHERE type = 'pageview') AS pv, extract(epoch from (max(ts) - min(ts))) AS dur
                 FROM ev WHERE session_id IS NOT NULL GROUP BY 1, 2) GROUP BY 1`),
    q<{ v: string; lcp: number | null; inp: number | null; cls: number | null; n: number }>(
      `SELECT v, count(*)::int AS n, ${['lcp', 'inp', 'cls'].map((k) => `percentile_cont(0.75) WITHIN GROUP (ORDER BY TRY_CAST(props->>'${k}' AS DOUBLE)) AS ${k}`).join(', ')}
         FROM ev WHERE type = 'vitals' AND after GROUP BY 1`),
    q<{ day: string; v: string; users: number; converted: number }>(
      `SELECT strftime(date_trunc('day', u.t0), '%Y-%m-%d') AS day, u.v, count(*)::int AS users, count(c.uid)::int AS converted
         FROM u LEFT JOIN (SELECT DISTINCT uid FROM conv WHERE gi = 0) c USING (uid) GROUP BY 1, 2 ORDER BY 1`),
    q<{ dim: string; key: string | null; v: string; users: number; converted: number }>(DIMENSIONS.map((d) =>
      `SELECT '${d}' AS dim, u.${d} AS key, u.v, count(*)::int AS users, count(c.uid)::int AS converted
         FROM u LEFT JOIN (SELECT DISTINCT uid FROM conv WHERE gi = 0) c USING (uid) GROUP BY 2, 3`).join(' UNION ALL ')),
    q<{ v: string; sid: string }>(`SELECT v, sid FROM (SELECT v, sid, row_number() OVER (PARTITION BY v ORDER BY t0 DESC) AS k FROM u WHERE sid IS NOT NULL) WHERE k <= 200`),
  ]);

  const keys = f.variants.map((v) => v.key);
  const usersOf = (k: string) => units.find((x) => x.v === k)?.users ?? 0;
  const rate = (id: string, name: string, kind: ExperimentMetric['kind'], higher: boolean, count: (k: string) => number, n: (k: string) => number): ExperimentMetric => {
    const arms = keys.map((k) => ({ c: count(k), n: n(k) }));
    const ch = arms.some((a) => a.n > 0) ? chances(arms, higher) : { beat: keys.map(() => null), best: keys.map(() => null) };
    return {
      id, name, kind, format: 'rate', higherIsBetter: higher, tested: true,
      variants: keys.map((k, i): ExperimentVariantStat => {
        const a = arms[i], c0 = arms[0];
        const [low, high] = wilson(a.c, a.n);
        const [u, ul, uh] = i === 0 ? [null, null, null] : uplift(a.c, a.n, c0.c, c0.n);
        return {
          key: k, n: a.n, value: a.n ? a.c / a.n : null, low, high, uplift: u, upliftLow: ul, upliftHigh: uh,
          pValue: i === 0 ? null : propTest(a.c, a.n, c0.c, c0.n), chanceToBeat: ch.beat[i], chanceBest: ch.best[i] ?? null,
        };
      }),
    };
  };
  const means = (id: string, name: string, kind: ExperimentMetric['kind'], format: ExperimentMetric['format'], higher: boolean, m: (k: string) => Moments): ExperimentMetric => {
    const arms = keys.map(m);
    return {
      id, name, kind, format, higherIsBetter: higher, tested: true,
      variants: keys.map((k, i): ExperimentVariantStat => {
        const a = arms[i], b = arms[0];
        const t = welch(a, b);
        const [low, high] = t.ci(a);
        const mu = mean(a), mu0 = mean(b);
        const u = i === 0 || mu === null || !mu0 ? null : mu / mu0 - 1;
        return { key: k, n: a.n, value: mu, low, high, uplift: u, upliftLow: null, upliftHigh: null, pValue: i === 0 ? null : t.p, chanceToBeat: null, chanceBest: null };
      }),
    };
  };
  const conv = (gi: number) => (k: string) => goalRows.find((g) => g.gi === gi && g.v === k)?.c ?? 0;

  const primaryM = primary ? rate(primary.id, primary.name, 'goal', true, conv(0), usersOf) : null;
  const secondaryM = secondary.map((g, i) => rate(g.id, g.name, 'goal', true, conv(i + 1), usersOf));
  // value per exposed user: users without a value event count as 0
  const valueM = valueIdx >= 0 && f.goals.value
    ? means('value', `${valueGoal!.name}: ${f.goals.value.field.slice('props.'.length)} per user`, 'value', 'number', true, (k) => {
        const r = valueRows.find((x) => x.v === k);
        return { n: usersOf(k), sum: r?.s ?? 0, sumSq: r?.ss ?? 0 };
      })
    : null;
  const ug = (k: string) => userGuards.find((x) => x.v === k);
  const se = (k: string) => sessions.find((x) => x.v === k);
  const vi = (k: string) => vitals.find((x) => x.v === k);
  const p75 = (id: 'lcp' | 'inp' | 'cls', name: string, format: ExperimentMetric['format']): ExperimentMetric => ({
    id, name, kind: 'guardrail', format, higherIsBetter: false, tested: false,
    variants: keys.map((k, i) => {
      const v = vi(k)?.[id] ?? null, v0 = vi(keys[0])?.[id] ?? null;
      return { key: k, n: vi(k)?.n ?? 0, value: v, low: null, high: null, uplift: i && v !== null && v0 ? v / v0 - 1 : null, upliftLow: null, upliftHigh: null, pValue: null, chanceToBeat: null, chanceBest: null };
    }),
  });
  const guardrails: ExperimentMetric[] = [
    rate('errors', 'Users with a JavaScript error', 'guardrail', false, (k) => ug(k)?.err ?? 0, usersOf),
    rate('failed_requests', 'Users with a failed request', 'guardrail', false, (k) => ug(k)?.failed ?? 0, usersOf),
    rate('rage_clicks', 'Users with rage clicks', 'guardrail', false, (k) => ug(k)?.rage ?? 0, usersOf),
    rate('bounce', 'Bounce rate (sessions with one page)', 'guardrail', false, (k) => se(k)?.bounce ?? 0, (k) => se(k)?.n ?? 0),
    means('pages', 'Pages per session', 'guardrail', 'number', true, (k) => ({ n: se(k)?.n ?? 0, sum: se(k)?.pv ?? 0, sumSq: se(k)?.pv2 ?? 0 })),
    means('duration', 'Session duration', 'guardrail', 'seconds', true, (k) => ({ n: se(k)?.n ?? 0, sum: se(k)?.dur ?? 0, sumSq: se(k)?.dur2 ?? 0 })),
    p75('lcp', 'Largest Contentful Paint (p75)', 'ms'),
    p75('inp', 'Interaction to Next Paint (p75)', 'ms'),
    p75('cls', 'Cumulative Layout Shift (p75)', 'score'),
  ];

  // status: enough data, then whether the primary goal decided
  const total = keys.reduce((a, k) => a + usersOf(k), 0);
  const startMs = f.startedAt ? Date.parse(f.startedAt) : w.from.getTime();
  const elapsedDays = Math.max((Math.min(Date.now(), w.to.getTime()) - startMs) / DAY, 1 / 24);
  let status: ExperimentResults['status'] = 'running';
  let leader: string | null = null;
  if (!total) status = 'no_data';
  else if (keys.some((k) => usersOf(k) < MIN_USERS) || elapsedDays < MIN_DAYS) status = 'too_early';
  if (primaryM && total) {
    const vs = primaryM.variants;
    leader = vs.reduce((b, x) => ((x.value ?? -1) > (b.value ?? -1) ? x : b), vs[0]).key;
    if (status === 'running') {
      const others = vs.slice(1);
      if (others.some((x) => (x.pValue ?? 1) < 0.05 && (x.uplift ?? 0) > 0)) status = 'winner';
      else if (others.every((x) => (x.pValue ?? 1) < 0.05 && (x.uplift ?? 0) < 0)) status = 'loser';
    }
  }

  // users needed per variant for the primary goal, and when the smallest variant gets there at its pace so far
  const baseline = primaryM?.variants[0].value ?? null;
  const perVariant = baseline !== null ? sampleSize(baseline, mde) : null;
  let daysLeft: number | null = null;
  if (perVariant && total) {
    const left = keys.map((k) => {
      const have = usersOf(k);
      const pace = have / elapsedDays;
      return have >= perVariant ? 0 : pace > 0 ? (perVariant - have) / pace : Infinity;
    });
    const worst = Math.max(...left);
    daysLeft = Number.isFinite(worst) ? Math.ceil(worst) : null;
  }

  // the newest recorded sessions per variant
  const recordings: Record<string, string[]> = Object.fromEntries(keys.map((k) => [k, [] as string[]]));
  if (sids.length) {
    const rec = new Set((await query<{ session_id: string }>(
      'SELECT session_id FROM recordings WHERE project_id = $1 AND session_id = ANY($2)', [pid, sids.map((s) => s.sid)],
    )).map((r) => r.session_id));
    for (const s of sids) if (rec.has(s.sid) && recordings[s.v] && recordings[s.v].length < 10) recordings[s.v].push(s.sid);
  }

  const days = new Map<string, Record<string, { users: number; converted: number }>>();
  for (const s of series) if (keys.includes(s.v)) days.set(s.day, { ...days.get(s.day), [s.v]: { users: s.users, converted: s.converted } });
  return {
    from: w.from.toISOString(), to: w.to.toISOString(), clamped: w.clamped, status, leader,
    variants: f.variants.map((v) => ({
      key: v.key, name: v.name ?? v.key, weight: v.weight, users: usersOf(v.key), sessions: units.find((x) => x.v === v.key)?.sessions ?? 0,
    })),
    excludedUsers: excluded[0]?.n ?? 0,
    srm: (() => { const pv = srm(keys.map(usersOf), f.variants.map((v) => v.weight)); return { pValue: pv, mismatch: total >= 100 && pv < 0.001 }; })(),
    primary: primaryM, secondary: secondaryM, value: valueM, guardrails,
    series: [...days].map(([day, variants]) => ({ day, variants })),
    breakdown: DIMENSIONS.map((d) => {
      const rows = new Map<string, Record<string, { users: number; converted: number }>>();
      for (const b of breakdown) {
        if (b.dim !== d || !keys.includes(b.v)) continue;
        const k = b.key ?? 'Unknown';
        rows.set(k, { ...rows.get(k), [b.v]: { users: b.users, converted: b.converted } });
      }
      const list = [...rows].map(([key, variants]) => ({ key, variants }));
      list.sort((a, b) => Object.values(b.variants).reduce((s, x) => s + x.users, 0) - Object.values(a.variants).reduce((s, x) => s + x.users, 0));
      return { dimension: d, rows: list.slice(0, 10) };
    }),
    sampleSize: { mde, baseline, perVariant, daysLeft },
    recordings,
  };
}
