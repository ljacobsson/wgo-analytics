import { DESKTOP, MOBILE, guardDemoPage, initScript, userAgentFor, type Box, type DemoBrowser, type DemoPage, type SdkSettings } from './browser';
import { ACCEPT_COOKIES, chooseLink, locate, pageKey, safeControl, SCAN, type PageScan, type Rng } from './explore';
import type { Profile } from './profiles';

/**
 * One simulated visitor: an isolated browser context that arrives on the start page and browses like its profile
 * (lib/demo/profiles.ts): moves the pointer, scrolls, opens a few disclosure widgets and follows links it picks from
 * what the page offers. Every page carries the WGO SDK (lib/demo/browser.ts initScript), so what it does reaches the
 * demo project the way a real visitor's would: pageviews, clicks, scroll depth, errors, failed requests, Web Vitals
 * and a session recording.
 *
 * At the end it leaves the way a person closes a tab: the page is replaced (about:blank), so the SDK's pagehide
 * handlers send what's left (vitals, scroll depth, the recording's last chunk) by beacon, and the visitor waits
 * until every request to the ingest endpoint has answered. `delivered` counts the batches WGO accepted.
 */

export type VisitorEvent =
  | { type: 'started'; visitor: string }
  | { type: 'page'; visitor: string; path: string; title: string; status: number; loadMs: number }
  | { type: 'interaction'; visitor: string; kind: string; text: string }
  | { type: 'left'; visitor: string; reason: LeaveReason }
  /** the start page as a phone shows it (JPEG, base64): the shared replay's card (lib/demo/share.ts) */
  | { type: 'screenshot'; visitor: string; jpeg: string };

export type LeaveReason = 'done' | 'slow' | 'blocked' | 'robots' | 'no-links' | 'error' | 'deadline' | 'http-error';

export interface VisitorResult {
  visitor: string;
  pages: Array<{ path: string; title: string; status: number; loadMs: number }>;
  interactions: number;
  reason: LeaveReason;
  error: string | null;
  delivered: { ok: number; failed: number; why: Record<string, number> };
  pageErrors: number;
}

export interface VisitorOptions {
  profile: Profile;
  /** the IANA time zone the browser runs in: the visitor's simulated place (lib/demoPlaces.ts) */
  timezone?: string;
  /** true once for the run: this visitor takes the start page's screenshot (a phone, so it fits the card's phone) */
  claimScreenshot?: () => boolean;
  startUrl: string;
  sdk: SdkSettings;
  sdkSource: string;
  baseUa: string;
  infoUrl: string;
  allowed: (path: string) => boolean; // robots.txt
  deadline: number; // epoch ms: the visitor leaves by then
  rng: Rng;
  onEvent?: (e: VisitorEvent) => void;
  /** waits (tests make it instant) */
  sleep?: (ms: number) => Promise<void>;
}

const NAV_TIMEOUT_MS = 15_000;
const SETTLE_MS = 700;
/** how long the first page is watched for a cookie banner to show up: COOKIE_TRIES looks, COOKIE_POLL_MS apart */
const COOKIE_TRIES = 4;
const COOKIE_POLL_MS = 500;
const DRAIN_TIMEOUT_MS = 6_000;
const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const pathOf = (href: string) => {
  try {
    const u = new URL(href);
    return u.pathname + (u.search ? '?…' : ''); // the query isn't shown (it can carry anything)
  } catch {
    return href;
  }
};

export async function runVisitor(browser: DemoBrowser, o: VisitorOptions): Promise<VisitorResult> {
  const p = o.profile;
  const sleep = o.sleep ?? sleepReal;
  const r = o.rng;
  const res: VisitorResult = { visitor: p.id, pages: [], interactions: 0, reason: 'done', error: null, delivered: { ok: 0, failed: 0, why: {} }, pageErrors: 0 };
  const emit = (e: VisitorEvent) => { try { o.onEvent?.(e); } catch { /* progress is best effort */ } };
  const endpoint = new URL(o.sdk.endpoint);
  const siteHost = new URL(o.startUrl).hostname;
  const viewport = p.device === 'mobile' ? MOBILE : DESKTOP;
  const left = () => o.deadline - Date.now();

  // requests to the ingest endpoint still waiting for an answer, and how they ended
  const inflight = new Set<unknown>();
  const fail = (why: string) => { res.delivered.failed++; res.delivered.why[why] = (res.delivered.why[why] ?? 0) + 1; };
  const isIngest = (url: string) => { try { const u = new URL(url); return u.origin === endpoint.origin && u.pathname === '/ingest'; } catch { return false; } };

  await sleep(r.between(...p.startDelayMs));
  const ctx = await browser.createBrowserContext({ downloadBehavior: { policy: 'deny' } });
  let page: DemoPage | null = null;
  try {
    page = await ctx.newPage();
    await page.setViewport(viewport);
    await page.setUserAgent(userAgentFor(o.baseUa, p.device, o.infoUrl));
    if (o.timezone) await page.emulateTimezone?.(o.timezone).catch(() => undefined);
    // the site's Content-Security-Policy would stop the SDK's requests to WGO; the site itself isn't changed
    await page.setBypassCSP(true);
    await page.evaluateOnNewDocument(initScript(o.sdkSource, o.sdk));
    await guardDemoPage(page, siteHost, endpoint);
    page.on('dialog', (d) => void d.dismiss().catch(() => undefined));
    page.on('popup', (pp) => void pp?.close().catch(() => undefined));
    page.on('pageerror', () => { res.pageErrors++; });
    page.on('request', (q) => { if (q.method() === 'POST' && isIngest(q.url())) inflight.add(q); });
    page.on('requestfinished', (q) => {
      if (!inflight.delete(q)) return;
      const status = q.response()?.status() ?? 0;
      if (status >= 200 && status < 300) res.delivered.ok++;
      else fail(`HTTP ${status}`);
    });
    page.on('requestfailed', (q) => { if (inflight.delete(q)) fail(q.failure()?.errorText ?? 'failed'); });
    emit({ type: 'started', visitor: p.id });

    const visited = new Set<string>();
    const target = r.int(...p.pages);
    let pointer = { x: viewport.width / 2, y: viewport.height / 3 };
    let consented = false;

    // the first page
    let started = Date.now();
    let response = await page.goto(o.startUrl, { waitUntil: 'load', timeout: Math.min(NAV_TIMEOUT_MS, Math.max(1, left())) }).catch((e: Error) => { res.error = e.message.slice(0, 200); return null; });
    while (true) {
      const loadMs = Date.now() - started;
      const status = response?.status() ?? (res.pages.length ? 200 : 0); // a click within a single-page app has no response
      if (!response && !res.pages.length) { res.reason = 'error'; break; }
      await sleep(SETTLE_MS);
      // a cookie banner: accepted, like most people do, once it shows (on the first page it may take a moment)
      for (let i = 0; !consented && i < (res.pages.length ? 1 : COOKIE_TRIES); i++) {
        const banner = await page.evaluate<(Box & { text: string }) | null>(ACCEPT_COOKIES).catch(() => null);
        if (!banner) { if (!res.pages.length && i < COOKIE_TRIES - 1) await sleep(COOKIE_POLL_MS); continue; }
        await sleep(r.between(500, 1_400)); // reading it
        pointer = await press(page, p.device, banner, pointer, r, sleep);
        consented = true;
        res.interactions++;
        emit({ type: 'interaction', visitor: p.id, kind: 'consent', text: banner.text });
        await sleep(SETTLE_MS); // some banners reload the page
      }
      const scan = await page.evaluate<PageScan>(SCAN).catch(() => null);
      if (!scan) { res.reason = 'error'; break; }
      const path = pathOf(scan.href);
      res.pages.push({ path, title: scan.title, status, loadMs });
      visited.add(pageKey(scan.href));
      emit({ type: 'page', visitor: p.id, path, title: scan.title, status, loadMs });
      if (scan.challenge) { res.reason = 'blocked'; break; }
      if (status === 403 || status === 429) { res.reason = 'blocked'; break; }
      if (status >= 400) { res.reason = 'http-error'; break; }
      if (res.pages.length === 1 && p.device === 'mobile' && page.screenshot && o.claimScreenshot?.()) {
        // the first screen, banner accepted, in CSS pixels (not the phone's 3x)
        const jpeg = await page.screenshot({ type: 'jpeg', quality: 70, encoding: 'base64', clip: { x: 0, y: 0, width: viewport.width, height: viewport.height, scale: 1 / (viewport.deviceScaleFactor ?? 1) } }).catch(() => null);
        if (jpeg) emit({ type: 'screenshot', visitor: p.id, jpeg });
      }
      if (loadMs > p.patienceMs) { res.reason = 'slow'; break; }

      // on the page: look around, scroll, open things, all within the time it stays (and before the run's deadline)
      const pageEnd = Math.min(Date.now() + r.between(...p.dwellMs), o.deadline - 6_000);
      const busy = () => Date.now() < pageEnd;
      const opens = r.int(...p.interactions);
      pointer = await wander(page, r, pointer, viewport, sleep);
      // reading takes most of the stay; what's left is for opening things
      await scrollDown(page, r, scan, p, Date.now() + (pageEnd - Date.now()) * (opens ? 0.6 : 0.9), sleep);
      for (let i = 0; i < opens && busy(); i++) {
        const fresh = await page.evaluate<PageScan>(SCAN).catch(() => null);
        const options = fresh?.controls.filter(safeControl) ?? [];
        if (!options.length) break;
        const c = options[r.int(0, options.length - 1)];
        const box = await page.evaluate<Box | null>(locate('control', c.i, c.text)).catch(() => null);
        if (!box) continue;
        pointer = await press(page, p.device, box, pointer, r, sleep);
        res.interactions++;
        emit({ type: 'interaction', visitor: p.id, kind: c.kind, text: c.text });
        await sleep(Math.min(r.between(900, 2_200), Math.max(0, pageEnd - Date.now())));
        // a click that navigated away (a tab that's really a link) ends this page
        if (pageKey(page.url()) !== pageKey(scan.href)) break;
      }
      if (busy() && r.chance(0.4)) await scrollBy(page, p.device, -r.between(200, 900), sleep);
      if (busy()) await sleep(pageEnd - Date.now());

      if (res.pages.length >= target) { res.reason = 'done'; break; }
      if (left() < 6_000) { res.reason = 'deadline'; break; }

      // the next page: a link it likes, or the menu first when the nav is folded away (phones)
      let now = await page.evaluate<PageScan>(SCAN).catch(() => null);
      if (!now) { res.reason = 'error'; break; }
      if (p.opensMenu && !now.links.some((l) => l.visible && (l.region === 'nav' || l.region === 'header'))) {
        const menu = now.controls.find((c) => safeControl(c) && (c.kind === 'menu' || c.kind === 'expander') && /menu|navigation|☰|^$/i.test(c.text));
        const box = menu && await page.evaluate<Box | null>(locate('control', menu.i, menu.text)).catch(() => null);
        if (menu && box) {
          pointer = await press(page, p.device, box, pointer, r, sleep);
          res.interactions++;
          emit({ type: 'interaction', visitor: p.id, kind: 'menu', text: menu.text || 'menu' });
          await sleep(r.between(600, 1_200));
          now = (await page.evaluate<PageScan>(SCAN).catch(() => null)) ?? now;
        }
      }
      const next = chooseLink(r, now, p.taste, visited, o.allowed);
      if (!next) { res.reason = 'no-links'; break; }
      const box = await page.evaluate<Box | null>(locate('link', next.i, next.text)).catch(() => null);
      started = Date.now();
      const before = pageKey(page.url());
      const navigated = page.waitForNavigation({ waitUntil: 'load', timeout: Math.min(NAV_TIMEOUT_MS, Math.max(1, left())) }).catch(() => null);
      if (box) pointer = await press(page, p.device, box, pointer, r, sleep);
      else await page.goto(next.href, { waitUntil: 'load', timeout: Math.min(NAV_TIMEOUT_MS, Math.max(1, left())) }).catch(() => null);
      // a single-page app changes the URL without a load: give it a moment, then carry on with what's shown
      response = await Promise.race([navigated, waitForUrlChange(page, before, 2_500, sleep).then(() => null)]);
      if (pageKey(page.url()) === before) {
        // the click did nothing (a handler stopped it): open the link directly
        response = await page.goto(next.href, { waitUntil: 'load', timeout: Math.min(NAV_TIMEOUT_MS, Math.max(1, left())) }).catch(() => null);
        if (!response) { res.reason = 'error'; break; }
      }
    }
    emit({ type: 'left', visitor: p.id, reason: res.reason });
    // leave: pagehide sends the rest by beacon
    await page.goto('about:blank', { waitUntil: 'load', timeout: 5_000 }).catch(() => undefined);
    const until = Date.now() + DRAIN_TIMEOUT_MS;
    await sleep(300);
    while (inflight.size && Date.now() < until) await sleep(150);
  } catch (err) {
    res.reason = 'error';
    res.error = String((err as Error)?.message ?? err).slice(0, 200);
    emit({ type: 'left', visitor: p.id, reason: 'error' });
  } finally {
    await ctx.close().catch(() => undefined);
  }
  return res;
}

async function waitForUrlChange(page: DemoPage, before: string, ms: number, sleep: (ms: number) => Promise<void>) {
  const until = Date.now() + ms;
  while (Date.now() < until && pageKey(page.url()) === before) await sleep(100);
}

/** A few pointer moves around the upper part of the page (desktop only: phones have no pointer). */
async function wander(page: DemoPage, r: Rng, from: { x: number; y: number }, v: { width: number; height: number; isMobile: boolean }, sleep: (ms: number) => Promise<void>) {
  if (v.isMobile) return from;
  let at = from;
  for (let i = r.int(1, 3); i > 0; i--) {
    const to = { x: r.between(v.width * 0.1, v.width * 0.9), y: r.between(v.height * 0.1, v.height * 0.8) };
    await page.mouse.move(to.x, to.y, { steps: r.int(8, 25) }).catch(() => undefined);
    at = to;
    await sleep(r.between(150, 600));
  }
  return at;
}

/** Scrolls down in uneven steps to the profile's depth, pausing as if reading, and done by `until`. */
async function scrollDown(page: DemoPage, r: Rng, scan: PageScan, p: Profile, until: number, sleep: (ms: number) => Promise<void>) {
  const goal = Math.max(0, scan.height * r.between(...p.scrollDepth) - scan.viewport);
  if (!goal) return;
  const steps = Math.min(12, Math.max(1, Math.ceil(goal / (scan.viewport * 0.7))));
  const pause = Math.min(1_500, Math.max(200, (until - Date.now()) / steps));
  let y = 0;
  for (let n = 0; y < goal && n < steps && Date.now() < until; n++) {
    const step = Math.min(goal - y, (goal / steps) * r.between(0.7, 1.3));
    await scrollBy(page, p.device, step, sleep);
    y += step;
    await sleep(Math.min(pause * r.between(0.6, 1.4), Math.max(0, until - Date.now())));
  }
}

async function scrollBy(page: DemoPage, device: 'desktop' | 'mobile', dy: number, sleep: (ms: number) => Promise<void>) {
  if (device === 'desktop') {
    // a wheel in a few notches, like a person's
    const notches = Math.min(8, Math.max(1, Math.round(Math.abs(dy) / 120)));
    for (let i = 0; i < notches; i++) {
      await page.mouse.wheel({ deltaY: dy / notches }).catch(() => undefined);
      await sleep(30);
    }
  } else {
    await page.evaluate(`window.scrollBy({ top: ${Math.round(dy)}, behavior: 'smooth' })`).catch(() => undefined);
    await sleep(400);
  }
}

/** Moves to an element and clicks it (desktop) or taps it (phone), at a slightly random spot inside it. */
async function press(page: DemoPage, device: 'desktop' | 'mobile', box: Box, from: { x: number; y: number }, r: Rng, sleep: (ms: number) => Promise<void>) {
  const x = box.x + box.w * r.between(0.3, 0.7), y = box.y + box.h * r.between(0.3, 0.7);
  if (device === 'mobile') {
    await page.touchscreen.tap(x, y).catch(() => undefined);
    return from;
  }
  await page.mouse.move(x, y, { steps: r.int(12, 30) }).catch(() => undefined);
  await sleep(r.between(120, 450));
  await page.mouse.click(x, y, { delay: r.int(40, 120) }).catch(() => undefined);
  return { x, y };
}
