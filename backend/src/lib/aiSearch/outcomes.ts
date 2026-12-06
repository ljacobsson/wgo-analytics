import type { AiModelChange, AiOutcomeMeasurement, AiOutcomeNotice, AiOutcomeSide, AiOutcomeVisits, AiRate, SiteFinding } from '../../contract';
import { aiTraffic } from '../aiTraffic';
import { execute, query } from '../db';
import { listGoals } from '../goals';
import { listFindings } from '../siteReviews';
import { rawQuery } from '../store/duck';
import { notifyAiOutcome } from '../triggers';
import { latest, latestCitations, modelChanges, rate } from './metrics';
import { redactSecrets } from './redact';

/**
 * Before and after a deployed change (AI visibility findings whose GitHub Agent pull request was merged and deployed,
 * lib/deployments.ts). After each AI search run, every such finding is measured again until both windows are
 * WINDOW_DAYS long: the answers to the finding's questions in equal windows either side of the deployment, next to
 * control questions in topics the change didn't target, and the visits AI assistants sent. Only questions answered in
 * both windows count, so questions added or deleted meanwhile don't move the numbers. The verdict says what changed
 * after the deployment, never that the change caused it; what else changed (models, questions) is reported with it.
 */

const DAY = 86_400_000;
/** Each window's length once the measurement is final. */
export const WINDOW_DAYS = 28;
/** No verdict before each window is this long. */
export const MIN_DAYS = 14;
/** Answers each window needs, for the finding's questions and for the control questions. */
export const MIN_ANSWERS = 20;
/** Visits are compared over at most this many days either side (they come from the raw data, kept for a few weeks). */
const VISIT_DAYS = 14;
const Z = 1.96;
const PER_RUN = 50;

type Metric = AiOutcomeMeasurement['metric'];
type Verdict = AiOutcomeMeasurement['verdict'];

/** A page of its own, or the whole site. */
export const pageOf = (f: Pick<SiteFinding, 'path'>): string | null => (f.path === '/' || f.path === '/robots.txt' ? null : f.path.split('?')[0].replace(/\/+$/, '') || null);

/** What a finding's answers are counted by: naming the brand (topic coverage), citing its page, or citing the site. */
export function metricFor(f: Pick<SiteFinding, 'path' | 'refs'>): Metric {
  if (f.refs?.metrics && 'brandAnswers' in f.refs.metrics) return 'mentioned';
  return pageOf(f) ? 'page' : 'sourced';
}

/** Equal windows either side of the deployment, as long as the time since allows (whole days, at most WINDOW_DAYS). */
export function windows(deployedAt: number, now: number): { days: number; before: { from: Date; to: Date }; after: { from: Date; to: Date }; final: boolean } | null {
  const days = Math.min(WINDOW_DAYS, Math.floor((now - deployedAt) / DAY));
  if (days < 1) return null;
  return {
    days, final: days >= WINDOW_DAYS,
    before: { from: new Date(deployedAt - days * DAY), to: new Date(deployedAt) },
    after: { from: new Date(deployedAt), to: new Date(deployedAt + days * DAY) },
  };
}

const share = (r: AiRate) => r.numerator / r.denominator;
/** A rate's variance, from a slightly shrunk estimate so that 0 of n and n of n still have some. */
const variance = (r: AiRate) => {
  const q = (r.numerator + 1) / (r.denominator + 2);
  return (q * (1 - q)) / r.denominator;
};
const enough = (s: AiOutcomeSide | null): s is AiOutcomeSide => !!s && s.before.denominator >= MIN_ANSWERS && s.after.denominator >= MIN_ANSWERS;

/**
 * The verdict: the change in the finding's questions' rate, less the change in the control questions' (when there are
 * enough of them), over its standard error. Beyond 1.96 either way is a change at 95%.
 */
export function judge(target: AiOutcomeSide, control: AiOutcomeSide | null, days: number): { verdict: Verdict; z: number | null } {
  if (days < MIN_DAYS) return { verdict: 'too_early', z: null };
  if (!enough(target)) return { verdict: 'too_few_answers', z: null };
  let diff = share(target.after) - share(target.before);
  let v = variance(target.after) + variance(target.before);
  if (enough(control)) {
    diff -= share(control.after) - share(control.before);
    v += variance(control.after) + variance(control.before);
  }
  const z = Math.round((diff / Math.sqrt(v)) * 100) / 100;
  return { verdict: z >= Z ? 'improved' : z <= -Z ? 'regressed' : 'no_clear_change', z };
}

interface CountRow { g: 'p' | 'v'; w: number | null; k1: string | null; k2: string | null; k3: string | null; t: number | null; n: number; m: number; s: number; pg: number }

/** Per question and window (0 before, 1 after): analysed answers, naming the brand, citing the site, citing `page`; and the model versions. */
async function countAnswers(pid: string, from: Date, deployedAt: Date, to: Date, page: string | null): Promise<CountRow[]> {
  const params: unknown[] = [from, to, deployedAt, page ?? ''];
  return rawQuery<CountRow>(pid, { from, to }, `
    WITH r AS (${latest('r.ts >= $1 AND r.ts < $2')}),
    o AS (SELECT response_id, max(own)::INTEGER AS own,
                 max(CASE WHEN own = 1 AND $4 <> '' AND regexp_replace(path, '/+$', '') = $4 THEN 1 ELSE 0 END)::INTEGER AS page
            FROM (${latestCitations('ci.ts >= $1 AND ci.ts < $2')}) GROUP BY response_id),
    a AS (SELECT r.prompt_id, r.ts, r.brand_mentioned, coalesce(o.own, 0) AS own, coalesce(o.page, 0) AS page
            FROM r LEFT JOIN o ON o.response_id = r.id WHERE r.status <> 'failed' AND r.analysis_version IS NOT NULL)
    SELECT 'p' AS g, CASE WHEN ts < $3 THEN 0 ELSE 1 END AS w, prompt_id AS k1, NULL::VARCHAR AS k2, NULL::VARCHAR AS k3, NULL::BIGINT AS t,
           count(*)::INTEGER AS n, coalesce(sum(brand_mentioned), 0)::INTEGER AS m, sum(own)::INTEGER AS s, sum(page)::INTEGER AS pg
      FROM a GROUP BY 2, 3
    UNION ALL
    SELECT 'v', NULL, provider, model, model_version, epoch_ms(min(ts)), count(*)::INTEGER, 0, 0, 0 FROM r GROUP BY provider, model, model_version`, params);
}

interface PromptRow { id: string; topic: string | null; created_at: Date; updated_at: Date; deleted_at: Date | null }

/** The sides of the comparison from the counts: the target questions, and control questions in other topics. */
export function sides(rows: CountRow[], metric: Metric, target: Set<string> | null, topics: Map<string, string | null>): { target: AiOutcomeSide; control: AiOutcomeSide | null } {
  const counts = new Map<string, [CountRow | undefined, CountRow | undefined]>();
  for (const r of rows) {
    if (r.g !== 'p' || !r.k1) continue;
    const c = counts.get(r.k1) ?? [undefined, undefined];
    c[r.w === 0 ? 0 : 1] = r;
    counts.set(r.k1, c);
  }
  // only questions answered in both windows: questions added or deleted meanwhile don't move the numbers
  const both = [...counts.entries()].filter(([, [b, a]]) => b && a);
  const hit = (r: CountRow) => (metric === 'mentioned' ? r.m : metric === 'page' ? r.pg : r.s);
  const side = (list: typeof both): AiOutcomeSide => ({
    questions: list.length,
    before: rate(list.reduce((t, [, [b]]) => t + hit(b!), 0), list.reduce((t, [, [b]]) => t + b!.n, 0)),
    after: rate(list.reduce((t, [, [, a]]) => t + hit(a!), 0), list.reduce((t, [, [, a]]) => t + a!.n, 0)),
  });
  if (!target) return { target: side(both), control: null };
  const topicOf = (id: string) => (topics.get(id) ?? '').trim().toLowerCase();
  const targetTopics = new Set([...target].map(topicOf).filter(Boolean));
  const mine = both.filter(([id]) => target.has(id));
  // other questions in topics none of the finding's questions has; when its questions have no topic, all other questions
  const control = both.filter(([id]) => !target.has(id) && (!targetTopics.size || !targetTopics.has(topicOf(id))));
  return { target: side(mine), control: control.length ? side(control) : null };
}

/** Questions added, deleted and edited (or switched on or off) between `from` and `to`. */
export function questionEdits(prompts: PromptRow[], from: Date, to: Date, target: Set<string> | null): AiOutcomeMeasurement['confounders']['questionEdits'] {
  const inside = (d: Date | null) => !!d && d >= from && d < to;
  const out = { added: 0, removed: 0, edited: 0, target: 0 };
  for (const p of prompts) {
    const kind = inside(p.deleted_at) ? 'removed' : inside(p.created_at) ? 'added' : inside(p.updated_at) && p.updated_at.getTime() - p.created_at.getTime() > 60_000 ? 'edited' : null;
    if (!kind) continue;
    out[kind]++;
    if (target?.has(p.id)) out.target++;
  }
  return out;
}

const norm = (p: string) => p.split('?')[0].replace(/\/+$/, '') || '/';

async function visitsIn(pid: string, from: Date, to: Date, goalId: string | undefined, page: string | null, now: number): Promise<AiOutcomeVisits | null> {
  if (to <= from) return null;
  const r = await aiTraffic(pid, { from: from.toISOString(), to: to.toISOString(), goalId }, now);
  const start = r.rawFrom ? Date.parse(r.rawFrom) : from.getTime();
  const days = Math.round(((to.getTime() - start) / DAY) * 10) / 10;
  if (days < 1) return null; // gone from the raw data
  const landed = page ? r.landingPages.filter((l) => norm(l.path) === norm(page)) : null;
  return {
    days, sessions: r.ai.sessions, conversions: r.ai.conversions, allSessions: r.all.sessions,
    pageSessions: landed ? landed.reduce((t, l) => t + l.sessions, 0) : null,
    pageConversions: landed && r.goal ? landed.reduce((t, l) => t + (l.conversions ?? 0), 0) : null,
  };
}

/** The more complete of two counts of a window: raw data runs out, so a later count can cover less. */
const fuller = (a: AiOutcomeVisits | null | undefined, b: AiOutcomeVisits | null): AiOutcomeVisits | null => (!a ? b : !b || a.days > b.days ? a : b);

export interface MeasureContext {
  prompts: PromptRow[];
  goal: { id: string; name: string } | null;
}

/** One finding's measurement now; null when it was deployed less than a day ago. */
export async function measure(pid: string, f: SiteFinding, ctx: MeasureContext, now = Date.now()): Promise<AiOutcomeMeasurement | null> {
  const o = f.outcome;
  if (!o?.deployedAt) return null;
  const deployed = Date.parse(o.deployedAt);
  const w = windows(deployed, now);
  if (!w) return null;
  const metric = metricFor(f);
  const page = pageOf(f);
  const asked = (f.refs?.prompts ?? []).filter((id) => ctx.prompts.some((p) => p.id === id));
  const target = asked.length ? new Set(asked) : null;
  const rows = await countAnswers(pid, w.before.from, new Date(deployed), w.after.to, metric === 'page' ? page : null);
  const s = sides(rows, metric, target, new Map(ctx.prompts.map((p) => [p.id, p.topic])));
  const { verdict, z } = judge(s.target, s.control, w.days);
  const changes: AiModelChange[] = modelChanges(rows.filter((r) => r.g === 'v'));

  // visits: up to VISIT_DAYS either side, kept from earlier measurements when the raw data has run out since
  const vd = Math.min(VISIT_DAYS, w.days);
  const prev = o.measurement?.visits;
  const [vb, va] = await Promise.all([
    visitsIn(pid, new Date(deployed - vd * DAY), new Date(deployed), ctx.goal?.id, page, now),
    visitsIn(pid, new Date(deployed), new Date(deployed + vd * DAY), ctx.goal?.id, page, now),
  ]).catch((err) => {
    console.warn(JSON.stringify({ msg: 'counting visits for an ai search outcome failed', projectId: pid, error: redactSecrets(String(err)) }));
    return [null, null] as const;
  });

  return {
    measuredAt: new Date(now).toISOString(),
    final: w.final,
    days: w.days,
    before: { from: w.before.from.toISOString(), to: w.before.to.toISOString() },
    after: { from: w.after.from.toISOString(), to: w.after.to.toISOString() },
    metric,
    scope: target ? 'questions' : 'all',
    target: s.target,
    control: s.control,
    verdict,
    z,
    confounders: { modelChanges: changes, questionEdits: questionEdits(ctx.prompts, w.before.from, w.after.to, target) },
    visits: { before: fuller(prev?.before, vb), after: fuller(prev?.after, va), goal: ctx.goal, page },
  };
}

// ---------------------------------------------------------------- text

const pct = (r: AiRate) => (r.denominator ? `${Math.round(share(r) * 100)}%` : 'no answers');
const ratio = (r: AiRate) => `${r.numerator}/${r.denominator}`;
const perDay = (n: number, days: number) => {
  const v = n / days;
  return v >= 10 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, '');
};

export const VERDICT_TEXT: Record<Verdict, string> = {
  improved: 'Improved after the deployment',
  regressed: 'Worse after the deployment',
  no_clear_change: 'No clear change after the deployment',
  too_early: 'Too early to say',
  too_few_answers: 'Too few answers to say',
};

/** The measurement in a paragraph, for Slack, MCP and the GitHub Agent's brief. */
export function outcomeSummary(f: Pick<SiteFinding, 'path'>, m: AiOutcomeMeasurement, brand: string | null): string {
  const what = m.metric === 'mentioned' ? `named ${brand ?? 'the brand'}` : m.metric === 'page' ? `cited ${f.path}` : 'cited or consulted the site';
  const asked = m.scope === 'questions' ? `the finding's ${m.target.questions === 1 ? 'question' : `${m.target.questions} questions`}` : `all ${m.target.questions} questions`;
  const lines = [
    m.verdict === 'too_early' ? `${VERDICT_TEXT.too_early}: ${m.days} ${m.days === 1 ? 'day' : 'days'} since the deployment, a verdict needs ${MIN_DAYS}.` : `${VERDICT_TEXT[m.verdict]}.`,
    m.target.questions
      ? `Of the answers to ${asked}, ${pct(m.target.after)} ${what} in the ${m.days} days after the deployment and ${pct(m.target.before)} in the ${m.days} days before (${ratio(m.target.after)}, was ${ratio(m.target.before)}).`
      : `None of ${m.scope === 'questions' ? 'the finding\'s questions' : 'the questions'} were answered in both windows.`,
  ];
  if (m.control) lines.push(`Control questions in other topics: ${pct(m.control.before)} before, ${pct(m.control.after)} after (${m.control.questions} ${m.control.questions === 1 ? 'question' : 'questions'})${enough(m.control) ? '' : ', too few answers to compare with'}.`);
  else if (m.scope === 'questions') lines.push('There are no control questions in other topics to compare with.');
  const v = m.visits;
  if (v?.before && v.after) {
    const page = v.page && v.before.pageSessions !== null && v.after.pageSessions !== null ? `, landing on ${v.page} ${perDay(v.before.pageSessions, v.before.days)} → ${perDay(v.after.pageSessions, v.after.days)}` : '';
    lines.push(`Visits from AI assistants per day: ${perDay(v.before.sessions, v.before.days)} → ${perDay(v.after.sessions, v.after.days)}${page}; all visits ${perDay(v.before.allSessions, v.before.days)} → ${perDay(v.after.allSessions, v.after.days)}.`);
  }
  const meanwhile: string[] = [];
  const mc = m.confounders.modelChanges;
  if (mc.length) meanwhile.push(mc.slice(0, 3).map((c) => (c.kind === 'version' ? `${c.provider}/${c.model} changed version on ${c.at.slice(0, 10)}` : `${c.provider}/${c.model} was first asked on ${c.at.slice(0, 10)}`)).join(', ') + (mc.length > 3 ? ` and ${mc.length - 3} more model changes` : ''));
  const q = m.confounders.questionEdits;
  if (q.added + q.removed + q.edited) meanwhile.push(`questions were added (${q.added}), deleted (${q.removed}) or edited (${q.edited})${q.target ? `, ${q.target} of them the finding's` : ''}`);
  if (meanwhile.length) lines.push(`Meanwhile: ${meanwhile.join('; ')}.`);
  if (m.verdict !== 'too_early' && m.verdict !== 'too_few_answers') lines.push('This shows what changed after the deployment, not that the change caused it.');
  return lines.join(' ');
}

// ---------------------------------------------------------------- runs

/**
 * After each AI search run's opportunity checks: measure the project's deployed AI visibility findings that aren't
 * final yet, and notify the ai_visibility triggers about each one that just became final.
 */
export async function measureOutcomes(pid: string, now = Date.now()): Promise<{ measured: number; final: number }> {
  const ids = (await query<{ id: string }>(
    `SELECT id FROM site_findings WHERE project_id = $1 AND category = 'ai_visibility' AND outcome->>'deployedAt' IS NOT NULL
        AND coalesce(outcome->'measurement'->>'final', 'false') <> 'true' ORDER BY id LIMIT ${PER_RUN}`, [pid])).map((r) => r.id);
  if (!ids.length) return { measured: 0, final: 0 };
  const [findings, prompts, goals, [s]] = await Promise.all([
    listFindings(pid, { ids }),
    query<PromptRow>('SELECT id, topic, created_at, updated_at, deleted_at FROM ai_search_prompts WHERE project_id = $1', [pid]),
    listGoals(pid),
    query<{ brand: string | null }>('SELECT brand FROM ai_search_settings WHERE project_id = $1', [pid]),
  ]);
  const g = goals.find((x) => x.filters.length);
  const ctx: MeasureContext = { prompts, goal: g ? { id: g.id, name: g.name } : null };
  let measured = 0, final = 0;
  for (const f of findings) {
    try {
      const m = await measure(pid, f, ctx, now);
      if (!m) continue;
      const saved = await execute(
        `UPDATE site_findings SET outcome = $3 WHERE project_id = $1 AND id = $2 AND coalesce(outcome->'measurement'->>'final', 'false') <> 'true'`,
        [pid, f.id, JSON.stringify({ ...f.outcome, measurement: m })]);
      if (!saved) continue; // another run finished it
      measured++;
      if (!m.final) continue;
      final++;
      const o = f.outcome!;
      const notice: AiOutcomeNotice = {
        findingId: f.id, title: f.title, path: f.path, prNumber: o.prNumber, prUrl: o.prUrl, deployedAt: o.deployedAt!, release: o.release,
        verdict: m.verdict, summary: outcomeSummary(f, m, s?.brand ?? null), measurement: m,
      };
      await notifyAiOutcome(pid, notice).catch((err) => console.warn(JSON.stringify({ msg: 'ai search outcome notification failed', projectId: pid, error: String(err) })));
    } catch (err) {
      console.warn(JSON.stringify({ msg: 'measuring an ai search outcome failed', projectId: pid, finding: f.id, error: redactSecrets(String(err)) }));
    }
  }
  return { measured, final };
}
