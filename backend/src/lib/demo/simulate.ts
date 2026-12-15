import { randomInt } from 'node:crypto';
import { DESKTOP, guardDemoPage, launchDemoBrowser, userAgentFor, type DemoBrowser } from './browser';
import { pickPlace } from '../demoPlaces';
import { rng } from './explore';
import { DEFAULT_VISITORS, PROFILES, type ProfileId } from './profiles';
import { addressChecker, proxyArgs, startProxy } from './proxy';
import { robotsAllows, robotsRules, type RobotsRules } from './robots';
import { runVisitor, type VisitorEvent, type VisitorResult } from './visitor';

/**
 * An Instant Demo run: a few simulated visitors browse a public website at the same time, each in its own browser
 * context of one headless Chromium, with the WGO SDK injected into every page and reporting to the demo's project.
 * Everything they load goes through the run's proxy (lib/demo/proxy.ts), with a byte budget for the whole run.
 *
 * Before anyone visits: the URL has to be a public http(s) page (checked again by the proxy for every connection),
 * and the site's robots.txt has to allow us (lib/demo/robots.ts). Sites that answer with a bot challenge, 403 or 429
 * end that visitor's session: the demo never tries to get past them.
 */

export interface SimulationOptions {
  url: string;
  writeKey: string;
  endpoint: string; // WGO's public ingest origin (the SDK sends there)
  run: string; // demo run id, in every batch's context
  infoUrl: string; // what the user agent points site owners to
  visitors?: ProfileId[];
  durationMs?: number;
  maxBytes?: number;
  /** development: the endpoint is on localhost, which the proxy otherwise refuses */
  trustEndpoint?: boolean;
  seed?: number;
  /** waits between visits (tests make them instant) */
  sleep?: (ms: number) => Promise<void>;
  onEvent?: (e: SimulationEvent) => void;
  /** the SDK (dist/wgo.js); by default fetched from the endpoint, so it's the version the endpoint serves */
  sdkSource?: string;
  /** tests */
  launch?: (args: string[]) => Promise<{ browser: DemoBrowser; ua: string }>;
}

export type SimulationEvent = VisitorEvent | { type: 'robots'; allowed: boolean } | { type: 'network'; bytes: number };

export type SimulationOutcome = 'done' | 'invalid-url' | 'unreachable' | 'robots' | 'failed';
export interface SimulationResult {
  outcome: SimulationOutcome;
  startUrl: string;
  visitors: VisitorResult[];
  network: { bytes: number; connections: number; refused: number; overBudget: boolean; refusedHosts: string[] };
  durationMs: number;
  error: string | null;
}

export const DEFAULT_DURATION_MS = 90_000;
const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
/** A slot starts another visit only with this much time left, after a short pause, at most this many times. */
const NEXT_VISIT_MIN_LEFT_MS = 12_000;
const NEXT_VISIT_GAP_MS: [number, number] = [2_000, 8_000];
const MAX_VISITS_PER_SLOT = 12;

/** The start URL as the demo uses it: http(s), no credentials, default ports, no fragment. Null when it isn't one. */
export function normalizeStartUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
  } catch {
    return null;
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
  if (u.port && u.port !== '80' && u.port !== '443') return null;
  if (!u.hostname.includes('.') || u.hostname.length > 253) return null;
  u.hash = '';
  return u;
}

export async function simulate(o: SimulationOptions): Promise<SimulationResult> {
  const t0 = Date.now();
  const durationMs = o.durationMs ?? DEFAULT_DURATION_MS;
  const deadline = t0 + durationMs;
  const emit = (e: SimulationEvent) => { try { o.onEvent?.(e); } catch { /* best effort */ } };
  const out: SimulationResult = { outcome: 'done', startUrl: o.url, visitors: [], network: { bytes: 0, connections: 0, refused: 0, overBudget: false, refusedHosts: [] }, durationMs: 0, error: null };
  const finish = (outcome: SimulationOutcome, error: string | null = null) => {
    out.outcome = outcome;
    out.error = error;
    out.durationMs = Date.now() - t0;
    return out;
  };

  const start = normalizeStartUrl(o.url);
  if (!start) return finish('invalid-url');
  out.startUrl = start.href;
  const endpoint = new URL(o.endpoint);
  const trusted = o.trustEndpoint ? [`${endpoint.hostname}:${endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80)}`] : [];
  // the same check the proxy makes, once up front, for a clear answer instead of five failed page loads
  if (!(await addressChecker({})(start.hostname, Number(start.port || (start.protocol === 'https:' ? 443 : 80))))) return finish('unreachable', 'not a public address');

  const sdkSource = o.sdkSource ?? await fetchSdk(endpoint);

  const proxy = await startProxy({ maxBytes: o.maxBytes ?? DEFAULT_MAX_BYTES, trusted });
  let browser: DemoBrowser | null = null;
  try {
    const launched = await (o.launch ?? launchDemoBrowser)(proxyArgs(proxy.url));
    browser = launched.browser;
    const rules = await readRobots(browser, start, endpoint, userAgentFor(launched.ua, 'desktop', o.infoUrl));
    const allowed = (path: string) => robotsAllows(rules, path);
    const startAllowed = allowed(start.pathname + start.search);
    emit({ type: 'robots', allowed: startAllowed });
    if (!startAllowed) return finish('robots');

    const seed = o.seed ?? randomInt(2 ** 31);
    const ids = o.visitors ?? DEFAULT_VISITORS;
    const b = browser;
    let shot = false;
    const claimScreenshot = () => !shot && (shot = true); // one screenshot per run: the first phone visitor's start page
    // Each profile is a slot that keeps visitors coming for the whole run: when one leaves, the next arrives (a
    // new browser context, so a new session and user), until time runs out or the site turns it away.
    const slot = async (id: ProfileId, i: number): Promise<VisitorResult[]> => {
      const visits: VisitorResult[] = [];
      for (let n = 0; n < MAX_VISITS_PER_SLOT; n++) {
        const visitRng = rng(seed + i * 7919 + n * 104_729);
        if (n > 0) await sleepFor(visitRng.between(...NEXT_VISIT_GAP_MS));
        const v = await runVisitor(b, {
          profile: PROFILES[id], startUrl: start.href, sdkSource,
          // its own generator, so where a visitor is doesn't change what it does
          timezone: pickPlace(rng(seed + 1_000_003 + i * 7919 + n * 104_729), start.hostname).tz, claimScreenshot,
          baseUa: launched.ua, infoUrl: o.infoUrl, allowed, deadline,
          sdk: { writeKey: o.writeKey, endpoint: endpoint.origin, visitor: id, run: o.run },
          rng: visitRng, onEvent: emit, sleep: o.sleep,
        });
        visits.push(v);
        if (!nextVisit(v) || deadline - Date.now() < NEXT_VISIT_MIN_LEFT_MS || proxy.stats().overBudget) break;
      }
      return visits;
    };
    const sleepFor = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    out.visitors = (await Promise.all(ids.map(slot))).flat();
    out.network = proxy.stats();
    emit({ type: 'network', bytes: out.network.bytes });
    const reached = out.visitors.some((v) => v.pages.some((p) => p.status > 0));
    return finish(reached ? 'done' : 'unreachable', reached ? null : out.visitors.find((v) => v.error)?.error ?? null);
  } catch (err) {
    out.network = proxy.stats();
    return finish('failed', String((err as Error)?.message ?? err).slice(0, 300));
  } finally {
    await browser?.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
  }
}

/** Whether a slot sends another visitor after this one: only when the site let this one browse normally. */
export function nextVisit(v: VisitorResult): boolean {
  const browsed = v.pages.some((p) => p.status >= 200 && p.status < 400);
  return browsed && (v.reason === 'done' || v.reason === 'slow' || v.reason === 'no-links');
}

async function fetchSdk(endpoint: URL): Promise<string> {
  const r = await fetch(`${endpoint.origin}/sdk/v1/wgo.js`, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`the SDK answered HTTP ${r.status}`);
  return r.text();
}

/**
 * The site's robots.txt, loaded by the browser through the proxy and the request policy like any page (so its
 * redirects get the same checks), in a context of its own that never runs the SDK.
 */
export async function readRobots(browser: DemoBrowser, start: URL, endpoint: URL, ua: string): Promise<RobotsRules> {
  const ctx = await browser.createBrowserContext({ downloadBehavior: { policy: 'deny' } });
  try {
    const page = await ctx.newPage();
    await page.setViewport(DESKTOP);
    await page.setUserAgent(ua);
    await guardDemoPage(page, start.hostname, endpoint);
    const res = await page.goto(`${start.origin}/robots.txt`, { waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => null);
    if (!res) return robotsRules(0, null);
    const text = res.status() >= 200 && res.status() < 300 ? await page.evaluate<string>('document.body ? document.body.innerText : ""').catch(() => '') : null;
    // a site that answers robots.txt with its HTML page has none
    const html = await page.evaluate<boolean>('!!document.querySelector("body > *:not(pre)")').catch(() => false);
    return robotsRules(res.status(), html ? '' : text);
  } finally {
    await ctx.close().catch(() => undefined);
  }
}
