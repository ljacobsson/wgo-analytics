import { isWgoRequest, sameSite } from '../siteReview/browser';
import { launchBrowser, type Viewport } from '../screenshot';
import { PRODUCT_TOKEN } from './robots';

/**
 * Headless Chromium for the Instant Demo's simulated visitors: one browser per run, one isolated browser context
 * (cookies, storage, cache) per visitor. lib/screenshot.ts launches it; this file adds what a demo needs on top:
 *
 * - the network: everything goes through the run's proxy (lib/demo/proxy.ts), the only place that decides which
 *   addresses are reachable. The request policy below only shapes what the site does: navigations stay on the site
 *   and are GETs, nothing is downloaded, and the site's own analytics never see our visitors (see TRACKERS);
 * - the environment: Chromium starts with a minimal one (cleanEnv), so a compromised renderer finds no credentials;
 * - the SDK: injected into every page before the site's scripts run (initScript), sending to the demo's project as
 *   synthetic traffic (context `syn`). The browser never hides that it's automated (navigator.webdriver stays true) and says who it
 *   is in its user agent.
 *
 * The interfaces are the parts of puppeteer-core's API used here (it comes from the Chromium layer at run time).
 */

export interface Box { x: number; y: number; w: number; h: number }
export interface DemoRequest {
  url(): string;
  method(): string;
  resourceType(): string;
  isNavigationRequest(): boolean;
  frame(): { parentFrame(): unknown; url(): string } | null;
  isInterceptResolutionHandled(): boolean;
  abort(reason?: string): Promise<void>;
  continue(): Promise<void>;
  respond(r: { status: number; contentType?: string; body?: string; headers?: Record<string, string> }): Promise<void>;
  headers(): Record<string, string>;
  response(): { status(): number } | null;
  failure(): { errorText: string } | null;
}
export interface DemoResponse { url(): string; status(): number; request(): { method(): string; resourceType(): string } }
export interface DemoPage {
  setViewport(v: Viewport): Promise<void>;
  setUserAgent(ua: string): Promise<void>;
  setBypassCSP(on: boolean): Promise<void>;
  emulateTimezone?(tz: string): Promise<void>;
  screenshot?(o: { type: 'jpeg'; quality: number; encoding: 'base64'; clip: { x: number; y: number; width: number; height: number; scale: number } }): Promise<string>;
  setRequestInterception(on: boolean): Promise<void>;
  evaluateOnNewDocument(source: string): Promise<unknown>;
  on(event: 'request', fn: (r: DemoRequest) => void): void;
  on(event: 'response', fn: (r: DemoResponse) => void): void;
  on(event: 'requestfailed' | 'requestfinished', fn: (r: DemoRequest) => void): void;
  on(event: 'popup', fn: (p: DemoPage | null) => void): void;
  on(event: 'dialog', fn: (d: { dismiss(): Promise<void> }) => void): void;
  on(event: 'pageerror', fn: (e: Error) => void): void;
  goto(url: string, opts: { waitUntil: string; timeout: number; referer?: string }): Promise<DemoResponse | null>;
  waitForNavigation(opts: { waitUntil: string; timeout: number }): Promise<DemoResponse | null>;
  evaluate<T>(expression: string): Promise<T>;
  url(): string;
  mouse: { move(x: number, y: number, o?: { steps?: number }): Promise<void>; click(x: number, y: number, o?: { delay?: number }): Promise<void>; wheel(o: { deltaY: number }): Promise<void> };
  touchscreen: { tap(x: number, y: number): Promise<void> };
  close(o?: { runBeforeUnload?: boolean }): Promise<void>;
}
export interface DemoContext { newPage(): Promise<DemoPage>; close(): Promise<void> }
export interface DemoBrowser {
  createBrowserContext(o?: { downloadBehavior?: { policy: 'deny' } }): Promise<DemoContext>;
  close(): Promise<void>;
}

export const DESKTOP: Viewport = { width: 1366, height: 820, deviceScaleFactor: 1, isMobile: false, hasTouch: false, isLandscape: true };
export const MOBILE: Viewport = { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true, isLandscape: false };
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{v} Mobile Safari/537.36';

/** The user agent suffix that tells sites (and their robots.txt) who these visitors are. */
export const uaSuffix = (infoUrl: string) => ` ${PRODUCT_TOKEN}/1.0 (+${infoUrl})`;

/** A user agent for a device from the browser's own one: real Chrome version, and our product token. */
export function userAgentFor(desktopUa: string, device: 'desktop' | 'mobile', infoUrl: string): string {
  const v = /Chrome\/([\d.]+)/.exec(desktopUa)?.[1] ?? '153.0.0.0';
  return (device === 'mobile' ? MOBILE_UA.replace('{v}', v) : desktopUa) + uaSuffix(infoUrl);
}

/** What Chromium may know of the environment: paths, locale, time zone. No credentials, no endpoints, no secrets. */
const ENV_ALLOW = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'LD_LIBRARY_PATH', 'FONTCONFIG_PATH', 'FONTCONFIG_FILE'];
export function cleanEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ENV_ALLOW) if (typeof env[k] === 'string') out[k] = env[k] as string;
  out.HOME ??= '/tmp';
  return out;
}

/**
 * Flags of the Chromium layer (@sparticuz/chromium) the demo browser goes without:
 * - `--single-process`: a second browser context crashes Chromium ("Target.createTarget: Target closed"), and every
 *   visit has its own. Without it Chromium runs a renderer process per context, which Lambda allows with
 *   `--no-sandbox` and `--no-zygote` (both kept).
 * - `--disable-web-security`, `--allow-running-insecure-content`: visitors' browsers enforce CORS and block mixed
 *   content, so the measured failed requests are the ones real visitors get. Sites are also kept from reading each
 *   other's responses.
 */
export const DEMO_DROPPED_FLAGS = ['--single-process', '--disable-web-security', '--allow-running-insecure-content'] as const;

export async function launchDemoBrowser(proxyArgs: string[]): Promise<{ browser: DemoBrowser; ua: string }> {
  const { browser, ua } = await launchBrowser(DESKTOP, { args: proxyArgs, drop: DEMO_DROPPED_FLAGS, env: cleanEnv() });
  return { browser: browser as unknown as DemoBrowser, ua };
}

export interface SdkSettings {
  writeKey: string;
  endpoint: string;
  visitor: string; // the profile, sent as context
  run: string; // the demo run id
}

/**
 * The script every page gets before its own: the SDK's configuration, then the SDK (dist/wgo.js) itself, whose
 * `var WGO` stays inside this function. Top frame and http(s) pages only: in an iframe, or on the about:blank a
 * visitor leaves through, it would start a session of its own. Sent quicker than the SDK's default (every 2 s), so the
 * dashboard has data within seconds; the beacons on pagehide send the rest.
 */
export function initScript(sdkSource: string, s: SdkSettings): string {
  const cfg = {
    writeKey: s.writeKey, endpoint: s.endpoint,
    // the site's own requests are left as they are: no traceparent header (CORS), and plain-text bodies (no preflight)
    tracePropagation: false, compress: false, surveys: false, flushInterval: 2000, captureQueryParams: false,
  };
  // syn: synthetic traffic (bot = 'synthetic' at ingest), recorded although navigator.webdriver is set
  const ctx = { syn: true, visitor: s.visitor, demo: s.run };
  // Media isn't loaded (requestVerdict), so a <video>/<audio> fails to load: that's the demo's doing, not the site's,
  // and must never show up as one of its errors. This listener runs before the SDK's (both capture, this one first).
  return `(() => {
  if (window.top !== window || !/^https?:$/.test(location.protocol)) return;
  window.addEventListener('error', function (e) {
    var t = e.target;
    if (t && t !== window && /^(VIDEO|AUDIO|SOURCE|TRACK)$/.test(t.tagName || '')) e.stopImmediatePropagation();
  }, true);
  window.WGOConfig = ${JSON.stringify(cfg)};
  ${sdkSource}
  try { WGO.setContext(${JSON.stringify(ctx)}); } catch (e) {}
})();`;
}

/**
 * Collection endpoints and tag scripts of common analytics and monitoring services. Their requests are answered
 * here with an empty response, so our visitors never count in the site's own analytics or error tracking, and the
 * site sees no failed load (a blocked script would be a JavaScript error in the demo's report).
 */
const TRACKER_HOSTS = /(^|\.)(google-analytics\.com|analytics\.google\.com|googletagmanager\.com|doubleclick\.net|googleadservices\.com|facebook\.net|connect\.facebook\.net|plausible\.io|posthog\.com|segment\.(com|io)|hotjar\.(com|io)|clarity\.ms|mixpanel\.com|amplitude\.com|heapanalytics\.com|fullstory\.com|mouseflow\.com|matomo\.cloud|umami\.(is|dev)|simpleanalytics(cdn)?\.com|usefathom\.com|bat\.bing\.com|licdn\.com|ads\.linkedin\.com|analytics\.tiktok\.com|ads-twitter\.com|analytics\.twitter\.com|stats\.wp\.com|pixel\.wp\.com|sentry\.io|ingest\.sentry\.io|bugsnag\.com|datadoghq\.(com|eu)|nr-data\.net|newrelic\.com|logrocket\.(com|io)|lr-ingest\.(com|io)|smartlook\.(com|cloud)|crazyegg\.com|quantserve\.com|scorecardresearch\.com|chartbeat\.(com|net)|parsely\.com|cloudflareinsights\.com|vercel-insights\.com|pirsch\.io|counter\.dev|goatcounter\.com|statcounter\.com|yandex\.(ru|com)\/(metrika|watch)|mc\.yandex\.ru)$/i;
const TRACKER_PATHS = /\/(g|j|r)\/collect$|\/(matomo|piwik)\.php$|\/_vercel\/insights\/|\/cdn-cgi\/rum/i;

export function isTracker(u: URL): boolean {
  return TRACKER_HOSTS.test(u.hostname) || TRACKER_PATHS.test(u.pathname);
}

/** WGO requests our visitors may make to the demo's own endpoint (nothing else of the API). */
export function demoEndpointAllows(u: URL, method: string): boolean {
  // OPTIONS: the CORS preflight of the recorder's gzipped uploads
  if (u.pathname === '/ingest' || u.pathname === '/replay/start') return method === 'POST' || method === 'OPTIONS';
  if (u.pathname === '/replay/config') return method === 'GET';
  return method === 'GET' && /^\/sdk\/v1\/wgo-replay\.js$/.test(u.pathname);
}

export type Verdict = 'continue' | 'abort' | 'empty';

/**
 * What happens to one request of a visitor's page (the proxy has the last word on addresses). Pure, for tests.
 * - our endpoint: only the SDK's calls;
 * - another WGO install (the site's own WGO snippet): answered empty, so its owners never see our visitors;
 * - known analytics and monitoring: answered empty;
 * - navigations of the top frame: GET, http(s), and on the site;
 * - media (video, audio) is never loaded: it would use the bandwidth budget;
 * - anything but http(s), data: and blob: is refused.
 */
export function requestVerdict(r: { url: string; method: string; resourceType: string; topNavigation: boolean }, siteHost: string, endpoint: URL): Verdict {
  let u: URL;
  try {
    u = new URL(r.url);
  } catch {
    return 'abort';
  }
  if (u.protocol === 'data:' || u.protocol === 'blob:') return 'continue';
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'abort';
  if (u.username || u.password) return 'abort';
  if (u.origin === endpoint.origin) return demoEndpointAllows(u, r.method) ? 'continue' : 'abort';
  if (r.topNavigation) return r.method === 'GET' && sameSite(u.hostname, siteHost) ? 'continue' : 'abort';
  if (isWgoRequest(u, siteHost) || isTracker(u)) return 'empty';
  if (r.resourceType === 'media') return 'abort';
  return 'continue';
}

/** Applies requestVerdict to every request of a page. Returns a counter of what was refused. */
export async function guardDemoPage(page: DemoPage, siteHost: string, endpoint: URL): Promise<{ refused: () => number }> {
  let refused = 0;
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (req.isInterceptResolutionHandled()) return;
    let v: Verdict = 'abort';
    try {
      const topNavigation = req.isNavigationRequest() && !req.frame()?.parentFrame();
      v = requestVerdict({ url: req.url(), method: req.method(), resourceType: req.resourceType(), topNavigation }, siteHost, endpoint);
    } catch { /* abort */ }
    if (v !== 'continue') refused++;
    const done = v === 'continue' ? req.continue()
      : v === 'empty' ? req.respond(emptyResponse(req))
      : req.abort('blockedbyclient');
    void done.catch(() => undefined);
  });
  return { refused: () => refused };
}

/**
 * The answer to a request we don't let through (other analytics, another WGO install): empty, and successful, CORS
 * included, so the page sees it accepted. Without the CORS headers a cross-origin fetch would fail, and the report
 * would count the site's analytics as failed requests: our doing, not the site's.
 */
export function emptyResponse(req: Pick<DemoRequest, 'resourceType' | 'headers' | 'frame' | 'method'>): { status: number; contentType: string; body: string; headers: Record<string, string> } {
  const script = req.resourceType() === 'script';
  let origin = '';
  try { origin = req.headers().origin || new URL(req.frame()?.url() ?? '').origin; } catch { /* no page origin: same-origin only */ }
  const cors: Record<string, string> = origin && origin !== 'null'
    ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': req.headers()['access-control-request-headers'] || 'content-type', vary: 'origin' }
    : {};
  return { status: script ? 200 : 204, contentType: script ? 'text/javascript' : 'text/plain', body: '', headers: cors };
}
