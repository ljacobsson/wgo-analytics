import { lookup } from 'node:dns/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { acceptCookies } from './consent';
import type { Shooter } from './sites';
import { isPublicHost } from './triggers';

/**
 * Homepage screenshots with headless Chromium, for ScreenshotFunction (the site review crawler, lib/siteReview/browser.ts,
 * starts the browser and guards its pages with the same code). puppeteer-core and @sparticuz/chromium
 * come from the Chromium layer (layers/chromium), loaded by fromLayer; the small interfaces below are the parts of
 * their API used here.
 *
 * Every request the page makes (the page itself, redirects, scripts, images) is checked first: only http(s) to
 * hosts whose name and every resolved address are public, so a site can't point the browser at the Lambda's own
 * localhost services.
 */
interface Chromium { args: string[]; executablePath(): Promise<string>; setGraphicsMode: boolean }
export interface Req {
  url(): string;
  resourceType(): string;
  isNavigationRequest(): boolean;
  isInterceptResolutionHandled(): boolean;
  abort(reason?: string): Promise<void>;
  continue(): Promise<void>;
}
export interface Res { status(): number; url(): string; headers(): Record<string, string>; content?(): Promise<Uint8Array>; buffer?(): Promise<Uint8Array> }
export interface Viewport { width: number; height: number; deviceScaleFactor: number; isMobile: boolean; hasTouch: boolean; isLandscape: boolean }
export interface Page {
  setRequestInterception(on: boolean): Promise<void>;
  setUserAgent(ua: string): Promise<void>;
  setViewport(v: Viewport): Promise<void>;
  on(event: 'request', fn: (r: Req) => void): void;
  on(event: 'response', fn: (r: Res) => void): void;
  on(event: 'console', fn: (m: { type(): string; text(): string }) => void): void;
  on(event: 'pageerror', fn: (e: Error) => void): void;
  goto(url: string, opts: { waitUntil: string; timeout: number }): Promise<Res | null>;
  screenshot(opts: { type: 'jpeg'; quality: number }): Promise<Uint8Array>;
  evaluate<T>(expression: string): Promise<T>;
  close(): Promise<void>;
}
export interface Browser { newPage(): Promise<Page>; userAgent(): Promise<string>; close(): Promise<void> }
interface Puppeteer {
  launch(opts: Record<string, unknown>): Promise<Browser>;
  defaultArgs(opts: { args: string[]; headless: 'shell' }): Promise<string[]> | string[];
}

const WIDTH = 1280, HEIGHT = 800;
/** 1280×800 CSS pixels saved as 800×500: sharp enough for a card background, about 40 KB as JPEG. */
const SCALE = 0.625;
/** The homepage on a phone too, for the executive summary's cover: 390×844 CSS pixels saved as 585×1266. */
const MOBILE: Viewport = { width: 390, height: 844, deviceScaleFactor: 1.5, isMobile: true, hasTouch: true, isLandscape: false };
const NAV_TIMEOUT_MS = 20_000;
const SETTLE_MS = 2_000;
const ICON_TIMEOUT_MS = 8_000;
const MAX_ICON_BYTES = 64 * 1024;
const ICON_TYPES = new Set(['image/png', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/jpeg', 'image/gif', 'image/webp']);

/**
 * The page's icons, best first: SVG (or sizes="any"), then apple-touch-icon (180 px, opaque), then the largest
 * declared size; /favicon.ico last. Runs in the page, so it's plain JavaScript in a string: a function would be
 * compiled by esbuild/tsx, which can add helpers (__name) that don't exist in the page.
 */
const ICON_CANDIDATES = `(() => {
  const links = [...document.querySelectorAll('link[rel][href]')]
    .filter((l) => /(^|\\s)(icon|apple-touch-icon|apple-touch-icon-precomposed)(\\s|$)/i.test(l.rel));
  const score = (l) => {
    const sizes = (l.getAttribute('sizes') || '').toLowerCase();
    if (sizes === 'any' || /svg/i.test(l.type) || /\\.svg($|\\?)/i.test(l.href)) return 1000;
    const max = Math.max(0, ...[...sizes.matchAll(/(\\d+)x\\d+/g)].map((m) => Number(m[1])));
    return /apple-touch/i.test(l.rel) ? 500 + (max || 180) : max || 16;
  };
  const hrefs = links.sort((a, b) => score(b) - score(a)).map((l) => l.href);
  return [...new Set([...hrefs, new URL('/favicon.ico', location.href).href])].slice(0, 4);
})()`;

/** A data URL for an icon of an allowed image type and size, else null. */
export function iconDataUrl(type: string | undefined, bytes: Uint8Array): string | null {
  const t = (type ?? '').split(';')[0].trim().toLowerCase();
  if (!ICON_TYPES.has(t) || !bytes.byteLength || bytes.byteLength > MAX_ICON_BYTES) return null;
  return `data:${t};base64,${Buffer.from(bytes).toString('base64')}`;
}

/** Whether a resolved address is public (isPublicHost wants a dotted name, so IPv6 is checked here). */
export function isPublicIp(address: string): boolean {
  const v = isIP(address);
  if (v === 4) return isPublicHost(address);
  if (v !== 6) return false;
  const a = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return isPublicHost(mapped[1]);
  // unspecified, loopback, unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8), other mapped/compat
  // forms, and the forms that carry an IPv4 address a gateway would connect to: NAT64 (64:ff9b::/96, 64:ff9b:1::/48)
  // and 6to4 (2002::/16); also documentation (2001:db8::/32) and discard (100::/64)
  return !(a === '::' || a === '::1' || /^f[cdf]/.test(a) || /^fe[89ab]/.test(a) || a.startsWith('::ffff:') || /^::\d/.test(a) ||
    /^64:ff9b:/.test(a) || /^2002:/.test(a) || /^2001:0?db8:/.test(a) || /^100::/.test(a) || /^100:0:0:0:/.test(a));
}

/** Whether a host name and every address it resolves to are public (cached per page or crawl in `cache`). */
export async function publicAddress(host: string, cache: Map<string, Promise<boolean>>): Promise<boolean> {
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare)) return isPublicIp(bare);
  if (!isPublicHost(host)) return false;
  let p = cache.get(host);
  if (!p) {
    p = lookup(host, { all: true }).then((as) => as.length > 0 && as.every((a) => isPublicIp(a.address)), () => false);
    cache.set(host, p);
  }
  return p;
}

/**
 * Starts headless Chromium: the layer's build on Lambda, or a local Chrome at CHROME_PATH (development; puppeteer-core
 * must then resolve, e.g. through NODE_PATH). The user agent is a regular Chrome one: some sites turn
 * "HeadlessChrome" away.
 */
/**
 * A package from the Chromium layer. puppeteer-core is an ES module only (its "require" export points at ESM too),
 * which the bundled CommonJS handlers can't require() on Lambda's Node. import() can load it, but bare specifiers in
 * import() don't look in NODE_PATH, where the layer is: so the file is found the CommonJS way and imported by URL.
 * The specifier is a variable, so esbuild leaves the import() alone instead of turning it back into a require.
 */
export async function fromLayer<T>(name: string): Promise<T> {
  const req = typeof require === 'function' ? require : createRequire(import.meta.url);
  const url = pathToFileURL(req.resolve(name)).href;
  const mod = (await import(url)) as { default?: T } & T;
  return (mod.default ?? mod) as T;
}

/**
 * `args` are added to Chromium's flags; `drop` removes some of the layer's own flags (Lambda only); `env` replaces the
 * environment Chromium starts with (the Instant Demo gives it one without the function's credentials and drops
 * flags it can't use, lib/demo/browser.ts).
 */
export async function launchBrowser(
  viewport: Viewport,
  opts: { args?: string[]; drop?: readonly string[]; env?: Record<string, string> } = {},
): Promise<{ browser: Browser; ua: string }> {
  const puppeteer = await fromLayer<Puppeteer>('puppeteer-core');
  const extra = opts.args ?? [];
  const env = opts.env ? { env: opts.env } : {};
  let browser: Browser;
  if (process.env.CHROME_PATH) {
    browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH, headless: 'shell', args: ['--no-sandbox', ...extra], defaultViewport: viewport, ...env });
  } else {
    // @sparticuz/chromium unpacks its Amazon Linux 2023 libraries (libnss3, libnspr4, ...) into /tmp and puts them on
    // LD_LIBRARY_PATH only for runtimes it recognises, and its list (AWS_EXECUTION_ENV / AWS_LAMBDA_JS_RUNTIME) stops at
    // nodejs24.x. nodejs26.x is AL2023 as well, so name a runtime it knows before the module loads (it checks on import).
    if (process.env.AWS_EXECUTION_ENV?.startsWith('AWS_Lambda_nodejs')) process.env.AWS_LAMBDA_JS_RUNTIME ??= 'nodejs24.x';
    const cr = await fromLayer<Chromium>('@sparticuz/chromium');
    cr.setGraphicsMode = false;
    const executablePath = await cr.executablePath(); // unpacks Chromium and sets its library paths first
    browser = await puppeteer.launch({
      args: await puppeteer.defaultArgs({ args: [...cr.args.filter((a) => !opts.drop?.includes(a)), ...extra], headless: 'shell' }),
      executablePath,
      headless: 'shell',
      defaultViewport: viewport,
      // read after executablePath(), which is what puts the library paths into process.env
      ...(opts.env ? { env: { ...opts.env, ...pick(process.env, ['LD_LIBRARY_PATH', 'FONTCONFIG_PATH']) } } : {}),
    });
  }
  const ua = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome');
  return { browser, ua };
}

const pick = (e: NodeJS.ProcessEnv, keys: string[]) => Object.fromEntries(keys.filter((k) => e[k] !== undefined).map((k) => [k, e[k] as string]));

/**
 * Checks every request the page makes before it goes out: data/blob URLs and http(s) to public hosts only (no
 * credentials in the URL, no media), and whatever `allow` refuses is aborted too.
 */
export async function guardPage(page: Page, dns: Map<string, Promise<boolean>>, allow?: (u: URL, req: Req) => boolean): Promise<void> {
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    void (async () => {
      if (req.isInterceptResolutionHandled()) return;
      let ok = false;
      try {
        const u = new URL(req.url());
        if (u.protocol === 'data:' || u.protocol === 'blob:') ok = true;
        else ok = (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && req.resourceType() !== 'media' && (!allow || allow(u, req)) && await publicAddress(u.hostname, dns);
      } catch {
        ok = false;
      }
      await (ok ? req.continue() : req.abort('blockedbyclient')).catch(() => undefined);
    })();
  });
}

export async function openBrowser(): Promise<{ shoot: Shooter; close: () => Promise<void> }> {
  const { browser, ua } = await launchBrowser({ width: WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, isMobile: false, hasTouch: false, isLandscape: true });

  const shoot: Shooter = async (origin) => {
    const page = await browser.newPage();
    const dns = new Map<string, Promise<boolean>>();
    try {
      await page.setUserAgent(ua);
      await guardPage(page, dns);
      const res = await page.goto(origin + '/', { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
      if (!res) throw new Error('no response');
      if (res.status() < 200 || res.status() >= 300) throw new Error(`the homepage answered ${res.status()}`);
      if (!/text\/html|xhtml/i.test(res.headers()['content-type'] ?? '')) throw new Error('the homepage is not an HTML page');
      // late fonts, images and entrance animations
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      const accepted = await acceptCookies(page);
      const image = await page.screenshot({ type: 'jpeg', quality: 60 });
      // the same page on a phone; a site that fails there still gets its desktop image
      let mobile: Uint8Array | null = null;
      try {
        await page.setViewport(MOBILE);
        const again = await page.goto(origin + '/', { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
        // the page is cached from the desktop load, so the server usually answers 304 Not Modified this time
        if (!again || again.status() >= 400) throw new Error(`the homepage answered ${again?.status() ?? 'nothing'}`);
        await new Promise((r) => setTimeout(r, SETTLE_MS));
        // the banner's cookie keeps it away once accepted; a phone layout can show another one
        await acceptCookies(page, { tries: accepted ? 1 : 2 });
        mobile = await page.screenshot({ type: 'jpeg', quality: 65 });
      } catch (err) {
        console.warn(JSON.stringify({ screenshot: origin, mobile: ((err as Error)?.message ?? 'failed').slice(0, 300) }));
      }
      // the icon: opened in the same page, so it passes the same address checks; the first usable one wins
      let icon: string | null = null;
      for (const href of await page.evaluate<string[]>(ICON_CANDIDATES).catch(() => [] as string[])) {
        try {
          if (href.startsWith('data:')) {
            const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(href);
            if (m) icon = iconDataUrl(m[1], m[2] ? Buffer.from(m[3], 'base64') : new TextEncoder().encode(decodeURIComponent(m[3])));
          } else {
            const r = await page.goto(href, { waitUntil: 'load', timeout: ICON_TIMEOUT_MS });
            if (r && r.status() >= 200 && r.status() < 300) {
              const bytes = r.content ? await r.content() : r.buffer ? await r.buffer() : null;
              if (bytes) icon = iconDataUrl(r.headers()['content-type'], bytes);
            }
          }
        } catch { /* try the next one */ }
        if (icon) break;
      }
      return { image, mobile, icon };
    } finally {
      await page.close().catch(() => undefined);
    }
  };
  return { shoot, close: () => browser.close() };
}
