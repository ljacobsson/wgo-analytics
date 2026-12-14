import type { DemoFinding, DemoPublicReport, DemoReport, DemoVitals, Filter } from '../../contract';
import * as A from '../analytics';
import { HttpError } from '../http';
import { query } from '../db';
import { listRecordings } from '../recordings';
import { rawQuery } from '../store/duck';
import type { DemoProgress } from './progress';
import { PROFILES, type ProfileId } from './profiles';

/**
 * The Website Experience Report of a demo (docs/instant-demo.md, phase 3), built from what this run stored in WGO
 * (vitals, errors, failed requests, pageviews, recordings) and what the simulator saw (pages that answered with an
 * error status, each visitor's path).
 *
 * Two kinds of content, kept apart everywhere they're shown:
 * - observed: technical facts the browsers measured on the site. They hold for anyone loading those pages
 *   from a similar place on a similar device, and the findings come only from these;
 * - simulated: what the five simulated visitors chose to do. It's how the site behaves when browsed, never
 *   evidence of what real visitors prefer or how they convert.
 *
 * `observed` is also the public version (`publicReport` checks it): counts, ratings, sanitized paths and findings
 * written from numbers. Error messages, request URLs, query strings and recordings never go into it.
 */

const LEAVE_TEXT: Record<string, string> = {
  done: 'Seen enough', slow: 'A page was too slow', blocked: 'Blocked by the site', robots: 'Kept out by robots.txt',
  'no-links': 'No more links', error: 'Something failed', deadline: 'Out of time', 'http-error': 'Hit an error page',
};
export const leaveText = (reason: string | null | undefined) => (reason && LEAVE_TEXT[reason]) || 'Still browsing';

/**
 * A path as it may appear in public: no query or fragment, and segments that look like identifiers, tokens or
 * addresses masked (a link can carry an order number, an email or a session id even on a public site).
 */
export function publicPath(raw: string): string {
  let p = String(raw ?? '');
  try { p = new URL(p, 'https://x.invalid').pathname; } catch { p = '/'; }
  const masked = p.split('/').map((seg) => {
    let s = seg;
    try { s = decodeURIComponent(seg); } catch { /* keep as is */ }
    const idLike = s.length > 32 || /@/.test(s) || /^\d{5,}$/.test(s) || /[0-9a-f]{12,}/i.test(s) || /^[0-9a-f-]{20,}$/i.test(s)
      || (s.length >= 16 && /\d/.test(s) && /[a-z]/i.test(s) && !/[-_.]/.test(s));
    // the mask itself stays as it is, so sanitizing twice gives the same path
    return idLike || s === '…' ? '…' : seg;
  });
  const out = masked.join('/') || '/';
  return out.length > 80 ? out.slice(0, 79) + '…' : out;
}

/** Google's Web Vitals thresholds: good up to the first, poor from the second. */
const LIMITS = { lcp: [2500, 4000], fcp: [1800, 3000], cls: [0.1, 0.25], inp: [200, 500], ttfb: [800, 1800] } as const;
export type Metric = keyof typeof LIMITS;
export function rate(metric: Metric, v: number | null | undefined): 'good' | 'needs-improvement' | 'poor' | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const [good, poor] = LIMITS[metric];
  return v <= good ? 'good' : v <= poor ? 'needs-improvement' : 'poor';
}
export const formatMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const NAMES: Record<Metric, string> = { lcp: 'Largest Contentful Paint', fcp: 'First Contentful Paint', cls: 'Cumulative Layout Shift', inp: 'Interaction to Next Paint', ttfb: 'Time to First Byte' };
const fmt = (m: Metric, v: number) => (m === 'cls' ? v.toFixed(2) : formatMs(v));

/** Findings, from the observed numbers only (never from what the simulated visitors chose). */
export function findings(o: Omit<DemoPublicReport, 'findings'>): DemoFinding[] {
  const out: DemoFinding[] = [];
  const v = o.vitals;
  for (const m of ['lcp', 'cls', 'inp', 'ttfb'] as const) {
    const value = v.all[m];
    const r = rate(m, value);
    if (!r || value === null) continue;
    if (r === 'good') continue;
    const worst = (['mobile', 'desktop'] as const).map((d) => ({ d, x: v[d][m] })).filter((x) => x.x !== null).sort((a, b) => b.x! - a.x!)[0];
    out.push({
      id: `vital-${m}`, severity: r === 'poor' ? 'bad' : 'warn',
      title: `${NAMES[m]} ${r === 'poor' ? 'is poor' : 'needs improvement'}: ${fmt(m, value)}`,
      detail: `75% of page loads were at or under ${fmt(m, value)} (good: ${fmt(m, LIMITS[m][0])} or less)${worst ? `, ${worst.d} ${fmt(m, worst.x!)}` : ''}.`,
    });
  }
  const dl = v.desktop.lcp, ml = v.mobile.lcp;
  if (dl !== null && ml !== null && ml > 2500 && ml > dl * 1.5) {
    out.push({ id: 'mobile-slower', severity: 'warn', title: 'Mobile pages load slower', detail: `Largest Contentful Paint was ${formatMs(ml)} on the phone screen and ${formatMs(dl)} on desktop.` });
  }
  if (o.slowestPages[0] && o.slowestPages[0].lcp > 4000) {
    const p = o.slowestPages[0];
    out.push({ id: 'slowest-page', severity: 'bad', title: `Slowest page: ${p.path}`, detail: `Its largest content took ${formatMs(p.lcp)} to appear (${p.device}).` });
  }
  if (o.errors > 0) out.push({ id: 'js-errors', severity: o.errors >= 5 ? 'bad' : 'warn', title: `${plural(o.errors, 'JavaScript error')}`, detail: 'Errors thrown by the site’s scripts while the pages were browsed.' });
  const f = o.failedRequests;
  if (f.total > 0) {
    const parts = [f.serverErrors && `${f.serverErrors} server errors (5xx)`, f.clientErrors && `${f.clientErrors} client errors (4xx)`, f.network && `${f.network} that never got an answer`].filter(Boolean);
    out.push({ id: 'failed-requests', severity: f.serverErrors ? 'bad' : 'warn', title: `${plural(f.total, 'failed request')}`, detail: `Requests the pages made: ${parts.join(', ')}.` });
  }
  if (o.brokenLinks.length) {
    out.push({ id: 'broken-links', severity: 'bad', title: `${plural(o.brokenLinks.length, 'broken link')}`, detail: o.brokenLinks.slice(0, 3).map((b) => `${b.path} (${b.status})`).join(', ') + (o.brokenLinks.length > 3 ? ', …' : '') });
  }
  if (!out.length && v.all.samples > 0) {
    out.push({ id: 'all-good', severity: 'good', title: 'No problems found', detail: 'Web Vitals were good, and there were no JavaScript errors, failed requests or broken links.' });
  } else {
    for (const m of ['lcp', 'cls'] as const) {
      if (rate(m, v.all[m]) === 'good') out.push({ id: `vital-${m}-good`, severity: 'good', title: `${NAMES[m]} is good: ${fmt(m, v.all[m]!)}`, detail: '75% of page loads were within the good range.' });
    }
  }
  return out;
}

/**
 * What a public report may contain, rebuilt field by field from a report (so nothing added to the report later is
 * published by accident), with every path sanitized again.
 */
export function publicReport(o: DemoPublicReport): DemoPublicReport {
  const vit = (x: DemoVitals): DemoVitals => ({ samples: x.samples, lcp: x.lcp, fcp: x.fcp, cls: x.cls, inp: x.inp, ttfb: x.ttfb });
  const base = {
    host: o.host, measuredAt: o.measuredAt, sessions: o.sessions, pageviews: o.pageviews, pagesExplored: o.pagesExplored, clicks: o.clicks,
    vitals: { all: vit(o.vitals.all), desktop: vit(o.vitals.desktop), mobile: vit(o.vitals.mobile) },
    errors: o.errors,
    failedRequests: { total: o.failedRequests.total, serverErrors: o.failedRequests.serverErrors, clientErrors: o.failedRequests.clientErrors, network: o.failedRequests.network },
    brokenLinks: o.brokenLinks.slice(0, 10).map((b) => ({ path: publicPath(b.path), status: b.status })),
    slowestPages: o.slowestPages.slice(0, 3).map((p) => ({ path: publicPath(p.path), lcp: p.lcp, device: p.device })),
    visitors: o.visitors.slice(0, 5).map((v) => ({ label: v.label, device: v.device, pages: v.pages, left: v.left })),
  };
  return { ...base, findings: findings(base) };
}

/** What the run kept for the report (demo_runs.progress, gone when the demo expires). */
export interface RunDetails {
  paths: Record<string, string[]>; // visitor -> pages, sanitized
  broken: Array<{ path: string; status: number }>;
}
export function runDetails(result: unknown): RunDetails {
  const visitors = (result as { visitors?: Array<{ visitor?: unknown; pages?: Array<{ path?: unknown; status?: unknown }> }> })?.visitors;
  const paths: Record<string, string[]> = {};
  const broken = new Map<string, number>();
  for (const v of Array.isArray(visitors) ? visitors.slice(0, 50) : []) {
    if (typeof v?.visitor !== 'string' || !Object.hasOwn(PROFILES, v.visitor)) continue;
    const pages = Array.isArray(v.pages) ? v.pages.slice(0, 20) : [];
    // a slot's visits one after the other, 30 pages at most
    paths[v.visitor] = [...(paths[v.visitor] ?? []), ...pages.map((p) => publicPath(String(p?.path ?? '/')))].slice(0, 30);
    for (const p of pages) {
      const status = Number(p?.status);
      if (status >= 400 && status < 600 && broken.size < 20) broken.set(publicPath(String(p?.path ?? '/')), status);
    }
  }
  return { paths, broken: [...broken].map(([path, status]) => ({ path, status })) };
}

interface RunRow {
  id: string; host: string; status: string; outcome: string | null; created_at: Date; finished_at: Date | null; progress: (DemoProgress & { details?: RunDetails }) | null;
}

/** Stored events become readable after the write buffer, so a report is ready a little after the run ends. */
export const readyAfterMs = () => (Number(process.env.WRITE_BUFFER_SECONDS) || 30) * 1000 + 10_000;

const emptyVitals = (): DemoVitals => ({ samples: 0, lcp: null, fcp: null, cls: null, inp: null, ttfb: null });

/** GET /kiosk/v1/demo/report */
export async function buildReport(projectId: string, now = new Date()): Promise<Omit<DemoReport, 'published'>> {
  const [run] = await query<RunRow>(
    'SELECT id, host, status, outcome, created_at, finished_at, progress FROM demo_runs WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1', [projectId]);
  if (!run) throw new HttpError(404, 'This project is not a demo');
  const ready = !!run.finished_at && now.getTime() - run.finished_at.getTime() >= readyAfterMs();
  const from = new Date(run.created_at.getTime() - 60_000), to = new Date(Math.max(now.getTime(), from.getTime() + 60_000));
  const q = { from: from.toISOString(), to: to.toISOString(), bots: '1', compare: '0' };
  const onDevice = (d: string) => ({ ...q, filters: JSON.stringify([{ field: 'device', op: 'eq', value: d }] satisfies Filter[]) });
  const vit = async (p: Record<string, string>): Promise<DemoVitals> => {
    const r = await A.vitals(projectId, p);
    return { samples: r.samples, ...r.p75 };
  };

  const [stats, pages, all, desktop, mobile, errors, http, perPage, recs] = await Promise.all([
    A.stats(projectId, q), A.pages(projectId, { ...q, limit: '500' }), vit(q), vit(onDevice('desktop')), vit(onDevice('mobile')),
    A.errors(projectId, { ...q, limit: '20' }), A.httpErrors(projectId, { ...q, limit: '50' }),
    rawQuery<{ path: string; device: string; lcp: number | null }>(projectId, { from, to },
      `SELECT path, device, percentile_cont(0.75) WITHIN GROUP (ORDER BY (props->>'lcp')::float8) AS lcp
         FROM events WHERE project_id = $1 AND type = 'vitals' AND ts >= $2 AND ts < $3 AND path IS NOT NULL GROUP BY path, device`,
      [projectId, from, to]),
    listRecordings(projectId, { ...q, limit: '50' }).catch(() => ({ recordings: [] as Array<never> })),
  ]);

  const details = run.progress?.details ?? { paths: {}, broken: [] };
  const visitors = (run.progress?.visitors ?? []);
  const failed = { total: 0, serverErrors: 0, clientErrors: 0, network: 0 };
  for (const g of http) {
    failed.total += g.count;
    if (g.status >= 500) failed.serverErrors += g.count;
    else if (g.status >= 400) failed.clientErrors += g.count;
    else failed.network += g.count;
  }
  const observedBase = {
    host: run.host,
    measuredAt: (run.finished_at ?? now).toISOString(),
    sessions: stats.totals.sessions, pageviews: stats.totals.pageviews, pagesExplored: pages.length, clicks: stats.totals.clicks,
    vitals: { all, desktop, mobile },
    errors: errors.reduce((n, e) => n + e.count, 0),
    failedRequests: failed,
    brokenLinks: details.broken,
    slowestPages: perPage.filter((p) => p.lcp !== null && (p.device === 'desktop' || p.device === 'mobile'))
      .sort((a, b) => b.lcp! - a.lcp!).slice(0, 3).map((p) => ({ path: p.path, lcp: Math.round(p.lcp!), device: p.device as 'desktop' | 'mobile' })),
    visitors: visitors.map((v) => ({ label: v.label, device: v.device, pages: v.pages, left: leaveText(v.reason) })),
  };
  const observed = publicReport({ ...observedBase, findings: [] });

  // recordings worth watching: one with errors, the phone, and the longest visit
  type Rec = { sessionId: string; durationMs: number; errors: number; pages: number; device?: string | null };
  const list = (recs.recordings as Rec[]).filter((r) => r.durationMs > 3000);
  const picks = new Map<string, { why: string; r: Rec }>();
  const pick = (r: Rec | undefined, why: string) => { if (r && !picks.has(r.sessionId)) picks.set(r.sessionId, { why, r }); };
  pick([...list].sort((a, b) => b.errors - a.errors).find((r) => r.errors > 0), 'Hit errors');
  pick(list.find((r) => r.device === 'mobile'), 'On a phone');
  pick([...list].sort((a, b) => b.durationMs - a.durationMs)[0], 'The longest visit');
  pick([...list].sort((a, b) => b.pages - a.pages)[0], 'The most pages');

  return {
    ready,
    host: run.host,
    observed,
    errors: errors.slice(0, 10).map((e) => ({ message: e.message.slice(0, 300), count: e.count, sessions: e.sessions })),
    failedRequests: http.slice(0, 10).map((h) => ({ method: h.method, route: h.route, status: h.status, count: h.count })),
    recordings: [...picks.values()].map(({ why, r }) => ({ sessionId: r.sessionId, why, device: r.device ?? 'desktop', pages: r.pages, durationMs: r.durationMs })),
    simulated: visitors.map((v) => ({
      id: v.id, label: v.label, device: v.device, pages: details.paths[v.id] ?? [], interactions: v.interactions, left: leaveText(v.reason),
    })),
  };
}

export const profileIds = Object.keys(PROFILES) as ProfileId[];
