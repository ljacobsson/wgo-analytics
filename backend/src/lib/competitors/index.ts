import { randomUUID } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import {
  MAX_WATCHED_COMPETITORS, type Competitor, type CompetitorChange, type CompetitorCheck, type CompetitorDetail, type CompetitorDigest, type CompetitorInput,
  type CompetitorItem, type CompetitorPage, type CompetitorPriceChange, type CompetitorReport, type CompetitorReportNotice, type CompetitorReportSummary,
  type CompetitorSuggestionBatch, type CompetitorWatchSettings, type CompetitorWatchSettingsInput, type CompetitorWatchState, type SiteSchedule,
} from '../../contract';
import { redactSecrets } from '../aiSearch/redact';
import { collectionPaused } from '../budgets';
import { execute, query } from '../db';
import { estimateCost } from '../fixAgent/agent';
import { effectiveConfig, modelLabel } from '../fixConfig';
import { HttpError } from '../http';
import { aiSearchOn, siteReviewOn } from '../installSettings';
import { getJobState, setJobState } from '../jobState';
import { featureAllowed } from '../limits';
import { isUuid } from '../projects';
import { lastSlot, nextSlot, siteOrigin, validTz } from '../siteReviews';
import { location } from '../store/files';
import { CHECK_ESTIMATE, COMPARE_ESTIMATE, DIGEST_ESTIMATE, SUGGEST_ESTIMATE } from './prompt';

/**
 * Competitor watch (the contract's "Competitor watch" section): which competitors a project watches, when they're
 * checked, and the reports. A report is one check of each watched competitor (check.ts, in SiteReviewFunction, one
 * invocation per competitor); the last check to finish writes the report's digest and notifies the project's
 * competitor_watch triggers. Suggested competitors: suggest.ts.
 *
 * AI search's competitors with a domain are watched without asking (sync): each is a row with its ai_competitor_id,
 * so removing one here (status 'removed') keeps it out. Removed competitors keep their history.
 */

export const DAY = 86_400_000;
/** A check still queued or running after this long lost its function (it stops reading pages after 8 minutes). */
export const CHECK_MS = 15 * 60_000;
/** Reports an owner (or MCP) starts in a day. */
export const MAX_MANUAL_PER_DAY = 6;
const SWEEP_JOB = 'competitor_watch_sweep';
const SWEEP_EVERY_MS = 15 * 60_000;
const SLOT_GRACE_MS = 6 * 3600_000;
const MAX_REPORTS = 20;

const DEFAULTS: CompetitorWatchSettingsInput = { schedule: 'weekly', weekday: 1, monthday: 1, hour: 7, tz: 'UTC', maxPages: 12, capUsd: null };

// ---------------------------------------------------------------- rows

export interface SettingsRow {
  project_id: string; schedule: SiteSchedule; weekday: number; monthday: number; hour: number; tz: string; max_pages: number;
  cap_usd: number | null; last_slot: Date | null; updated_by: string | null; updated_at: Date | null;
}
export interface CompetitorRow {
  project_id: string; id: string; name: string; origin: string; source: Competitor['source']; ai_competitor_id: string | null;
  focus: string | null; paths: string[] | null; status: 'watching' | 'removed'; added_by: string | null; created_at: Date;
}
export interface ReportRow {
  project_id: string; id: string; trigger: CompetitorReport['trigger']; requested_by: string | null; status: 'running' | 'summarizing' | 'done' | 'failed';
  digest: CompetitorDigest | null; cost_usd: number | null; error: string | null; created_at: Date; finished_at: Date | null;
}
/** What a check keeps: the ledger after it, and what changed since the competitor's previous check. */
export interface StoredState { items: CompetitorItem[]; summary: string | null }
export interface StoredChanges { changes: CompetitorChange[]; newPages: CompetitorCheck['newPages']; gonePages: string[]; prices: CompetitorPriceChange[] }
export interface CheckRow {
  project_id: string; id: string; report_id: string; competitor_id: string; status: CompetitorCheck['status']; baseline: boolean;
  pages: CompetitorPage[] | null; state: StoredState | null; changes: StoredChanges | null; data_key: string | null;
  skipped: CompetitorCheck['skipped']; cost_usd: number | null; error: string | null; created_at: Date; started_at: Date | null; finished_at: Date | null;
}

const usd = (v: number | null | undefined) => (v == null ? null : Math.round(Number(v) * 1e6) / 1e6);
export const staleCheck = (r: Pick<CheckRow, 'status' | 'started_at' | 'created_at'>, now: number) =>
  (r.status === 'queued' || r.status === 'running') && now - (r.started_at ?? r.created_at).getTime() > CHECK_MS;

export const competitorRows = (pid: string, all = false) =>
  query<CompetitorRow>(`SELECT * FROM competitors WHERE project_id = $1 ${all ? '' : `AND status = 'watching'`} ORDER BY created_at, name`, [pid]);

// ---------------------------------------------------------------- whether it can run

/** Why checks can't run for the project now, or null. */
export async function notReady(pid: string): Promise<string | null> {
  const [sr, ai] = await Promise.all([siteReviewOn(), aiSearchOn()]);
  if (!sr && !ai) return 'Competitor watch runs with Site reviews or AI search, and an admin hasn’t turned either on for this WGO';
  const allowed = (await Promise.all([sr && featureAllowed(pid, 'siteReview'), ai && featureAllowed(pid, 'aiSearch')])).some(Boolean);
  if (!allowed) return 'Competitor watch isn’t included in this workspace’s plan (it comes with Site reviews or AI search)';
  if (await collectionPaused(pid)) return 'A cost budget stopped this project, so competitors aren’t checked either';
  return null;
}

// ---------------------------------------------------------------- settings

export async function settingsRow(pid: string): Promise<SettingsRow | null> {
  return (await query<SettingsRow>('SELECT * FROM competitor_watch_settings WHERE project_id = $1', [pid]))[0] ?? null;
}
const inputOf = (r: SettingsRow | null): CompetitorWatchSettingsInput => r
  ? { schedule: r.schedule, weekday: r.weekday, monthday: r.monthday, hour: r.hour, tz: r.tz, maxPages: r.max_pages, capUsd: r.cap_usd == null ? null : Number(r.cap_usd) }
  : { ...DEFAULTS };

function settingsOf(r: SettingsRow | null, now: number): CompetitorWatchSettings {
  const s = inputOf(r);
  // nothing is scheduled before the first report: the owner starts watching
  const next = r ? nextSlot(s, now) : null;
  return { ...s, nextRunAt: next == null ? null : new Date(next).toISOString(), updatedBy: r?.updated_by ?? null, updatedAt: r?.updated_at?.toISOString() ?? null };
}

const int = (v: unknown, min: number, max: number, name: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}`);
  return n;
};

async function writeSettings(pid: string, s: CompetitorWatchSettingsInput, email: string | null, lastSlotAt: Date | null): Promise<void> {
  await execute(
    `INSERT INTO competitor_watch_settings (project_id, schedule, weekday, monthday, hour, tz, max_pages, cap_usd, last_slot, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
     ON CONFLICT (project_id) DO UPDATE SET schedule = EXCLUDED.schedule, weekday = EXCLUDED.weekday, monthday = EXCLUDED.monthday, hour = EXCLUDED.hour,
       tz = EXCLUDED.tz, max_pages = EXCLUDED.max_pages, cap_usd = EXCLUDED.cap_usd, last_slot = EXCLUDED.last_slot, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [pid, s.schedule, s.weekday, s.monthday, s.hour, s.tz, s.maxPages, s.capUsd, lastSlotAt, email]);
}

/** PATCH …/competitors/settings (owners) */
export async function saveSettings(pid: string, email: string, body: Partial<CompetitorWatchSettingsInput> | null, now = Date.now()): Promise<CompetitorWatchState> {
  const row = await settingsRow(pid);
  const cur = inputOf(row);
  const b = body ?? {};
  const next = { ...cur };
  if (b.schedule !== undefined) {
    if (!['off', 'daily', 'weekly', 'monthly'].includes(b.schedule)) throw new HttpError(400, 'schedule must be off, daily, weekly or monthly');
    next.schedule = b.schedule;
  }
  if (b.weekday !== undefined) next.weekday = int(b.weekday, 0, 6, 'weekday');
  if (b.monthday !== undefined) next.monthday = int(b.monthday, 1, 28, 'monthday');
  if (b.hour !== undefined) next.hour = int(b.hour, 0, 23, 'hour');
  if (b.tz !== undefined) next.tz = validTz(b.tz);
  if (b.maxPages !== undefined) next.maxPages = int(b.maxPages, 3, 25, 'maxPages');
  if (b.capUsd !== undefined) {
    const v = b.capUsd === null ? null : Number(b.capUsd);
    if (v !== null && (!Number.isFinite(v) || v <= 0 || v > 10_000)) throw new HttpError(400, 'capUsd must be a dollar amount above 0, or null for no cap');
    next.capUsd = v === null ? null : Math.round(v * 100) / 100;
  }
  // a changed schedule counts from now: the slot that just passed doesn't run
  const changed = !row || next.schedule !== cur.schedule || next.weekday !== cur.weekday || next.monthday !== cur.monthday || next.hour !== cur.hour || next.tz !== cur.tz;
  const slot = changed ? lastSlot(next, now) : null;
  await writeSettings(pid, next, email, changed ? (slot == null ? null : new Date(slot)) : row!.last_slot);
  return getState(pid, true, now);
}

// ---------------------------------------------------------------- AI search's competitors

interface AiCompetitorJson { id: string; name: string; domains?: string[] }

/** Websites of the form people type them: "acme.com", "https://www.acme.com/en" → "https://acme.com", "https://www.acme.com". */
export function originOf(v: unknown): string | null {
  const raw = typeof v === 'string' ? v.trim() : '';
  if (!raw || raw.length > 300) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || /^\d+(\.\d+)+$/.test(host) || host === 'localhost') return null;
    return `${u.protocol}//${host}${u.port ? `:${u.port}` : ''}`;
  } catch {
    return null;
  }
}
const bare = (origin: string) => { try { return new URL(origin).hostname.replace(/^www\./, ''); } catch { return origin; } };
export const sameOrigin = (a: string, b: string) => bare(a) === bare(b);

/** Watch AI search's competitors that have a domain and aren't rows yet (removed ones stay removed). */
export async function syncAiSearch(pid: string): Promise<Array<{ id: string; name: string }>> {
  const [[s], rows] = await Promise.all([
    query<{ competitors: AiCompetitorJson[] | null }>('SELECT competitors FROM ai_search_settings WHERE project_id = $1', [pid]).catch(() => []),
    competitorRows(pid, true),
  ]);
  const without: Array<{ id: string; name: string }> = [];
  let watching = rows.filter((r) => r.status === 'watching').length;
  for (const c of s?.competitors ?? []) {
    if (!c?.id || !c.name || rows.some((r) => r.ai_competitor_id === c.id)) continue;
    const origin = (c.domains ?? []).map(originOf).find((o): o is string => !!o);
    if (!origin) { without.push({ id: c.id, name: c.name }); continue; }
    const same = rows.find((r) => sameOrigin(r.origin, origin));
    if (same) {
      // watched already under another source: remember where it's from, so it isn't added twice
      await execute('UPDATE competitors SET ai_competitor_id = $3 WHERE project_id = $1 AND id = $2 AND ai_competitor_id IS NULL', [pid, same.id, c.id]);
      same.ai_competitor_id = c.id;
      continue;
    }
    if (watching >= MAX_WATCHED_COMPETITORS) continue;
    const id = randomUUID();
    await execute(
      `INSERT INTO competitors (project_id, id, name, origin, source, ai_competitor_id, status, added_by, created_at) VALUES ($1, $2, $3, $4, 'ai_search', $5, 'watching', NULL, now())`,
      [pid, id, c.name.slice(0, 80), origin, c.id]);
    rows.push({ project_id: pid, id, name: c.name, origin, source: 'ai_search', ai_competitor_id: c.id, focus: null, paths: [], status: 'watching', added_by: null, created_at: new Date() });
    watching++;
  }
  return without;
}

// ---------------------------------------------------------------- competitors

const text = (v: unknown, what: string, max: number, min = 0): string => {
  if (typeof v !== 'string') throw new HttpError(400, `${what} must be text`);
  const t = v.replace(/\s+/g, ' ').trim();
  if (t.length < min) throw new HttpError(400, `${what} can’t be empty`);
  if (t.length > max) throw new HttpError(400, `${what} is at most ${max} characters`);
  return t;
};
function pathsOf(v: unknown): string[] {
  if (!Array.isArray(v)) throw new HttpError(400, 'paths must be a list');
  if (v.length > 10) throw new HttpError(400, 'paths: at most 10');
  return [...new Set(v.map((p) => {
    const t = text(p, 'A path', 200, 1);
    let path = t;
    try { path = /^https?:\/\//i.test(t) ? new URL(t).pathname + new URL(t).search : t; } catch { /* as typed */ }
    if (!path.startsWith('/')) path = `/${path}`;
    return path.replace(/\/{2,}/g, '/').replace(/(.)\/+$/, '$1');
  }))];
}

/** POST …/competitors (owners): watch a competitor; one removed before with the same site comes back with its history. */
export async function addCompetitor(pid: string, email: string, body: Partial<CompetitorInput> | null, source: Competitor['source'] = 'manual', now = Date.now()): Promise<CompetitorWatchState> {
  const name = text(body?.name, 'name', 80, 1);
  const origin = originOf(body?.url);
  if (!origin) throw new HttpError(400, 'url must be the competitor’s website, e.g. https://www.example.com');
  const own = await siteOrigin(pid);
  if (own && sameOrigin(own, origin)) throw new HttpError(400, 'That’s this project’s own website');
  const focus = body?.focus == null ? null : text(body.focus, 'focus', 300) || null;
  const paths = body?.paths === undefined ? [] : pathsOf(body.paths);
  const rows = await competitorRows(pid, true);
  const same = rows.find((r) => sameOrigin(r.origin, origin));
  if (same?.status === 'watching') throw new HttpError(409, `${same.name} is watched already`);
  if (rows.filter((r) => r.status === 'watching').length >= MAX_WATCHED_COMPETITORS) {
    throw new HttpError(409, `A project watches at most ${MAX_WATCHED_COMPETITORS} competitors: remove one first`);
  }
  if (same) {
    await execute(`UPDATE competitors SET status = 'watching', name = $3, focus = $4, paths = $5::jsonb WHERE project_id = $1 AND id = $2`,
      [pid, same.id, name, focus, JSON.stringify(paths)]);
  } else {
    await execute(
      `INSERT INTO competitors (project_id, id, name, origin, source, focus, paths, status, added_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'watching', $8, $9)`,
      [pid, randomUUID(), name, origin, source, focus, JSON.stringify(paths), email, new Date(now)]);
  }
  return getState(pid, true, now);
}

async function competitorRow(pid: string, id: string): Promise<CompetitorRow> {
  const [r] = isUuid(id) ? await query<CompetitorRow>('SELECT * FROM competitors WHERE project_id = $1 AND id = $2', [pid, id]) : [];
  if (!r) throw new HttpError(404, 'Competitor not found');
  return r;
}

/** PATCH …/competitors/{id} {name?, focus?, paths?} (owners) */
export async function updateCompetitor(pid: string, id: string, body: Record<string, unknown> | null): Promise<CompetitorWatchState> {
  const r = await competitorRow(pid, id);
  const name = body?.name === undefined ? r.name : text(body.name, 'name', 80, 1);
  const focus = body?.focus === undefined ? r.focus : body.focus === null ? null : text(body.focus, 'focus', 300) || null;
  const paths = body?.paths === undefined ? r.paths ?? [] : pathsOf(body.paths);
  await execute('UPDATE competitors SET name = $3, focus = $4, paths = $5::jsonb WHERE project_id = $1 AND id = $2', [pid, id, name, focus, JSON.stringify(paths)]);
  return getState(pid, true);
}

/** DELETE …/competitors/{id} (owners): not watched any more; its checks stay in the reports they're in. */
export async function removeCompetitor(pid: string, id: string): Promise<CompetitorWatchState> {
  await competitorRow(pid, id);
  await execute(`UPDATE competitors SET status = 'removed' WHERE project_id = $1 AND id = $2`, [pid, id]);
  return getState(pid, true);
}

// ---------------------------------------------------------------- reading

export async function checkRows(pid: string, where: string, params: unknown[]): Promise<CheckRow[]> {
  return query<CheckRow>(`SELECT * FROM competitor_checks WHERE project_id = $1 AND ${where}`, [pid, ...params]);
}

export function toCheck(r: CheckRow, c: Pick<CompetitorRow, 'name' | 'origin'> | undefined, now = Date.now()): CompetitorCheck {
  const lost = staleCheck(r, now);
  return {
    id: r.id, reportId: r.report_id, competitorId: r.competitor_id, name: c?.name ?? 'Removed competitor', origin: c?.origin ?? '',
    status: lost ? 'failed' : r.status, baseline: r.baseline, pages: r.pages ?? [],
    changes: r.changes?.changes ?? [], newPages: r.changes?.newPages ?? [], gonePages: r.changes?.gonePages ?? [], prices: r.changes?.prices ?? [],
    items: r.baseline ? r.state?.items ?? null : null, summary: r.baseline ? r.state?.summary ?? null : null,
    skipped: r.skipped, costUsd: usd(r.cost_usd), error: lost ? 'The check didn’t finish' : r.error,
    createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
  };
}

const reportStatus = (r: ReportRow): CompetitorReport['status'] => (r.status === 'summarizing' ? 'running' : r.status);

export function toReport(r: ReportRow, checks: CheckRow[], names: Map<string, CompetitorRow>, now = Date.now()): CompetitorReport {
  const list = checks.map((c) => toCheck(c, names.get(c.competitor_id), now)).sort((a, b) => a.name.localeCompare(b.name));
  const costs = [r.cost_usd, ...checks.map((c) => c.cost_usd)].filter((x): x is number => x != null);
  return {
    id: r.id, trigger: r.trigger, requestedBy: r.requested_by, status: reportStatus(r),
    baseline: list.length > 0 && list.every((c) => c.baseline), checks: list, digest: r.digest,
    changes: list.reduce((n, c) => n + c.changes.length, 0),
    costUsd: costs.length ? usd(costs.reduce((a, b) => a + Number(b), 0)) : null,
    error: r.error, createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
  };
}

/** GET …/competitors/reports/{id} (members) */
export async function getReport(pid: string, id: string, now = Date.now()): Promise<CompetitorReport> {
  const [r] = isUuid(id) ? await query<ReportRow>('SELECT * FROM competitor_reports WHERE project_id = $1 AND id = $2', [pid, id]) : [];
  if (!r) throw new HttpError(404, 'Report not found');
  const [checks, comps] = await Promise.all([checkRows(pid, 'report_id = $2', [id]), competitorRows(pid, true)]);
  return toReport(r, checks, new Map(comps.map((c) => [c.id, c])), now);
}

/** What the model cost the project this month: checks, digests, suggestions and comparisons. */
export async function monthSpent(pid: string, now = Date.now()): Promise<number> {
  const start = new Date(`${new Date(now).toISOString().slice(0, 7)}-01T00:00:00Z`);
  const sums = await Promise.all(['competitor_checks', 'competitor_reports', 'competitor_suggestions', 'competitor_comparisons'].map((t) =>
    query<{ s: number | null }>(`SELECT sum(cost_usd) AS s FROM ${t} WHERE project_id = $1 AND created_at >= $2`, [pid, start])));
  return Math.round(sums.reduce((n, [r]) => n + Number(r?.s ?? 0), 0) * 1e6) / 1e6;
}

/** Whether `more` dollars of the model fit under the project's cap this month. */
export async function fitsCap(pid: string, more: number, now = Date.now()): Promise<boolean> {
  const s = await settingsRow(pid);
  if (s?.cap_usd == null) return true;
  return (await monthSpent(pid, now)) + more <= Number(s.cap_usd);
}

export function toCompetitor(r: CompetitorRow, last: CheckRow | undefined, ledger: CheckRow | undefined, now = Date.now()): Competitor {
  return {
    id: r.id, name: r.name, origin: r.origin, source: r.source, aiCompetitorId: r.ai_competitor_id, focus: r.focus, paths: r.paths ?? [],
    addedBy: r.added_by, createdAt: r.created_at.toISOString(),
    items: ledger?.state?.items.length ?? 0, summary: ledger?.state?.summary ?? null,
    lastCheck: last ? {
      id: last.id, reportId: last.report_id, status: staleCheck(last, now) ? 'failed' : last.status,
      at: (last.finished_at ?? last.created_at).toISOString(), changes: last.changes?.changes.length ?? 0,
    } : null,
  };
}

/** GET …/competitors (members) */
export async function getState(pid: string, canManage: boolean, now = Date.now()): Promise<CompetitorWatchState> {
  const without = await syncAiSearch(pid);
  const [settings, comps, reports, ready, cfg, spent, [suggest]] = await Promise.all([
    settingsRow(pid), competitorRows(pid, true),
    query<ReportRow>(`SELECT * FROM competitor_reports WHERE project_id = $1 ORDER BY created_at DESC LIMIT ${MAX_REPORTS}`, [pid]),
    notReady(pid), effectiveConfig(pid), monthSpent(pid, now),
    query<SuggestionBatchRow>('SELECT * FROM competitor_suggestions WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1', [pid]),
  ]);
  const ids = reports.map((r) => r.id);
  const checks = ids.length ? await checkRows(pid, `report_id IN (${ids.map((_, i) => `$${i + 2}`).join(', ')})`, ids) : [];
  const names = new Map(comps.map((c) => [c.id, c]));
  const byReport = new Map<string, CheckRow[]>();
  for (const c of checks) byReport.set(c.report_id, [...(byReport.get(c.report_id) ?? []), c]);
  const watching = comps.filter((c) => c.status === 'watching');
  // each competitor's latest check, and the latest one that kept a ledger (it may be older than the last 20 reports)
  const ledgers = watching.length ? await latestLedgers(pid, watching.map((c) => c.id)) : new Map<string, CheckRow>();
  const lastOf = new Map<string, CheckRow>();
  for (const c of [...checks].sort((a, b) => b.created_at.getTime() - a.created_at.getTime())) if (!lastOf.has(c.competitor_id)) lastOf.set(c.competitor_id, c);
  const summaries: CompetitorReportSummary[] = reports.map((r) => {
    const full = toReport(r, byReport.get(r.id) ?? [], names, now);
    return {
      id: full.id, trigger: full.trigger, status: full.status, baseline: full.baseline, changes: full.changes, costUsd: full.costUsd,
      createdAt: full.createdAt, finishedAt: full.finishedAt, competitors: full.checks.length, headline: full.digest?.headline ?? null,
    };
  });
  const per = estimateCost(cfg.modelId, CHECK_ESTIMATE), dig = estimateCost(cfg.modelId, DIGEST_ESTIMATE), sug = estimateCost(cfg.modelId, SUGGEST_ESTIMATE);
  const { comparisonState } = await import('./compare');
  const topics = await comparisonState(pid, ledgers, now);
  return {
    canManage, ready, model: modelLabel(cfg.provider, cfg.modelId),
    estimate: { perCompetitorUsd: per, digestUsd: dig, suggestUsd: sug, compareUsd: estimateCost(cfg.modelId, COMPARE_ESTIMATE) },
    usage: { month: new Date(now).toISOString().slice(0, 7), spentUsd: spent, capUsd: settings?.cap_usd == null ? null : Number(settings.cap_usd) },
    settings: settingsOf(settings, now),
    competitors: watching.map((c) => toCompetitor(c, lastOf.get(c.id), ledgers.get(c.id), now)),
    aiSearchWithoutSite: without.filter((w) => !comps.some((c) => c.ai_competitor_id === w.id)),
    reports: summaries,
    latest: reports[0] ? toReport(reports[0], byReport.get(reports[0].id) ?? [], names, now) : null,
    suggestions: suggest ? toBatch(suggest, now) : null,
    ...topics,
  };
}

/** Each competitor's latest done check with a ledger. */
export async function latestLedgers(pid: string, competitorIds: string[]): Promise<Map<string, CheckRow>> {
  const out = new Map<string, CheckRow>();
  await Promise.all(competitorIds.map(async (id) => {
    const [r] = await query<CheckRow>(
      `SELECT * FROM competitor_checks WHERE project_id = $1 AND competitor_id = $2 AND status = 'done' AND state IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [pid, id]);
    if (r) out.set(id, r);
  }));
  return out;
}

/** GET …/competitors/{id} (members): the ledger, and what changed check by check. */
export async function getCompetitor(pid: string, id: string, now = Date.now()): Promise<CompetitorDetail> {
  const r = await competitorRow(pid, id);
  const rows = await query<CheckRow>(
    `SELECT * FROM competitor_checks WHERE project_id = $1 AND competitor_id = $2 AND status = 'done' ORDER BY created_at DESC LIMIT 12`, [pid, id]);
  const ledger = rows.find((x) => x.state);
  return {
    competitor: toCompetitor(r, rows[0], ledger, now),
    items: ledger?.state?.items ?? [],
    history: rows.map((x) => ({
      checkId: x.id, reportId: x.report_id, at: (x.finished_at ?? x.created_at).toISOString(), baseline: x.baseline,
      changes: x.changes?.changes ?? [], newPages: x.changes?.newPages ?? [], prices: x.changes?.prices ?? [],
    })),
  };
}

// ---------------------------------------------------------------- starting a report

/** POST …/competitors/reports (owners, MCP) and the schedule: a check of every watched competitor. */
export async function startReport(pid: string, email: string | null, trigger: CompetitorReport['trigger'], body: { tz?: unknown } | null = null, now = Date.now()): Promise<CompetitorReport> {
  const reason = await notReady(pid);
  if (reason) throw new HttpError(409, reason);
  await syncAiSearch(pid);
  const comps = await competitorRows(pid);
  if (!comps.length) throw new HttpError(409, 'Add a competitor to watch first');
  const recent = await query<ReportRow>('SELECT * FROM competitor_reports WHERE project_id = $1 AND created_at > $2', [pid, new Date(now - DAY)]);
  for (const r of recent.filter((x) => x.status === 'running' || x.status === 'summarizing')) {
    const checks = await checkRows(pid, 'report_id = $2', [r.id]);
    if (checks.some((c) => !staleCheck(c, now) && (c.status === 'queued' || c.status === 'running')) || now - r.created_at.getTime() < CHECK_MS) {
      throw new HttpError(409, 'Competitors are being checked already');
    }
  }
  if (trigger !== 'scheduled' && recent.filter((r) => r.trigger !== 'scheduled').length >= MAX_MANUAL_PER_DAY) {
    throw new HttpError(429, `At most ${MAX_MANUAL_PER_DAY} checks a day. Try again tomorrow`);
  }
  let settings = await settingsRow(pid);
  if (trigger !== 'scheduled' && settings?.cap_usd != null && (await monthSpent(pid, now)) >= Number(settings.cap_usd)) {
    throw new HttpError(409, 'This month’s cap for competitor watch is reached: raise it in the settings, or wait for next month');
  }
  if (!settings) {
    // the first report starts the schedule: weekly, in the owner's time zone (the dashboard sends it)
    let tz = 'UTC';
    try { if (body?.tz !== undefined) tz = validTz(body.tz); } catch { /* UTC */ }
    const s = { ...DEFAULTS, tz };
    const slot = lastSlot(s, now);
    await writeSettings(pid, s, email, slot == null ? null : new Date(slot));
    settings = await settingsRow(pid);
  }
  const id = randomUUID();
  await execute(`INSERT INTO competitor_reports (project_id, id, trigger, requested_by, status, created_at) VALUES ($1, $2, $3, $4, 'running', $5)`,
    [pid, id, trigger, email, new Date(now)]);
  const ledgers = await latestLedgers(pid, comps.map((c) => c.id));
  const checkIds: string[] = [];
  for (const c of comps) {
    const cid = randomUUID();
    checkIds.push(cid);
    await execute(
      `INSERT INTO competitor_checks (project_id, id, report_id, competitor_id, status, baseline, created_at) VALUES ($1, $2, $3, $4, 'queued', $5, $6)`,
      [pid, cid, id, c.id, !ledgers.has(c.id), new Date(now)]);
  }
  for (const cid of checkIds) {
    try {
      await dispatch('competitor_check', pid, cid);
    } catch (err) {
      console.warn(JSON.stringify({ msg: 'starting a competitor check failed', projectId: pid, error: String(err) }));
      await execute(`UPDATE competitor_checks SET status = 'failed', error = 'Couldn’t start', finished_at = now() WHERE project_id = $1 AND id = $2 AND status = 'queued'`, [pid, cid]);
    }
  }
  return getReport(pid, id, now);
}

let lambda: LambdaClient | undefined;
/** Hand a check, a suggestion batch or a comparison to SiteReviewFunction (async); locally, without the function, it runs in this process. */
export async function dispatch(mode: 'competitor_check' | 'competitor_suggest' | 'competitor_compare', projectId: string, id: string): Promise<void> {
  const fn = process.env.SITE_REVIEW_FUNCTION;
  if (!fn) {
    const run = mode === 'competitor_check' ? (await import('./check')).runCheck
      : mode === 'competitor_suggest' ? (await import('./suggest')).runSuggestions : (await import('./compare')).runComparison;
    void run(projectId, id).catch((err) => console.error(`${mode} failed`, redactSecrets(String(err))));
    return;
  }
  lambda ??= new LambdaClient({});
  await lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ mode, projectId, id })) }));
}

// ---------------------------------------------------------------- suggestions (rows; the work is in suggest.ts)

export interface SuggestionBatchRow {
  project_id: string; id: string; status: CompetitorSuggestionBatch['status']; requested_by: string | null;
  suggestions: CompetitorSuggestionBatch['suggestions'] | null; dropped: number; cost_usd: number | null; error: string | null;
  created_at: Date; finished_at: Date | null;
}
export const SUGGEST_MS = 10 * 60_000;
export function toBatch(r: SuggestionBatchRow, now = Date.now()): CompetitorSuggestionBatch {
  const lost = (r.status === 'queued' || r.status === 'running') && now - r.created_at.getTime() > SUGGEST_MS;
  return {
    id: r.id, status: lost ? 'failed' : r.status, suggestions: r.suggestions ?? [], dropped: r.dropped, costUsd: usd(r.cost_usd),
    error: lost ? 'Suggesting didn’t finish' : r.error, createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
  };
}

// ---------------------------------------------------------------- the schedule, and checks that lost their function

/**
 * From the monitor, every 15 minutes: starts each project's scheduled report, and ends checks that lost their
 * function (and so the reports waiting for them).
 */
export async function sweep(now = Date.now()): Promise<{ started: number; ended: number }> {
  const last = await getJobState(SWEEP_JOB);
  if (last && now - last.getTime() < SWEEP_EVERY_MS - 5000) return { started: 0, ended: 0 };
  await setJobState(SWEEP_JOB, new Date(now));
  let started = 0, ended = 0;
  const [sr, ai] = await Promise.all([siteReviewOn(), aiSearchOn()]);
  if (sr || ai) {
    const rows = await query<SettingsRow>(`SELECT s.* FROM competitor_watch_settings s JOIN projects p ON p.id = s.project_id WHERE s.schedule <> 'off'`);
    for (const r of rows) {
      const slot = lastSlot(inputOf(r), now, SLOT_GRACE_MS);
      if (!slot || (r.last_slot && r.last_slot.getTime() >= slot)) continue;
      await execute('UPDATE competitor_watch_settings SET last_slot = $2 WHERE project_id = $1', [r.project_id, new Date(slot)]);
      try {
        await startReport(r.project_id, null, 'scheduled', null, now);
        started++;
      } catch (err) {
        if (!(err instanceof HttpError) || err.status >= 500) console.warn(JSON.stringify({ msg: 'scheduled competitor check failed', project: r.project_id, error: String(err) }));
      }
    }
  }
  // checks whose function died, and reports stuck after their last check
  const open = await query<ReportRow>(`SELECT * FROM competitor_reports WHERE status IN ('running', 'summarizing') AND created_at > $1`, [new Date(now - 7 * DAY)]);
  for (const r of open) {
    const lost = await execute(
      `UPDATE competitor_checks SET status = 'failed', error = 'The check didn’t finish', finished_at = now()
        WHERE project_id = $1 AND report_id = $2 AND status IN ('queued', 'running') AND COALESCE(started_at, created_at) < $3`,
      [r.project_id, r.id, new Date(now - CHECK_MS)]);
    ended += lost;
    if (r.status === 'summarizing' && now - r.created_at.getTime() > 3 * CHECK_MS) {
      await execute(`UPDATE competitor_reports SET status = 'done', error = 'The digest wasn’t written', finished_at = now() WHERE project_id = $1 AND id = $2 AND status = 'summarizing'`, [r.project_id, r.id]);
    } else if (lost || r.status === 'running') {
      const { finishReport } = await import('./check');
      await finishReport(r.project_id, r.id).catch((err) => console.warn(JSON.stringify({ msg: 'ending a competitor report failed', error: String(err) })));
    }
  }
  return { started, ended };
}

// ---------------------------------------------------------------- notices, purging

export function noticeOf(report: CompetitorReport): CompetitorReportNotice {
  const rank = { high: 0, medium: 1, low: 2 } as const;
  const top = report.checks.flatMap((c) => c.changes.map((x) => ({
    competitor: c.name, type: x.type, kind: x.kind, text: (x.type === 'removed' ? x.before : x.after) ?? '', importance: x.importance, url: x.url,
  }))).sort((a, b) => rank[a.importance] - rank[b.importance]).slice(0, 5);
  return {
    id: report.id, status: report.status === 'failed' ? 'failed' : 'done', trigger: report.trigger, baseline: report.baseline,
    competitors: report.checks.length, changes: report.changes, headline: report.digest?.headline ?? null, summary: report.digest?.summary ?? null,
    error: report.error, top,
  };
}

export const dataPrefix = (pid: string) => `competitors/project_id=${pid}/`;

export async function purgeCompetitors(pid: string): Promise<void> {
  for (;;) {
    const files = await location().list(dataPrefix(pid));
    if (!files.length) break;
    await location().remove(files.map((f) => f.key));
    if (files.length < 1000) break;
  }
  for (const t of ['competitor_checks', 'competitor_reports', 'competitor_suggestions', 'competitor_comparisons', 'competitor_topics', 'competitors', 'competitor_watch_settings']) {
    await execute(`DELETE FROM ${t} WHERE project_id = $1`, [pid]);
  }
}
