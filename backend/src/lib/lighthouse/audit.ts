import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  LighthouseAudit, LighthouseAuditItem, LighthouseCategory, LighthouseFormFactor, LighthouseMetrics, LighthouseScores,
} from '../../contract';
import { guardPage, launchBrowser, publicAddress, type Browser, type Page } from '../screenshot';

/**
 * One Lighthouse audit in LighthouseFunction's headless Chromium. Lighthouse comes from the Lighthouse layer
 * (layers/lighthouse, /opt/lighthouse/node_modules: off NODE_PATH, so its own puppeteer-core never shadows the
 * Chromium layer's), or locally from LIGHTHOUSE_PATH (a directory with node_modules/lighthouse; Chrome at CHROME_PATH).
 *
 * Lighthouse drives a page we open and guard (lib/screenshot.ts guardPage): every request it makes is checked like
 * the crawler's, so a page can't point the audit at the Lambda's own localhost services. Throttling is simulated
 * (Lighthouse's default), so scores don't depend much on how busy the Lambda's CPU is.
 */

export interface AuditOutcome {
  finalUrl: string | null;
  scores: LighthouseScores;
  metrics: LighthouseMetrics;
  audits: LighthouseAudit[];
  error: string | null;
}

export type Auditor = (url: string, formFactor: LighthouseFormFactor) => Promise<AuditOutcome>;

const AUDIT_TIMEOUT_MS = 120_000;
const MAX_AUDITS = 40;
const MAX_ITEMS = 5;
/** Below this, Lighthouse shows an audit as failed or as a warning (orange). */
const PASS = 0.9;

export const NO_SCORES: LighthouseScores = { performance: null, accessibility: null, bestPractices: null, seo: null };
export const NO_METRICS: LighthouseMetrics = { lcp: null, fcp: null, cls: null, tbt: null, si: null, ttfb: null };

// ---------------------------------------------------------------- the report

/** The parts of Lighthouse's result (LHR) read here. */
interface LhrItem { [k: string]: unknown }
interface LhrDetails { type?: string; items?: LhrItem[]; overallSavingsMs?: number; overallSavingsBytes?: number }
interface LhrAudit {
  id: string; title: string; description?: string; score: number | null; scoreDisplayMode: string; numericValue?: number;
  displayValue?: string; metricSavings?: Record<string, number | undefined>; details?: LhrDetails;
}
interface LhrCategory { id: string; score: number | null; auditRefs: Array<{ id: string; weight: number; group?: string }> }
export interface Lhr {
  finalDisplayedUrl?: string;
  runtimeError?: { code: string; message: string };
  categories: Record<string, LhrCategory>;
  audits: Record<string, LhrAudit>;
}

const CATEGORY_KEY: Record<LighthouseCategory, keyof LighthouseScores> = {
  performance: 'performance', accessibility: 'accessibility', 'best-practices': 'bestPractices', seo: 'seo',
};
const METRIC_AUDIT: Record<keyof LighthouseMetrics, string> = {
  lcp: 'largest-contentful-paint', fcp: 'first-contentful-paint', cls: 'cumulative-layout-shift', tbt: 'total-blocking-time',
  si: 'speed-index', ttfb: 'server-response-time',
};
/** Performance audits that save less than this (or only report) are left out. */
const MIN_SAVINGS_MS = 50, MIN_SAVINGS_BYTES = 10 * 1024;

const clip = (s: unknown, n: number): string | null => {
  if (typeof s !== 'string' || !s.trim()) return null;
  const t = s.trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
const round = (n: number | null | undefined, digits = 0) => (typeof n === 'number' && Number.isFinite(n) ? Number(n.toFixed(digits)) : null);
const kib = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MiB` : `${Math.round(b / 1024)} KiB`);

/** Fields that name a row in the tables of the audits that have no element or URL. */
const LABEL_KEYS = ['label', 'text', 'description', 'issueType', 'group', 'name'];

/** A table row of an audit's details as something readable: the element or resource, and what it costs. */
function itemOf(it: LhrItem): LighthouseAuditItem | null {
  const node = (it.node && typeof it.node === 'object' ? it.node : null) as { selector?: string; nodeLabel?: string; snippet?: string } | null;
  const source = (it.source && typeof it.source === 'object' ? it.source : null) as { url?: string } | null;
  const url = typeof it.url === 'string' ? it.url : typeof it.href === 'string' ? it.href : source?.url ?? null;
  const entity = (it.entity && typeof it.entity === 'object' ? it.entity : null) as { text?: string } | null;
  const text = LABEL_KEYS.map((k) => it[k]).find((v): v is string => typeof v === 'string' && !!v.trim()) ?? entity?.text ?? null;
  const label = clip(node?.nodeLabel ?? node?.selector ?? text, 200);
  let value: string | null = null;
  if (typeof it.wastedBytes === 'number' && it.wastedBytes > 0) value = `${kib(it.wastedBytes)} to save`;
  else if (typeof it.wastedMs === 'number' && it.wastedMs > 0) value = `${Math.round(it.wastedMs)} ms to save`;
  else if (typeof it.totalBytes === 'number' && it.totalBytes > 0) value = kib(it.totalBytes);
  else if (typeof it.duration === 'number') value = `${Math.round(it.duration)} ms`;
  else if (typeof it.total === 'number') value = `${Math.round(it.total)} ms`;
  const out = { label, url: url ? clip(url, 500) : null, snippet: clip(node?.snippet, 300), value };
  return out.label || out.url || out.snippet ? out : null;
}

/** The rows of a details block; a list (Lighthouse's insights) holds tables of its own: their rows. */
function detailItems(d: LhrDetails | undefined): LhrItem[] {
  if (!d?.items) return [];
  if (d.type === 'list') return d.items.flatMap((x) => (Array.isArray(x.items) ? (x.items as LhrItem[]) : []));
  return d.items;
}

/** Scores, lab metrics and the failing audits of a Lighthouse result, small enough to store (a full LHR is ~1 MB). */
export function summarize(lhr: Lhr): AuditOutcome {
  if (lhr.runtimeError) {
    return { finalUrl: lhr.finalDisplayedUrl ?? null, scores: NO_SCORES, metrics: NO_METRICS, audits: [], error: clip(`${lhr.runtimeError.message}`, 500) };
  }
  const scores = { ...NO_SCORES };
  const refs = new Map<string, { category: LighthouseCategory; weight: number; group?: string }>();
  for (const [cat, key] of Object.entries(CATEGORY_KEY) as Array<[LighthouseCategory, keyof LighthouseScores]>) {
    const c = lhr.categories[cat];
    if (!c) continue;
    scores[key] = c.score === null ? null : Math.round(c.score * 100);
    for (const r of c.auditRefs) if (!refs.has(r.id)) refs.set(r.id, { category: cat, weight: r.weight, group: r.group });
  }
  const metrics = { ...NO_METRICS };
  for (const [k, id] of Object.entries(METRIC_AUDIT) as Array<[keyof LighthouseMetrics, string]>) {
    metrics[k] = round(lhr.audits[id]?.numericValue, k === 'cls' ? 3 : 0);
  }

  const audits: LighthouseAudit[] = [];
  for (const a of Object.values(lhr.audits)) {
    const ref = refs.get(a.id);
    if (!ref || ref.group === 'metrics' || ref.group === 'hidden') continue;
    if (a.score === null || a.score >= PASS || !['binary', 'numeric', 'metricSavings'].includes(a.scoreDisplayMode)) continue;
    const saved = Object.entries(a.metricSavings ?? {}).filter(([m, v]) => m !== 'CLS' && typeof v === 'number').map(([, v]) => v as number);
    const savingsMs = round(Math.max(a.details?.overallSavingsMs ?? 0, ...saved)) || null;
    const savingsBytes = round(a.details?.overallSavingsBytes) || null;
    if (ref.category === 'performance' && a.scoreDisplayMode !== 'binary' && (savingsMs ?? 0) < MIN_SAVINGS_MS && (savingsBytes ?? 0) < MIN_SAVINGS_BYTES) continue;
    audits.push({
      id: a.id, category: ref.category, title: clip(a.title, 200) ?? a.id, description: clip(a.description, 800) ?? '',
      score: round(a.score, 2), displayValue: clip(a.displayValue, 120), weight: round(ref.weight, 2) ?? 0, savingsMs, savingsBytes,
      items: detailItems(a.details).map(itemOf).filter((x): x is LighthouseAuditItem => !!x).slice(0, MAX_ITEMS),
    });
  }
  const order = Object.keys(CATEGORY_KEY);
  audits.sort((x, y) => order.indexOf(x.category) - order.indexOf(y.category) || y.weight - x.weight
    || (y.savingsMs ?? 0) - (x.savingsMs ?? 0) || (y.savingsBytes ?? 0) - (x.savingsBytes ?? 0) || (x.score ?? 0) - (y.score ?? 0));
  return { finalUrl: lhr.finalDisplayedUrl ?? null, scores, metrics, audits: audits.slice(0, MAX_AUDITS), error: null };
}

// ---------------------------------------------------------------- running it

type RunLighthouse = (url: string, flags: Record<string, unknown>, config: unknown, page: Page) => Promise<{ lhr: Lhr } | undefined>;

/** A module of the Lighthouse layer (or LIGHTHOUSE_PATH), imported by file URL as screenshot.ts fromLayer does. */
async function fromLighthouse<T>(name: string): Promise<T> {
  const dir = process.env.LIGHTHOUSE_PATH ?? '/opt/lighthouse';
  const url = pathToFileURL(createRequire(join(dir, 'index.js')).resolve(name)).href;
  const mod = (await import(url)) as { default?: T } & T;
  return (mod.default ?? mod) as T;
}

const CATEGORIES = Object.keys(CATEGORY_KEY);
// the screenshots are a large part of a report and aren't shown
const SKIP = ['screenshot-thumbnails', 'final-screenshot', 'full-page-screenshot'];

function timeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`The audit took longer than ${ms / 1000} s`)), ms); })])
    .finally(() => clearTimeout(t));
}

/**
 * Starts Chromium and returns an auditor; the browser is reused across audits (a new page each) and started again
 * after an audit that timed out or crashed it.
 */
export async function openAuditor(): Promise<{ audit: Auditor; close: () => Promise<void> }> {
  const lighthouse = await fromLighthouse<RunLighthouse>('lighthouse');
  const desktop = await fromLighthouse<{ settings?: Record<string, unknown> }>('lighthouse/core/config/desktop-config.js');
  let browser: Browser | null = null;
  const dns = new Map<string, Promise<boolean>>();

  const audit: Auditor = async (url, formFactor) => {
    const host = new URL(url).hostname;
    if (!(await publicAddress(host, dns))) {
      return { finalUrl: null, scores: NO_SCORES, metrics: NO_METRICS, audits: [], error: `${host} isn't a public address` };
    }
    browser ??= (await launchBrowser({ width: 1350, height: 940, deviceScaleFactor: 1, isMobile: false, hasTouch: false, isLandscape: true })).browser;
    const page = await browser.newPage();
    try {
      await guardPage(page, dns);
      const config = formFactor === 'desktop'
        ? { ...desktop, settings: { ...desktop.settings, onlyCategories: CATEGORIES, skipAudits: SKIP } }
        : { extends: 'lighthouse:default', settings: { onlyCategories: CATEGORIES, skipAudits: SKIP } };
      const res = await timeout(lighthouse(url, { logLevel: 'error', output: 'json', maxWaitForLoad: 45_000 }, config, page), AUDIT_TIMEOUT_MS);
      if (!res) throw new Error('Lighthouse returned no result');
      return summarize(res.lhr);
    } catch (err) {
      // the browser may be stuck mid-audit: start a fresh one for the next page
      const b = browser;
      browser = null;
      await b?.close().catch(() => undefined);
      return { finalUrl: null, scores: NO_SCORES, metrics: NO_METRICS, audits: [], error: clip((err as Error).message, 500) ?? 'The audit failed' };
    } finally {
      await page.close().catch(() => undefined);
    }
  };
  return { audit, close: async () => { await browser?.close().catch(() => undefined); } };
}
