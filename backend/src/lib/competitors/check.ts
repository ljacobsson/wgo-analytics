import { gunzipSync, gzipSync } from 'node:zlib';
import type { Model } from '@strands-agents/sdk';
import type { CompetitorChange, CompetitorItem, CompetitorPage, CompetitorPriceChange } from '../../contract';
import { siteFiles, robotsTxt } from '../aiSearch/opportunityChecks';
import { redactSecrets } from '../aiSearch/redact';
import { contextFor } from '../companyContext';
import { execute, query } from '../db';
import { estimateCost, makeModel, type Usage } from '../fixAgent/agent';
import { effectiveConfig, type EffectiveConfig } from '../fixConfig';
import { fetchText as liveFetch, openSiteBrowser, sameSite, type FetchText, type SiteBrowser } from '../siteReview/browser';
import { loadSnapshot, siteOrigin } from '../siteReviews';
import { location } from '../store/files';
import {
  checkRows, competitorRows, dataPrefix, fitsCap, getReport, noticeOf, settingsRow, type CheckRow, type CompetitorRow, type ReportRow, type StoredChanges, type StoredState,
} from '.';
import { diffText, htmlText, newPaths, pathOn, planPages, priceChange, prices, roleOf, textHash, type PageText, type Planned } from './pages';
import { CHECK_ESTIMATE, DIGEST_ESTIMATE, readCompetitor, writeDigest, type Brand, type CheckInput, type DigestInput, type ReadPage, type ShotRef } from './prompt';
import { parseRobots } from '../siteReview/crawl';
import { planShots, pruneShots, takeShots } from './shots';

/**
 * One competitor's check, in SiteReviewFunction (mode 'competitor_check'), and the report's end once its last check
 * is done. A check:
 * 1. reads robots.txt and the sitemap, the home page, then the planned pages (pages.ts planPages), each as HTML, and
 *    with JavaScript when its HTML has too little text; paths robots.txt disallows for every crawler aren't read;
 * 2. compares each page's text with the competitor's last check (its texts are kept in storage): a page whose text
 *    didn't change, noise aside, isn't sent to the model, and when none changed the model isn't asked at all;
 * 3. asks the model what changed (or, the first time, what the pages say), reserving the estimate under the project's
 *    cap; WGO keeps a change only when its quote is on the page, and an item is removed only from a page it read;
 * 4. screenshots the pages that show what it found (shots.ts), for the digest;
 * 5. keeps the ledger (state) and the changes, and the pages' texts for the next check (the latest 2 per competitor).
 * WGO's own findings (prices that changed, pages new in the sitemap, pages gone) are kept even when the model isn't asked.
 */

const READ_MS = 8 * 60_000;
const CALL_MS = 4 * 60_000;
/** The most a check spends on its screenshots (after reading and the model, within CHECK_MS). */
const SHOTS_MS = 90_000;
/** A page whose HTML has fewer words than this is read with JavaScript too. */
const THIN_WORDS = 120;
const KEEP_DATA = 2;
const MAX_NEW_PAGES = 30;

export interface Deps {
  model: (cfg: EffectiveConfig) => Model | Promise<Model>;
  fetch: FetchText;
  browser: (origin: string) => Promise<SiteBrowser>;
}
const DEFAULT_DEPS: Deps = { model: makeModel, fetch: liveFetch, browser: openSiteBrowser };

/** What's kept in storage per check: what the next check compares with. */
export interface CheckData {
  origin: string;
  sitemap: string[];
  pages: Array<{ path: string; url: string; status: number; hash: string | null; prices: string[]; title: string | null; text: string }>;
}
const dataKey = (pid: string, competitorId: string, checkId: string) => `${dataPrefix(pid)}${competitorId}/${checkId}.json.gz`;

async function loadData(key: string | null): Promise<CheckData | null> {
  if (!key) return null;
  try {
    const bytes = await location().get(key);
    return bytes ? (JSON.parse(gunzipSync(bytes).toString('utf8')) as CheckData) : null;
  } catch {
    return null;
  }
}

async function finish(pid: string, id: string, f: {
  status: 'done' | 'failed'; pages?: CompetitorPage[]; state?: StoredState | null; changes?: StoredChanges | null; dataKey?: string | null;
  skipped?: CheckRow['skipped']; costUsd?: number | null; error?: string | null;
}): Promise<void> {
  await execute(
    `UPDATE competitor_checks SET status = $3, pages = $4::jsonb, state = $5::jsonb, changes = $6::jsonb, data_key = $7, skipped = $8, cost_usd = $9, error = $10, finished_at = now()
      WHERE project_id = $1 AND id = $2 AND status IN ('queued', 'running')`,
    [pid, id, f.status, f.pages ? JSON.stringify(f.pages) : null, f.state ? JSON.stringify(f.state) : null, f.changes ? JSON.stringify(f.changes) : null,
      f.dataKey ?? null, f.skipped ?? null, f.costUsd ?? null, f.error ? redactSecrets(f.error).slice(0, 300) : null]);
}

/** One check. Never throws: whatever goes wrong ends it as failed; then the report ends if it was the last one. */
export async function runCheck(pid: string, id: string, deps: Deps = DEFAULT_DEPS): Promise<void> {
  const claimed = await execute(`UPDATE competitor_checks SET status = 'running', started_at = now() WHERE project_id = $1 AND id = $2 AND status = 'queued'`, [pid, id]);
  if (!claimed) return;
  const [row] = await checkRows(pid, 'id = $2', [id]);
  try {
    await check(pid, row, deps);
  } catch (err) {
    console.error('competitor check failed', redactSecrets(String(err)));
    await finish(pid, id, { status: 'failed', error: 'The check failed' });
  }
  await finishReport(pid, row.report_id, deps).catch((err) => console.error('finishing a competitor report failed', redactSecrets(String(err))));
}

interface ReadResult extends Planned {
  url: string; status: number; text: PageText | null; rendered: boolean; error: string | null;
}

async function check(pid: string, r: CheckRow, deps: Deps): Promise<void> {
  const started = Date.now();
  const [[c], settings] = await Promise.all([query<CompetitorRow>('SELECT * FROM competitors WHERE project_id = $1 AND id = $2', [pid, r.competitor_id]), settingsRow(pid)]);
  if (!c) return finish(pid, r.id, { status: 'failed', error: 'The competitor was removed' });
  // the competitor's last done check: its ledger and its pages' texts
  const [prev] = await query<CheckRow>(
    `SELECT * FROM competitor_checks WHERE project_id = $1 AND competitor_id = $2 AND status = 'done' AND state IS NOT NULL AND created_at < $3 ORDER BY created_at DESC LIMIT 1`,
    [pid, c.id, r.created_at]);
  const before = await loadData(prev?.data_key ?? null);
  const baseline = !prev;

  // the site: where its home page ends up (another host than the one saved, e.g. a country domain, is followed)
  const home = await deps.fetch(`${c.origin}/`, { maxBytes: 3_000_000 });
  let origin = c.origin;
  try {
    const end = new URL(home.finalUrl);
    if (home.status >= 200 && home.status < 300 && !sameSite(end.hostname, new URL(c.origin).hostname)) origin = end.origin;
  } catch { /* the saved one */ }
  const [{ sitemapPaths }, robots] = await Promise.all([
    siteFiles(origin, deps.fetch).catch(() => ({ sitemapPaths: [] as string[] })),
    robotsTxt(origin, deps.fetch).catch(() => null),
  ]);
  const homeText = home.status >= 200 && home.status < 300 && /html/i.test(home.contentType ?? '') && home.text ? htmlText(home.text, home.finalUrl) : null;
  const links = (homeText?.links ?? []).map((u) => pathOn(u, origin)).filter((p): p is string => !!p);
  const kept = (before?.pages ?? []).filter((p) => p.status >= 200 && p.status < 300).map((p) => p.path);
  const plan = planPages({
    pinned: c.paths ?? [], kept, sitemap: sitemapPaths, previousSitemap: before?.sitemap?.length ? before.sitemap : null, links, robots,
    maxPages: settings?.max_pages ?? 12,
  });

  // read the pages: HTML first, with JavaScript when it has too little text (one browser, opened when first needed)
  let browser: SiteBrowser | null = null, browserFailed = false;
  const read: ReadResult[] = [];
  try {
    for (const p of plan) {
      const url = new URL(p.path, origin).href;
      if (Date.now() - started > READ_MS) { read.push({ ...p, url, status: 0, text: null, rendered: false, error: 'Out of time' }); continue; }
      const raw = p.path === '/' ? home : await deps.fetch(url, { maxBytes: 3_000_000 });
      const html = raw.status >= 200 && raw.status < 300 && /html/i.test(raw.contentType ?? '') && raw.text ? raw.text : null;
      let text = p.path === '/' ? homeText : html ? htmlText(html, raw.finalUrl) : null;
      let rendered = false, status = raw.status, error: string | null = null;
      const words = text ? text.text.split(/\s+/).length : 0;
      if ((!text || words < THIN_WORDS) && raw.status < 400 && !browserFailed) {
        try {
          browser ??= await deps.browser(origin);
          const page = await browser.render(url, { extract: true });
          if (page.data && page.data.words > words) {
            text = { title: page.data.title, description: page.data.description, headings: page.data.headings.map((h) => h.text), text: page.data.text, links: page.data.links.map((l) => l.href) };
            rendered = true;
          }
          status = page.status || status;
          if (!text) error = page.error ?? (status ? `HTTP ${status}` : 'Didn’t load');
        } catch (err) {
          browserFailed = true;
          console.warn(JSON.stringify({ msg: 'the browser for a competitor check failed', error: String(err) }));
        }
      }
      if (!text && !error) error = status ? `HTTP ${status}` : 'Didn’t load';
      read.push({ ...p, url, status, text, rendered, error });
    }
  } finally {
    await browser?.close().catch(() => undefined);
  }

  // compare with the last check
  const prevByPath = new Map((before?.pages ?? []).map((p) => [p.path, p]));
  const pageText = (x: ReadResult) => (x.text ? [x.text.title, x.text.description, ...x.text.headings.slice(0, 3), x.text.text].filter(Boolean).join('\n') : '');
  const now = new Date();
  const pages: CompetitorPage[] = [];
  const data: CheckData = { origin, sitemap: sitemapPaths.slice(0, 5000), pages: [] };
  const priceChanges: CompetitorPriceChange[] = [];
  const modelPages: ReadPage[] = [];
  const firstRead = new Set<string>(); // pages a later check reads for the first time though they aren't new on the site
  const fresh = new Set(newPaths(sitemapPaths, before?.sitemap?.length ? before.sitemap : null, parseRobots(robots).disallow));
  for (const x of read) {
    const t = pageText(x);
    const ok = !!x.text;
    const hash = ok ? textHash(t) : null;
    const was = prevByPath.get(x.path);
    const changed = !ok || !was || !was.hash ? null : hash !== was.hash;
    const ps = ok ? prices(t) : [];
    data.pages.push({ path: x.path, url: x.url, status: x.status, hash, prices: ps, title: x.text?.title ?? null, text: t.slice(0, 20_000) });
    pages.push({ url: x.url, path: x.path, role: x.role, chosenBy: x.chosenBy, status: x.status, title: x.text?.title ?? was?.title ?? null, changed, rendered: x.rendered, error: x.error });
    if (!ok) continue;
    const ref = `p${modelPages.length + 1}`;
    if (baseline) { modelPages.push({ ref, url: x.url, role: x.role, title: x.text!.title, text: t, diff: null }); continue; }
    if (was?.hash && changed) {
      const pc = priceChange(was.prices ?? [], ps);
      if (pc) priceChanges.push({ url: x.url, ...pc });
      const diff = diffText(was.text, t);
      if (diff.added.length || diff.removed.length) modelPages.push({ ref, url: x.url, role: x.role, title: x.text!.title, text: t, diff });
    } else if (!was || !was.hash) {
      // read for the first time: new on the site (in the sitemap since the last check), or only new to WGO
      modelPages.push({ ref, url: x.url, role: x.role, title: x.text!.title, text: t, diff: null });
      if (!fresh.has(x.path)) firstRead.add(x.url);
    }
  }
  if (!read.some((x) => x.text)) {
    return finish(pid, r.id, { status: 'failed', pages, error: home.status ? `Couldn’t read their site (HTTP ${home.status})` : 'Couldn’t reach their site' });
  }
  const gonePages = (before?.pages ?? []).filter((p) => p.status >= 200 && p.status < 300)
    .filter((p) => read.some((x) => x.path === p.path && (x.status === 404 || x.status === 410))).map((p) => p.url);
  const readTitles = new Map(read.map((x) => [x.path, x.text?.title ?? null]));
  const newPages = [...fresh].slice(0, MAX_NEW_PAGES).map((p) => ({ url: new URL(p, origin).href, title: readTitles.get(p) ?? null }));

  // the ledger so far
  const prevItems = new Map((prev?.state?.items ?? []).map((i) => [i.key, i]));
  const readOk = new Set(read.filter((x) => x.text).map((x) => x.url));
  const seenAgain = (i: CompetitorItem): CompetitorItem => (readOk.has(i.url) ? { ...i, lastSeen: now.toISOString() } : i);

  // the model: on a first check every page, later only what changed
  let skipped: CheckRow['skipped'] = null, error: string | null = null, costUsd: number | null = null;
  let state: StoredState = { items: [...prevItems.values()].map(seenAgain), summary: prev?.state?.summary ?? null };
  let changes: CompetitorChange[] = [];
  const nothingChanged = !baseline && !modelPages.length && !gonePages.length;
  if (nothingChanged) {
    skipped = 'unchanged';
  } else {
    const cfg = await effectiveConfig(pid);
    const per = estimateCost(cfg.modelId, CHECK_ESTIMATE) ?? 0;
    if (!(await fitsCap(pid, per))) {
      skipped = 'cap';
      error = 'This month’s cap for competitor watch was reached: these are WGO’s own findings, without the model’s';
    } else {
      const brand = await brandOf(pid, [c.name, c.focus ?? '']);
      const input: CheckInput = {
        brand, competitor: { name: c.name, origin, focus: c.focus }, baseline,
        ledger: [...prevItems.values()].map((i) => ({ key: i.key, kind: i.kind, text: i.text, url: i.url })),
        summary: prev?.state?.summary ?? null, pages: modelPages, newPages: newPages.map((p) => p.url), gonePages,
      };
      let usage: Usage = { inputTokens: 0, outputTokens: 0 };
      try {
        const out = await readCompetitor(await deps.model(cfg), input, AbortSignal.timeout(CALL_MS));
        usage = out.usage;
        if (!out.result) {
          skipped = 'model';
          error = 'The model didn’t say what changed';
        } else if (baseline) {
          state = {
            summary: out.result.summary,
            items: out.result.items.map((i) => ({ key: i.key, kind: i.kind, text: i.text, quote: i.quote, url: i.url, firstSeen: now.toISOString(), lastSeen: now.toISOString(), you: i.you })),
          };
        } else {
          const items = new Map(state.items.map((i) => [i.key, i]));
          for (const ch of out.result.changes) {
            const was = items.get(ch.key);
            if (ch.type === 'removed') items.delete(ch.key);
            else items.set(ch.key, { key: ch.key, kind: ch.kind, text: ch.text, quote: ch.quote, url: ch.url, firstSeen: was?.firstSeen ?? now.toISOString(), lastSeen: now.toISOString(), you: ch.you });
            // a page read for the first time adds to the ledger without being reported: it may have been there all along
            if (ch.type === 'added' && firstRead.has(ch.url)) continue;
            changes.push({
              type: ch.type, key: ch.key, kind: ch.kind, before: ch.type === 'added' ? null : was?.text ?? ch.text, after: ch.type === 'removed' ? null : ch.text,
              quote: ch.quote, url: ch.url, importance: ch.importance, why: ch.why, you: ch.you,
            });
          }
          state = { items: [...items.values()], summary: out.result.summary ?? state.summary };
        }
      } catch (err) {
        // a model error can echo a key (the Claude API's): logged redacted, like what's stored
        skipped = 'model';
        error = `The model couldn’t be used: ${err instanceof Error ? err.message : String(err)}`;
        console.error('competitor check model call failed', redactSecrets(error));
      }
      const spent = estimateCost(cfg.modelId, usage);
      costUsd = spent == null ? null : Math.round(spent * 1e6) / 1e6;
    }
  }
  if (baseline && skipped) {
    // without the model a first check has no ledger yet: the next one is a first one too
    const key = dataKey(pid, c.id, r.id);
    await location().put(key, gzipSync(Buffer.from(JSON.stringify(data))));
    return finish(pid, r.id, { status: skipped === 'model' ? 'failed' : 'done', pages, dataKey: key, skipped, costUsd, error, changes: { changes: [], newPages: [], gonePages: [], prices: [] } });
  }
  // screenshots of the pages that show what the check found, for the digest (none when it found nothing)
  if (!browserFailed && ((baseline && state.items.length) || changes.length || priceChanges.length)) {
    const plan = planShots(pages, { baseline, changes, prices: priceChanges });
    const shot = await takeShots(pid, c.id, r.id, plan, () => deps.browser(origin), Math.min(Date.now() + SHOTS_MS, started + READ_MS + CALL_MS + SHOTS_MS));
    for (const p of pages) if (shot.has(p.path)) p.shot = shot.get(p.path);
  }
  const key = dataKey(pid, c.id, r.id);
  await location().put(key, gzipSync(Buffer.from(JSON.stringify(data))));
  await finish(pid, r.id, {
    status: 'done', pages, state, dataKey: key, skipped, costUsd, error,
    changes: { changes, newPages: baseline ? [] : newPages, gonePages, prices: priceChanges },
  });
  await pruneData(pid, c.id);
  await pruneShots(pid, c.id).catch((err) => console.warn(JSON.stringify({ msg: 'pruning competitor screenshots failed', error: String(err) })));
}

/** Keep the pages' texts of the competitor's latest KEEP_DATA checks only. */
async function pruneData(pid: string, competitorId: string): Promise<void> {
  const old = await query<{ id: string; data_key: string }>(
    `SELECT id, data_key FROM competitor_checks WHERE project_id = $1 AND competitor_id = $2 AND data_key IS NOT NULL AND status IN ('done', 'failed')
      ORDER BY created_at DESC OFFSET ${KEEP_DATA}`, [pid, competitorId]);
  if (!old.length) return;
  await location().remove(old.map((o) => o.data_key)).catch(() => undefined);
  for (const o of old) await execute('UPDATE competitor_checks SET data_key = NULL WHERE project_id = $1 AND id = $2', [pid, o.id]);
}

// ---------------------------------------------------------------- the brand

/**
 * What the model knows about the brand, to say what a change means for it: AI search's brand and description (else
 * the project's name), its own pages from its latest site crawl (else its home page), and the company context.
 */
export async function brandOf(pid: string, focus: string[], fetch: FetchText = liveFetch): Promise<Brand> {
  const [[ai], [project], origin] = await Promise.all([
    query<{ brand: string | null; description: string | null; segments: string | null }>('SELECT brand, description, segments FROM ai_search_settings WHERE project_id = $1', [pid]).catch(() => []),
    query<{ name: string }>('SELECT name FROM projects WHERE id = $1', [pid]),
    siteOrigin(pid),
  ]);
  const pages: Brand['pages'] = [];
  if (origin) {
    const [crawl] = await query<{ data_key: string | null }>(
      `SELECT data_key FROM site_crawls WHERE project_id = $1 AND origin = $2 AND status = 'done' AND data_key IS NOT NULL AND created_at > $3 ORDER BY created_at DESC LIMIT 1`,
      [pid, origin, new Date(Date.now() - 60 * 86_400_000)]);
    const snap = crawl?.data_key ? await loadSnapshot(crawl.data_key).catch(() => null) : null;
    for (const p of (snap?.pages ?? []).filter((x) => x.status === 200 && x.data && !x.signIn).sort((a, b) => b.views - a.views).slice(0, 25)) {
      pages.push({ path: p.path, title: p.data!.title, description: p.data!.description, heading: p.data!.headings.find((h) => h.level === 1)?.text ?? null });
    }
    if (!pages.length) {
      const home = await fetch(`${origin}/`, { maxBytes: 2_000_000 }).catch(() => null);
      if (home?.text && /html/i.test(home.contentType ?? '')) {
        const t = htmlText(home.text, home.finalUrl);
        pages.push({ path: '/', title: t.title, description: t.description, heading: t.headings[0] ?? null });
      }
    }
  }
  const ctx = await contextFor(pid, 'review', { text: focus.filter(Boolean) });
  return {
    name: ai?.brand || project?.name || 'the brand', description: (ai?.description ?? '').slice(0, 4000), customers: (ai?.segments ?? '').slice(0, 2000),
    origin, pages, context: ctx.block,
  };
}

// ---------------------------------------------------------------- the report's end

/**
 * When the report's last check ended: the digest (when anything changed, or on a first look), then done, and the
 * project's competitor_watch triggers are told; then a comparison on the topics when a ledger changed (compare.ts
 * afterReport). Only one caller gets past the claim.
 */
export async function finishReport(pid: string, reportId: string, deps: Pick<Deps, 'model'> = DEFAULT_DEPS): Promise<void> {
  const checks = await checkRows(pid, 'report_id = $2', [reportId]);
  if (checks.some((c) => c.status === 'queued' || c.status === 'running')) return;
  const claimed = await execute(`UPDATE competitor_reports SET status = 'summarizing' WHERE project_id = $1 AND id = $2 AND status = 'running'`, [pid, reportId]);
  if (!claimed) return;
  const comps = new Map((await competitorRows(pid, true)).map((c) => [c.id, c]));
  const done = checks.filter((c) => c.status === 'done');
  const changed = done.filter((c) => c.baseline ? !!c.state?.items.length : (c.changes?.changes.length ?? 0) + (c.changes?.newPages.length ?? 0) + (c.changes?.prices.length ?? 0) > 0);
  let digest = null, costUsd: number | null = null, error: string | null = null;
  if (!done.length) error = 'No competitor could be checked';
  else if (changed.length) {
    const cfg = await effectiveConfig(pid);
    const per = estimateCost(cfg.modelId, DIGEST_ESTIMATE) ?? 0;
    if (!(await fitsCap(pid, per))) error = 'This month’s cap was reached: no digest';
    else {
      const ids = new Map<string, string>();
      const shotRefs = new Map<string, ShotRef>();
      const shotsOf = (c: CheckRow, name: string) => (c.pages ?? []).filter((p) => p.shot).map((p) => {
        const ref = `s${shotRefs.size + 1}`;
        shotRefs.set(ref, { checkId: c.id, competitorId: c.competitor_id, url: p.url, path: p.path, caption: (p.title || p.path).slice(0, 120), name });
        return { ref, url: p.url, title: p.title, focus: p.shot!.focus };
      });
      const input: DigestInput = {
        brand: await brandOf(pid, changed.map((c) => comps.get(c.competitor_id)?.name ?? '')),
        baseline: changed.every((c) => c.baseline),
        competitors: changed.map((c, i) => {
          ids.set(`c${i + 1}`, c.competitor_id);
          return {
            ref: `c${i + 1}`, name: comps.get(c.competitor_id)?.name ?? 'A competitor', baseline: c.baseline, summary: c.state?.summary ?? null,
            items: c.baseline ? (c.state?.items ?? []).map((x) => ({ kind: x.kind, text: x.text, you: x.you ?? 'unknown' })) : [],
            changes: (c.changes?.changes ?? []).map((x) => ({ type: x.type, kind: x.kind, before: x.before, after: x.after, importance: x.importance, why: x.why, you: x.you })),
            newPages: (c.changes?.newPages ?? []).map((p) => p.url), prices: c.changes?.prices ?? [],
            shots: shotsOf(c, comps.get(c.competitor_id)?.name ?? ''),
          };
        }),
      };
      let usage: Usage = { inputTokens: 0, outputTokens: 0 };
      try {
        const out = await writeDigest(await deps.model(cfg), input, ids, AbortSignal.timeout(CALL_MS), shotRefs);
        usage = out.usage;
        digest = out.result;
        if (!digest) error = 'The model didn’t write a digest';
      } catch (err) {
        error = `The model couldn’t be used: ${err instanceof Error ? err.message : String(err)}`;
        console.error('competitor digest failed', redactSecrets(error));
      }
      const spent = estimateCost(cfg.modelId, usage);
      costUsd = spent == null ? null : Math.round(spent * 1e6) / 1e6;
    }
  }
  await execute(
    `UPDATE competitor_reports SET status = $3, digest = $4::jsonb, cost_usd = $5, error = $6, finished_at = now() WHERE project_id = $1 AND id = $2 AND status = 'summarizing'`,
    [pid, reportId, done.length ? 'done' : 'failed', digest ? JSON.stringify(digest) : null, costUsd, error ? redactSecrets(error).slice(0, 300) : null]);
  const report = await getReport(pid, reportId);
  const { notifyCompetitorReport } = await import('../triggers');
  await notifyCompetitorReport(pid, noticeOf(report)).catch((err) => console.warn(JSON.stringify({ msg: 'notifying about a competitor report failed', error: String(err) })));
  // the topics' comparison reads the ledgers this report kept
  if (done.length) await (await import('./compare')).afterReport(pid);
}

export type { ReportRow };
