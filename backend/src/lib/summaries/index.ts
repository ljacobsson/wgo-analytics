import { randomUUID } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import {
  SUMMARY_SECTIONS, type ExecutiveSummaryNotice, type Summary, type SummaryConfig, type SummaryInput, type SummaryKpi, type SummaryReport,
  type SummaryRun, type SummaryRunSummary, type SummarySchedule, type SummarySectionConfig, type SummarySectionId, type SummarySources,
  type SummaryBetter, type SummaryCustomItem, type SummaryUnit,
} from '../../contract';
import { sanitizeSqlTile } from '../dashboards';
import { execute, query } from '../db';
import { emailEnabled, sendEmail } from '../email';
import { listGoals } from '../goals';
import { HttpError } from '../http';
import { getJobState, setJobState } from '../jobState';
import { getProject, isUuid } from '../projects';
import { lastSlot, nextSlot, validTz } from '../siteReviews';
import { dashboardOrigin, notifyExecutiveSummary } from '../triggers';
import { buildReport, rawStartOf } from './build';
import { arrow, formatChange, formatValue, kpiLine } from './format';
import { periodLabel, SUMMARY_RANGE_IDS, summaryWindows, toPeriod } from './window';

/**
 * Executive summaries: saved SummaryConfigs that any project member sees, runs and edits. A run computes a
 * SummaryReport (lib/summaries/build.ts) in SummaryFunction and keeps it; scheduled runs then notify the project's
 * executive_summary triggers and email the summary's recipients a link. See the routes in contract.ts.
 */

export const MAX_SUMMARIES = 20;
const MAX_RECIPIENTS = 20;
const KEEP_RUNS = 52;
/** A run still "running" after this died with its Lambda. */
const STUCK_MS = 30 * 60_000;
const HOUR = 3600_000;
const SWEEP_JOB = 'summary_sweep';
const SWEEP_EVERY_MS = 15 * 60_000;
/** A slot missed by more than this (the install was down) isn't caught up. */
const SLOT_GRACE_MS = 6 * HOUR;
const SCHEDULES: readonly SummarySchedule[] = ['off', 'daily', 'weekly', 'monthly'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface Row {
  project_id: string; id: string; name: string; config: SummaryConfig; schedule: SummarySchedule; weekday: number; monthday: number;
  hour: number; recipients: string[] | null; last_slot: Date | null; dashboard_url: string | null; created_by: string; created_at: Date; updated_at: Date;
}
interface RunRow {
  project_id: string; id: string; summary_id: string; trigger: SummaryRun['trigger']; status: SummaryRun['status']; requested_by: string | null;
  period_from: Date; period_to: Date; config: SummaryConfig | null; report: SummaryReport | null; headline: SummaryKpi[] | null; error: string | null;
  created_at: Date; finished_at: Date | null;
}
/** A run's columns without its report and config, for lists. */
const LIGHT = 'project_id, id, summary_id, trigger, status, requested_by, period_from, period_to, headline, error, created_at, finished_at';

// ---------------------------------------------------------------- validation

const int = (v: unknown, min: number, max: number, what: string) => {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new HttpError(400, `${what} must be a whole number from ${min} to ${max}`);
  return v as number;
};

export const MAX_CUSTOM_ITEMS = 8;
const CUSTOM_VIZ: ReadonlyArray<SummaryCustomItem['viz']> = ['number', 'line', 'bars'];
const UNITS: readonly SummaryUnit[] = ['count', 'percent', 'ms', 'score', 'money', 'position', 'number'];
const BETTER: readonly SummaryBetter[] = ['up', 'down', 'none'];

/** The custom section: its own title and 1-8 SQL items (SummaryCustomItem). */
function sanitizeCustom(o: Record<string, unknown>): SummarySectionConfig {
  const out: SummarySectionConfig = { id: 'custom', metrics: [], charts: [] };
  if (o.title !== undefined && o.title !== null && o.title !== '') {
    if (typeof o.title !== 'string' || o.title.trim().length > 80) throw new HttpError(400, 'Your data: the title is at most 80 characters');
    if (o.title.trim()) out.title = o.title.trim();
  }
  if (!Array.isArray(o.items) || !o.items.length) throw new HttpError(400, 'Your data: add at least one number or chart');
  if (o.items.length > MAX_CUSTOM_ITEMS) throw new HttpError(400, `Your data: at most ${MAX_CUSTOM_ITEMS} numbers and charts`);
  const ids = new Set<string>();
  out.items = o.items.map((raw, k) => {
    const it = (raw ?? {}) as Record<string, unknown>;
    const where = `Your data, item ${k + 1}`;
    if (typeof it.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(it.id)) throw new HttpError(400, `${where}: id must be 1-40 letters, digits, - or _`);
    if (ids.has(it.id)) throw new HttpError(400, `${where}: the id ${it.id} is used twice`);
    ids.add(it.id);
    const title = typeof it.title === 'string' ? it.title.trim() : '';
    if (!title || title.length > 120) throw new HttpError(400, `${where}: the title must be 1-120 characters`);
    if (!CUSTOM_VIZ.includes(it.viz as never)) throw new HttpError(400, `${where}: viz must be one of ${CUSTOM_VIZ.join(', ')}`);
    const item: SummaryCustomItem = { id: it.id, title, viz: it.viz as SummaryCustomItem['viz'], sql: sanitizeSqlTile(it.sql, `${title}`) };
    if (it.unit !== undefined && it.unit !== null) {
      if (!UNITS.includes(it.unit as SummaryUnit)) throw new HttpError(400, `${title}: unit must be one of ${UNITS.join(', ')}`);
      item.unit = it.unit as SummaryUnit;
    }
    if (it.better !== undefined && it.better !== null) {
      if (!BETTER.includes(it.better as SummaryBetter)) throw new HttpError(400, `${title}: better must be up, down or none`);
      item.better = it.better as SummaryBetter;
    }
    if (it.currency !== undefined && it.currency !== null && it.currency !== '') {
      if (typeof it.currency !== 'string' || !/^[A-Z]{3}$/.test(it.currency)) throw new HttpError(400, `${title}: currency must be a 3-letter code such as EUR`);
      item.currency = it.currency;
    }
    return item;
  });
  return out;
}

function sanitizeSection(raw: unknown, i: number): SummarySectionConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  const def = SUMMARY_SECTIONS.find((s) => s.id === o.id);
  if (!def) throw new HttpError(400, `Section ${i + 1}: id must be one of ${SUMMARY_SECTIONS.map((s) => s.id).join(', ')}`);
  if (def.id === 'custom') return sanitizeCustom(o);
  const pick = (v: unknown, known: readonly { id: string }[], what: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v)) throw new HttpError(400, `${def.title}: ${what} must be a list`);
    const ids = known.map((k) => k.id);
    for (const x of v) if (!ids.includes(x as string)) throw new HttpError(400, `${def.title}: unknown ${what.replace(/s$/, '')} "${String(x)}" (one of ${ids.join(', ')})`);
    return [...new Set(v as string[])];
  };
  const out: SummarySectionConfig = { id: def.id, metrics: pick(o.metrics, def.metrics, 'metrics'), charts: pick(o.charts, def.charts, 'charts') };
  if (!out.metrics.length && !out.charts.length) throw new HttpError(400, `${def.title}: pick at least one metric or chart`);
  if (o.goalId !== undefined && o.goalId !== null && o.goalId !== '') {
    if (typeof o.goalId !== 'string' || !isUuid(o.goalId)) throw new HttpError(400, `${def.title}: goalId must be a goal id`);
    out.goalId = o.goalId;
  }
  return out;
}

export function sanitizeConfig(raw: unknown): SummaryConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  if (!Array.isArray(o.sections) || !o.sections.length) throw new HttpError(400, 'Pick at least one section');
  if (o.sections.length > SUMMARY_SECTIONS.length) throw new HttpError(400, 'Each section can be in a summary once');
  const sections = o.sections.map(sanitizeSection);
  if (new Set(sections.map((s) => s.id)).size !== sections.length) throw new HttpError(400, 'Each section can be in a summary once');
  if (!SUMMARY_RANGE_IDS.includes(o.range as never)) throw new HttpError(400, `range must be one of ${SUMMARY_RANGE_IDS.join(', ')}`);
  return { sections, range: o.range as SummaryConfig['range'], tz: validTz(o.tz ?? 'UTC') };
}

/** Recipients must be able to open the project: the feature never mails anyone else. */
async function sanitizeRecipients(pid: string, raw: unknown): Promise<string[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'recipients must be a list of emails');
  const list = [...new Set(raw.map((x) => (typeof x === 'string' ? x.trim().toLowerCase() : '')))];
  if (list.length > MAX_RECIPIENTS) throw new HttpError(400, `A summary can email at most ${MAX_RECIPIENTS} people`);
  for (const e of list) {
    if (!EMAIL.test(e)) throw new HttpError(400, `Not an email: ${e || '(empty)'}`);
    if (!(await canOpen(e, pid))) throw new HttpError(400, `${e} isn’t a member of this project: only members can get the summary`);
  }
  return list;
}

const canOpen = (email: string, pid: string) => getProject(email, pid).then(() => true, (err) => {
  if (err instanceof HttpError && err.status === 404) return false;
  throw err;
});

async function sanitizeInput(pid: string, body: Partial<SummaryInput>, cur?: SummaryInput): Promise<SummaryInput> {
  const next: SummaryInput = cur ? { ...cur } : { name: '', config: { sections: [], range: 'last_7d', tz: 'UTC' }, schedule: 'off', weekday: 1, monthday: 1, hour: 7, recipients: [] };
  if (body.name !== undefined || !cur) {
    const n = typeof body.name === 'string' ? body.name.trim() : '';
    if (!n || n.length > 120) throw new HttpError(400, 'Name must be 1-120 characters');
    next.name = n;
  }
  if (body.config !== undefined || !cur) next.config = sanitizeConfig(body.config);
  if (body.schedule !== undefined) {
    if (!SCHEDULES.includes(body.schedule)) throw new HttpError(400, `schedule must be ${SCHEDULES.join(', ')}`);
    next.schedule = body.schedule;
  }
  if (body.weekday !== undefined) next.weekday = int(body.weekday, 0, 6, 'weekday');
  if (body.monthday !== undefined) next.monthday = int(body.monthday, 1, 28, 'monthday');
  if (body.hour !== undefined) next.hour = int(body.hour, 0, 23, 'hour');
  if (body.recipients !== undefined) next.recipients = await sanitizeRecipients(pid, body.recipients);
  return next;
}

// ---------------------------------------------------------------- reads

const scheduleOf = (r: Pick<SummaryInput, 'schedule' | 'weekday' | 'monthday' | 'hour'> & { tz: string }) =>
  ({ schedule: r.schedule, weekday: r.weekday, monthday: r.monthday, hour: r.hour, tz: r.tz });

function headline(report: SummaryReport | null): SummaryKpi[] {
  if (!report) return [];
  return report.sections.flatMap((s) => (s.status === 'ok' ? s.kpis.filter((k) => k.value != null) : [])).slice(0, 3);
}

const toRunSummary = (r: RunRow): SummaryRunSummary => ({
  id: r.id, summaryId: r.summary_id, trigger: r.trigger, status: r.status, period: toPeriod({ from: r.period_from, to: r.period_to }),
  requestedBy: r.requested_by, createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null, headline: r.headline ?? headline(r.report ?? null),
});
const toRun = (r: RunRow): SummaryRun => ({ ...toRunSummary(r), report: r.report ?? null, error: r.error });

function toSummary(r: Row, last: RunRow | undefined, now = Date.now()): Summary {
  const next = r.schedule === 'off' ? null : nextSlot(scheduleOf({ ...r, tz: r.config.tz }), now);
  return {
    id: r.id, name: r.name, config: r.config, schedule: r.schedule, weekday: r.weekday, monthday: r.monthday, hour: r.hour,
    recipients: r.recipients ?? [], createdBy: r.created_by, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
    nextRunAt: next ? new Date(next).toISOString() : null, lastRun: last ? toRunSummary(last) : null,
  };
}

async function getRow(pid: string, id: string): Promise<Row> {
  const [r] = isUuid(id) ? await query<Row>('SELECT * FROM summaries WHERE project_id = $1 AND id = $2', [pid, id]) : [];
  if (!r) throw new HttpError(404, 'Summary not found');
  return r;
}

async function latestRuns(pid: string, ids: string[]): Promise<Map<string, RunRow>> {
  // the newest run of each summary (at most MAX_SUMMARIES, one indexed lookup each)
  const rows = await Promise.all(ids.map((id) =>
    query<RunRow>(`SELECT ${LIGHT} FROM summary_runs WHERE project_id = $1 AND summary_id = $2 ORDER BY created_at DESC LIMIT 1`, [pid, id]).then((r) => r[0])));
  return new Map(rows.filter((r): r is RunRow => !!r).map((r) => [r.summary_id, r]));
}

export async function listSummaries(pid: string): Promise<Summary[]> {
  const rows = await query<Row>('SELECT * FROM summaries WHERE project_id = $1 ORDER BY updated_at DESC', [pid]);
  const last = await latestRuns(pid, rows.map((r) => r.id));
  return rows.map((r) => toSummary(r, last.get(r.id)));
}

export async function getSummary(pid: string, id: string): Promise<Summary> {
  const r = await getRow(pid, id);
  return toSummary(r, (await latestRuns(pid, [r.id])).get(r.id));
}

// ---------------------------------------------------------------- writes

export async function createSummary(pid: string, email: string, body: Partial<SummaryInput>, origin?: string): Promise<Summary> {
  const s = await sanitizeInput(pid, body);
  const [{ n }] = await query<{ n: number }>('SELECT count(*)::int AS n FROM summaries WHERE project_id = $1', [pid]);
  if (n >= MAX_SUMMARIES) throw new HttpError(400, `A project can have at most ${MAX_SUMMARIES} executive summaries`);
  const id = randomUUID();
  // the slot that just passed doesn't run: a new schedule starts counting from now
  const slot = s.schedule !== 'off' ? lastSlot(scheduleOf({ ...s, tz: s.config.tz }), Date.now()) : null;
  await execute(
    `INSERT INTO summaries (project_id, id, name, config, schedule, weekday, monthday, hour, recipients, last_slot, dashboard_url, created_by)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)`,
    [pid, id, s.name, JSON.stringify(s.config), s.schedule, s.weekday, s.monthday, s.hour, JSON.stringify(s.recipients), slot ? new Date(slot) : null, dashboardOrigin(origin), email]);
  return getSummary(pid, id);
}

export async function updateSummary(pid: string, id: string, body: Partial<SummaryInput>, origin?: string): Promise<Summary> {
  const cur = await getRow(pid, id);
  const curInput: SummaryInput = { name: cur.name, config: cur.config, schedule: cur.schedule, weekday: cur.weekday, monthday: cur.monthday, hour: cur.hour, recipients: cur.recipients ?? [] };
  const next = await sanitizeInput(pid, body, curInput);
  const a = scheduleOf({ ...curInput, tz: curInput.config.tz }), b = scheduleOf({ ...next, tz: next.config.tz });
  const changed = JSON.stringify(a) !== JSON.stringify(b);
  const slot = changed ? (next.schedule !== 'off' ? lastSlot(b, Date.now()) : null) : cur.last_slot?.getTime() ?? null;
  await execute(
    `UPDATE summaries SET name = $3, config = $4::jsonb, schedule = $5, weekday = $6, monthday = $7, hour = $8, recipients = $9::jsonb,
            last_slot = $10, dashboard_url = COALESCE($11, dashboard_url), updated_at = now()
      WHERE project_id = $1 AND id = $2`,
    [pid, id, next.name, JSON.stringify(next.config), next.schedule, next.weekday, next.monthday, next.hour, JSON.stringify(next.recipients),
      slot ? new Date(slot) : null, dashboardOrigin(origin)]);
  return getSummary(pid, id);
}

export async function deleteSummary(pid: string, id: string): Promise<void> {
  await getRow(pid, id);
  await execute('DELETE FROM summary_runs WHERE project_id = $1 AND summary_id = $2', [pid, id]);
  await execute('DELETE FROM summaries WHERE project_id = $1 AND id = $2', [pid, id]);
}

// ---------------------------------------------------------------- sources and preview


export async function sources(pid: string, now = Date.now()): Promise<SummarySources> {
  const one = (sql: string) => query<{ x: number }>(sql, [pid]).then((r) => r.length > 0).catch(() => false);
  const [goals, search, ai, ads, site, watched, raw] = await Promise.all([
    listGoals(pid),
    one('SELECT 1 AS x FROM search_days WHERE project_id = $1 LIMIT 1'),
    one('SELECT 1 AS x FROM ai_search_settings WHERE project_id = $1 AND enabled'),
    one('SELECT 1 AS x FROM google_ads_connections WHERE project_id = $1 AND customer_id IS NOT NULL'),
    one(`SELECT 1 AS x FROM site_findings WHERE project_id = $1 LIMIT 1`).then(async (f) => f || one('SELECT 1 AS x FROM site_review_settings WHERE project_id = $1')),
    one('SELECT 1 AS x FROM competitors WHERE project_id = $1 LIMIT 1'),
    rawStartOf(pid, now),
  ]);
  const ok = { available: true, reason: null };
  const no = (reason: string) => ({ available: false, reason });
  const sections: Record<SummarySectionId, { available: boolean; reason: string | null }> = {
    traffic: ok,
    conversions: goals.length ? ok : no('No goals yet: add one on the Goals page'),
    seo: search ? ok : no('Connect Google Search Console on the Google Search page'),
    ai_visibility: ai ? ok : no('Set up AI search on the AI search page'),
    ai_traffic: ok,
    paid: ads ? ok : no('Connect Google Ads on the Google Ads page'),
    performance: ok,
    reliability: ok,
    site_health: site ? ok : no('Run a site review first'),
    competitors: watched ? ok : no('Watch competitors on the Competitors page first'),
    // SQL over datasets or any table: always possible
    custom: ok,
  };
  return { sections, goals: goals.map((g) => ({ id: g.id, name: g.name })), rawDays: raw.days };
}

export async function preview(pid: string, body: { config?: unknown }): Promise<SummaryReport> {
  return buildReport(pid, sanitizeConfig(body?.config));
}

// ---------------------------------------------------------------- runs

export async function listRuns(pid: string, id: string): Promise<SummaryRunSummary[]> {
  await getRow(pid, id);
  const rows = await query<RunRow>(`SELECT ${LIGHT} FROM summary_runs WHERE project_id = $1 AND summary_id = $2 ORDER BY created_at DESC LIMIT ${KEEP_RUNS}`, [pid, id]);
  return rows.map(toRunSummary);
}

async function runRow(pid: string, id: string, runId: string): Promise<RunRow> {
  const [r] = isUuid(runId) ? await query<RunRow>('SELECT * FROM summary_runs WHERE project_id = $1 AND summary_id = $2 AND id = $3', [pid, id, runId]) : [];
  if (!r) throw new HttpError(404, 'Run not found');
  return r;
}

export const getRun = async (pid: string, id: string, runId: string): Promise<SummaryRun> => toRun(await runRow(pid, id, runId));

/** The run and the summary it belongs to, for the deck. */
export async function runForDeck(pid: string, id: string, runId: string): Promise<{ summary: Row; run: SummaryRun }> {
  const [summary, run] = await Promise.all([getRow(pid, id), runRow(pid, id, runId)]);
  if (run.status !== 'done' || !run.report) throw new HttpError(409, 'The run hasn’t finished');
  return { summary, run: toRun(run) };
}

let lambda: LambdaClient | undefined;

/** Hand a run to SummaryFunction (async; locally, without the function, it runs in this process). */
async function dispatch(projectId: string, id: string): Promise<void> {
  const fn = process.env.SUMMARY_FUNCTION;
  if (!fn) {
    void runSummary(projectId, id).catch((err) => console.error('summary run failed', err));
    return;
  }
  lambda ??= new LambdaClient({});
  await lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ projectId, id })) }));
}

/** POST …/runs (any member), MCP run_executive_summary, and the schedule. */
export async function startRun(pid: string, id: string, by: string | null, trigger: SummaryRun['trigger'], now = Date.now()): Promise<SummaryRun> {
  const s = await getRow(pid, id);
  const [running] = await query<{ id: string }>(
    `SELECT id FROM summary_runs WHERE project_id = $1 AND summary_id = $2 AND status = 'running' AND created_at > $3 LIMIT 1`, [pid, id, new Date(now - STUCK_MS)]);
  if (running) return getRun(pid, id, running.id);
  const w = summaryWindows(s.config.range, s.config.tz, now);
  const runId = randomUUID();
  await execute(
    `INSERT INTO summary_runs (project_id, id, summary_id, trigger, status, requested_by, period_from, period_to, config, created_at)
     VALUES ($1, $2, $3, $4, 'running', $5, $6, $7, $8::jsonb, $9)`,
    [pid, runId, id, trigger, by, w.period.from, w.period.to, JSON.stringify(s.config), new Date(now)]);
  try {
    await dispatch(pid, runId);
  } catch (err) {
    await execute(`UPDATE summary_runs SET status = 'failed', error = $3, finished_at = now() WHERE project_id = $1 AND id = $2`, [pid, runId, 'The run couldn’t be started']);
    throw err;
  }
  return getRun(pid, id, runId);
}

/** SummaryFunction: compute one run's report, keep it, then tell the triggers and (scheduled runs) the recipients. */
export async function runSummary(pid: string, runId: string): Promise<void> {
  const [r] = await query<RunRow>(`SELECT * FROM summary_runs WHERE project_id = $1 AND id = $2`, [pid, runId]);
  if (!r || r.status !== 'running') return;
  const [s] = await query<Row>('SELECT * FROM summaries WHERE project_id = $1 AND id = $2', [pid, r.summary_id]);
  if (!s) return;
  const config = r.config ?? s.config;
  let report: SummaryReport | null = null;
  let error: string | null = null;
  try {
    // the period the run was started for, not now's: a run that waited still covers its own period
    report = await buildReport(pid, config, r.created_at.getTime());
  } catch (err) {
    console.error(JSON.stringify({ msg: 'summary run failed', project: pid, run: runId, error: String(err) }));
    error = err instanceof HttpError && err.status < 500 ? err.message : 'The summary couldn’t be computed';
  }
  const done = await execute(
    `UPDATE summary_runs SET status = $3, report = $4::jsonb, headline = $5::jsonb, error = $6, finished_at = now() WHERE project_id = $1 AND id = $2 AND status = 'running'`,
    [pid, runId, report ? 'done' : 'failed', report ? JSON.stringify(report) : null, JSON.stringify(headline(report)), error]);
  if (!done) return;
  await pruneRuns(pid, r.summary_id);
  const run = toRun({ ...r, status: report ? 'done' : 'failed', report, headline: headline(report), error, finished_at: new Date() });
  await deliver(s, run).catch((err) => console.warn(JSON.stringify({ msg: 'summary delivery failed', project: pid, run: runId, error: String(err) })));
}

async function pruneRuns(pid: string, summaryId: string): Promise<void> {
  const old = await query<{ id: string }>(
    `SELECT id FROM summary_runs WHERE project_id = $1 AND summary_id = $2 ORDER BY created_at DESC OFFSET ${KEEP_RUNS}`, [pid, summaryId]);
  for (const o of old) await execute('DELETE FROM summary_runs WHERE project_id = $1 AND id = $2', [pid, o.id]);
}

// ---------------------------------------------------------------- delivery

export function noticeOf(s: Pick<Row, 'id' | 'name'>, run: SummaryRun, config: SummaryConfig): ExecutiveSummaryNotice {
  const kpis = run.report
    ? run.report.sections.flatMap((x) => (x.status === 'ok' ? x.kpis.filter((k) => k.value != null).slice(0, 3) : [])).slice(0, 6)
    : [];
  return {
    summaryId: s.id, name: s.name, runId: run.id, status: run.status === 'done' ? 'done' : 'failed', range: config.range,
    period: run.report?.period ?? run.period, previous: run.report?.previous ?? toPeriod(summaryWindows(config.range, config.tz, Date.parse(run.createdAt)).previous),
    periodLabel: periodLabel(run.report?.period ?? run.period, config.tz),
    kpis, highlights: (run.report?.highlights ?? []).map((h) => h.text), error: run.error,
  };
}

export const runLink = (dashboard: string | null, pid: string, summaryId: string, runId: string, download?: 'pptx' | 'pdf') =>
  (dashboard ? `${dashboard}/#/p/${pid}/summaries/${summaryId}?run=${runId}${download ? `&download=${download}` : ''}` : '');

const SCHEDULE_WORD: Record<SummarySchedule, string> = { off: '', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };

/** The email to recipients after a scheduled run: plain text, the headline numbers and links. */
export function summaryEmail(s: Pick<Row, 'project_id' | 'id' | 'name' | 'schedule' | 'dashboard_url'>, projectName: string, run: SummaryRun, config: SummaryConfig): { subject: string; text: string } {
  const period = periodLabel(run.report?.period ?? run.period, config.tz);
  const word = SCHEDULE_WORD[s.schedule];
  const subject = `${run.status === 'failed' ? 'Failed: ' : ''}${s.name} · ${projectName} · ${period}`;
  const lines = [`${word ? `${word} executive summary` : 'Executive summary'} for ${projectName}: ${period}${run.report ? `, compared with ${periodLabel(run.report.previous, config.tz)}` : ''}.`, ''];
  if (!run.report) lines.push(`The run failed: ${run.error ?? 'unknown error'}`, '');
  else {
    if (run.report.highlights.length) {
      lines.push('Highlights', ...run.report.highlights.map((h) => `  • ${h.text}`), '');
    }
    for (const sec of run.report.sections) {
      if (sec.status !== 'ok') continue;
      const kpis = sec.kpis.filter((k) => k.value != null);
      if (!kpis.length) continue;
      lines.push(sec.title, ...kpis.map((k) => `  ${kpiLine(k)}`), '');
    }
  }
  const link = runLink(s.dashboard_url, s.project_id, s.id, run.id);
  if (link) lines.push(`Open the report: ${link}`, `Download the PowerPoint: ${runLink(s.dashboard_url, s.project_id, s.id, run.id, 'pptx')}`, `Download the PDF: ${runLink(s.dashboard_url, s.project_id, s.id, run.id, 'pdf')}`, '');
  lines.push('You get this because you are on the summary’s list of recipients. Anyone in the project can change it.');
  return { subject, text: lines.join('\n') };
}

async function deliver(s: Row, run: SummaryRun): Promise<void> {
  const config = run.report ? { ...s.config, range: run.report.range, tz: run.report.tz } : s.config;
  await notifyExecutiveSummary(s.project_id, noticeOf(s, run, config));
  if (run.trigger !== 'scheduled' || !emailEnabled()) return;
  const recipients: string[] = [];
  for (const e of s.recipients ?? []) if (await canOpen(e, s.project_id)) recipients.push(e); // they may have left the project
  if (!recipients.length) return;
  const [p] = await query<{ name: string }>('SELECT name FROM projects WHERE id = $1', [s.project_id]);
  const mail = summaryEmail(s, p?.name ?? 'your project', run, config);
  await sendEmail({ to: recipients, ...mail });
}

// ---------------------------------------------------------------- schedule

/** From the monitor (every minute, acting every 15): start the scheduled runs that are due, and fail the stuck ones. */
export async function sweep(now = Date.now()): Promise<{ started: number }> {
  const last = await getJobState(SWEEP_JOB);
  if (last && now - last.getTime() < SWEEP_EVERY_MS - 5000) return { started: 0 };
  await setJobState(SWEEP_JOB, new Date(now));
  await execute(`UPDATE summary_runs SET status = 'failed', error = 'The run stopped before it finished', finished_at = now() WHERE status = 'running' AND created_at < $1`,
    [new Date(now - STUCK_MS)]);
  const rows = await query<Row>(`SELECT s.* FROM summaries s JOIN projects p ON p.id = s.project_id WHERE s.schedule <> 'off'`);
  let started = 0;
  for (const r of rows) {
    const slot = lastSlot(scheduleOf({ ...r, tz: r.config.tz }), now, SLOT_GRACE_MS);
    if (!slot || (r.last_slot && r.last_slot.getTime() >= slot)) continue;
    const claimed = await execute('UPDATE summaries SET last_slot = $3 WHERE project_id = $1 AND id = $2 AND (last_slot IS NULL OR last_slot < $3)',
      [r.project_id, r.id, new Date(slot)]);
    if (!claimed) continue;
    try {
      await startRun(r.project_id, r.id, null, 'scheduled', now);
      started++;
    } catch (err) {
      console.warn(JSON.stringify({ msg: 'scheduled summary failed', project: r.project_id, summary: r.id, error: String(err) }));
    }
  }
  return { started };
}

/** For the trigger editor and MCP: a short description of a KPI with its change. */
export const kpiText = (k: SummaryKpi) => `${k.label} ${formatValue(k.value, k.unit, k.currency)}${k.trend ? ` ${arrow(k.trend)} ${formatChange(k)}` : ''}`;
