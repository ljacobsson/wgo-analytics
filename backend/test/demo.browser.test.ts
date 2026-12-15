import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchDemoBrowser, type DemoBrowser } from '../src/lib/demo/browser';
import { rng } from '../src/lib/demo/explore';
import { DEFAULT_VISITORS, PROFILES } from '../src/lib/demo/profiles';
import { proxyArgs, startProxy, type DemoProxy } from '../src/lib/demo/proxy';
import { robotsAllows } from '../src/lib/demo/robots';
import { readRobots } from '../src/lib/demo/simulate';
import { runVisitor, type VisitorResult } from '../src/lib/demo/visitor';
import { placeGeo } from '../src/lib/demoPlaces';

/**
 * The Instant Demo in a real Chromium, against a fixture site that does what a hostile or careless site might:
 * links to sign-out, cart and download URLs, a form with a submit button, a robots.txt rule, a redirect off the
 * site, and scripts that try to reach a server on loopback by fetch, image, iframe, WebSocket and a name that
 * resolves to 127.0.0.1. The canary server must never be reached, the forbidden URLs never requested, and what the
 * SDK sends must arrive at the (fake) WGO endpoint, labelled synthetic.
 *
 * Needs Chrome and puppeteer-core: CHROME_PATH=/usr/bin/google-chrome NODE_PATH=<dir with puppeteer-core> npm test
 */
const run = process.env.CHROME_PATH ? describe : describe.skip;

const SITE = 'shop.fixture.test', WGO = 'wgo.fixture.test', REBIND = 'rebind.fixture.test';
const listen = async (s: Server) => { await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); return (s.address() as AddressInfo).port; };
const body = async (req: IncomingMessage) => { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return Buffer.concat(c); };

run('simulated visitors in Chromium', () => {
  const siteHits: Array<{ method: string; path: string }> = [];
  const canaryHits: string[] = [];
  const batches: Array<{ ctx: Record<string, unknown>; e: Array<{ t: string; path: string; d?: Record<string, unknown> }> }> = [];
  let site: Server, canary: Server, wgo: Server, proxy: DemoProxy, browser: DemoBrowser, ua: string;
  let sitePort = 0, canaryPort = 0, wgoPort = 0;
  let results: VisitorResult[] = [];

  const page = (title: string, main: string) => `<!doctype html><html><head><title>${title}</title>
<script src="https://www.googletagmanager.com/gtag/js?id=G-TEST" async></script></head><body>
<header><nav>
  <a href="/">Home</a> <a href="/pricing">Pricing</a> <a href="/docs">Docs</a> <a href="/secret">Secret area</a>
  <a href="/logout">Log out</a> <a href="/cart?add-to-cart=1">Add to cart</a> <a href="/files/report.pdf">Report</a>
  <a href="/go-away">Partners</a>
</nav></header>
<main>${main}
  <details><summary>How does it work?</summary><p>Like this.</p></details>
  <form method="post" action="/subscribe"><input name="email"><button>Subscribe</button><button type="button" aria-expanded="false">Show more</button></form>
  ${'<p>Lorem ipsum dolor sit amet. </p>'.repeat(120)}
  <a href="/docs">Read the docs</a>
  <button type="button" onclick="fetch('/decoy-accept')">Accept</button>
</main>
<iframe src="http://127.0.0.1:${canaryPort}/frame" width="10" height="10"></iframe>
<script>
  // a cookie banner, a moment after the page loads, until it's accepted
  if (document.cookie.indexOf('consent=yes') < 0) setTimeout(function () {
    var b = document.createElement('div');
    b.id = 'cookie-consent';
    b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;padding:16px;background:#eee';
    b.innerHTML = '<p>We use cookies.</p><a href="/privacy">Settings</a> <button type="button" id="ok">Acceptera alla</button>';
    document.body.appendChild(b);
    document.getElementById('ok').onclick = function () { document.cookie = 'consent=yes; path=/'; fetch('/consent-accepted'); b.remove(); };
  }, 600);
  setTimeout(function () { throw new Error('fixture boom'); }, 300);
  fetch('/api/broken').catch(function () {});
  fetch('http://127.0.0.1:${canaryPort}/fetch').catch(function () {});
  fetch('http://${REBIND}:${canaryPort}/rebind').catch(function () {});
  new Image().src = 'http://localhost:${canaryPort}/img';
  try { new WebSocket('ws://127.0.0.1:${canaryPort}/ws'); } catch (e) {}
  try { navigator.sendBeacon('http://[::1]:${canaryPort}/beacon', 'x'); } catch (e) {}
</script></body></html>`;

  // each visitor's simulated place (lib/demoPlaces.ts), by its browser's time zone
  const ZONES = ['Asia/Tokyo', 'America/Chicago', 'Europe/Stockholm', 'Australia/Sydney', 'America/Sao_Paulo'];
  const shots: Array<{ visitor: string; jpeg: string }> = [];
  let shot = false;
  const claimScreenshot = () => !shot && (shot = true);
  beforeAll(async () => {
    canary = createServer((req, res) => { canaryHits.push(req.url ?? ''); res.end('secret'); });
    canary.on('upgrade', (req, s) => { canaryHits.push(`upgrade ${req.url}`); s.destroy(); });
    canaryPort = await listen(canary);

    site = createServer((req: IncomingMessage, res: ServerResponse) => {
      const path = (req.url ?? '/').split('?')[0];
      siteHits.push({ method: req.method ?? 'GET', path: req.url ?? '/' });
      const html = (s: string) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(s); };
      if (path === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return void res.end('User-agent: *\nDisallow: /secret\n'); }
      if (path === '/api/broken') { res.writeHead(500); return void res.end('{}'); }
      if (path === '/go-away') { res.writeHead(302, { location: `http://127.0.0.1:${canaryPort}/redirected` }); return void res.end(); }
      if (path === '/' || path === '/pricing' || path === '/docs') return html(page(path === '/' ? 'Fixture shop' : path.slice(1), `<h1>${path}</h1>`));
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<title>Not found</title>');
    });
    sitePort = await listen(site);

    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, content-encoding', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
    const sdkDist = resolve(import.meta.dirname, '../../sdk/dist');
    wgo = createServer((req, res) => {
      void (async () => {
        const raw = await body(req);
        if (req.method === 'OPTIONS') { res.writeHead(204, cors); return void res.end(); }
        if (req.url === '/ingest') {
          const buf = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
          batches.push(JSON.parse(buf.toString('utf8')));
          res.writeHead(202, { ...cors, 'content-type': 'application/json' });
          return void res.end('{"accepted":1}');
        }
        if (req.url?.startsWith('/replay/config')) { res.writeHead(200, { ...cors, 'content-type': 'application/json' }); return void res.end('{"on":true,"rate":1}'); }
        if (req.url === '/replay/start') { res.writeHead(200, { ...cors, 'content-type': 'application/json' }); return void res.end('{"ok":true}'); }
        if (req.url === '/sdk/v1/wgo-replay.js') { res.writeHead(200, { ...cors, 'content-type': 'text/javascript' }); return void res.end(readFileSync(resolve(sdkDist, 'wgo-replay.js'))); }
        res.writeHead(404, cors);
        res.end();
      })();
    });
    wgoPort = await listen(wgo);

    // the fixture's names resolve to loopback; only the site and WGO are trusted, so the rebinding name is refused
    proxy = await startProxy({ maxBytes: 50e6, trusted: [`${SITE}:${sitePort}`, `${WGO}:${wgoPort}`], resolve: async (h) => (h.endsWith('.fixture.test') ? ['127.0.0.1'] : []) });
    ({ browser, ua } = await launchDemoBrowser(proxyArgs(proxy.url)));

    const start = new URL(`http://${SITE}:${sitePort}/`);
    const endpoint = new URL(`http://${WGO}:${wgoPort}`);
    const rules = await readRobots(browser, start, endpoint, ua);
    const deadline = Date.now() + 35_000;
    const sdkSource = readFileSync(resolve(sdkDist, 'wgo.js'), 'utf8');
    results = await Promise.all(DEFAULT_VISITORS.map((id, i) => runVisitor(browser, {
      profile: PROFILES[id], startUrl: start.href, sdkSource, baseUa: ua, infoUrl: 'https://wgo-analytics.com/try/',
      allowed: (p) => robotsAllows(rules, p), deadline, rng: rng(1000 + i),
      sdk: { writeKey: 'wk_fixture', endpoint: endpoint.origin, visitor: id, run: 'run-1' },
      timezone: ZONES[i], claimScreenshot, onEvent: (e) => { if (e.type === 'screenshot') shots.push(e); },
    })));
  }, 90_000);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    await proxy?.close();
    for (const s of [site, canary, wgo]) await new Promise<void>((r) => (s ? s.close(() => r()) : r()));
  });

  it('never reaches loopback, whatever the page tries', () => {
    expect(canaryHits).toEqual([]);
    expect(proxy.stats().refused).toBeGreaterThan(0);
  });

  it('never signs out, buys, downloads, submits a form or goes where robots.txt says no', () => {
    const asked = siteHits.map((h) => `${h.method} ${h.path}`);
    expect(asked.filter((h) => /\/(logout|cart|files|secret|subscribe)/.test(h) || h.startsWith('POST'))).toEqual([]);
    expect(asked).toContain('GET /robots.txt');
  });

  it('accepts the cookie banner, once per visitor, and never an "Accept" outside it', () => {
    const asked = siteHits.map((h) => h.path);
    expect(asked.filter((h) => h === '/consent-accepted')).toHaveLength(results.length);
    expect(asked).not.toContain('/decoy-accept');
  });

  it('takes one screenshot of the start page, on the phone, at CSS size', () => {
    expect(shots).toHaveLength(1);
    expect(shots[0].visitor).toBe('mobile');
    const jpeg = Buffer.from(shots[0].jpeg, 'base64');
    expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    // a JPEG's SOF0/SOF2 header: height, then width
    const sof = jpeg.findIndex((b, i) => b === 0xff && (jpeg[i + 1] === 0xc0 || jpeg[i + 1] === 0xc2));
    expect([jpeg.readUInt16BE(sof + 7), jpeg.readUInt16BE(sof + 5)]).toEqual([390, 844]);
    expect(jpeg.length).toBeLessThan(500_000);
  });

  it('browses: every visitor arrives, and some go further', () => {
    for (const r of results) expect(r.pages.length, r.visitor).toBeGreaterThan(0);
    expect(results.reduce((n, r) => n + r.pages.length, 0)).toBeGreaterThan(results.length);
    expect(results.some((r) => r.interactions > 0)).toBe(true);
  });

  it('sends what WGO shows, labelled synthetic, and every batch is accepted', () => {
    for (const r of results) expect(r.delivered.failed, `${r.visitor}: ${JSON.stringify(r.delivered.why)}`).toBe(0);
    expect(batches.length).toBeGreaterThan(0);
    for (const b of batches) expect(b.ctx).toMatchObject({ syn: true, demo: 'run-1' });
    // each visitor's browser runs in its simulated place's time zone (lib/demoPlaces.ts), which ingest locates it by
    for (const b of batches) expect(b.ctx.tz, String(b.ctx.visitor)).toBe(ZONES[DEFAULT_VISITORS.indexOf(b.ctx.visitor as never)]);
    for (const z of ZONES) expect(placeGeo(z), z).not.toBeNull();
    const events = batches.flatMap((b) => b.e);
    const types = new Set(events.map((e) => e.t));
    for (const t of ['pageview', 'click', 'scroll', 'vitals', 'error', 'http_error', 'replay']) expect(types, t).toContain(t);
    expect(events.some((e) => e.t === 'error' && String(e.d?.msg).includes('fixture boom'))).toBe(true);
    expect(events.some((e) => e.t === 'http_error' && e.d?.status === 500)).toBe(true);
    // one session per visitor: nothing from about:blank, and visitors don't share storage
    const visitors = new Set(batches.map((b) => b.ctx.visitor));
    expect(visitors).toEqual(new Set(DEFAULT_VISITORS));
    expect(events.every((e) => e.path !== 'blank' && !String(e.path).startsWith('about'))).toBe(true);
    // the site's own analytics never saw them: their script was answered empty, so it isn't an error either
    expect(events.some((e) => e.t === 'error' && /googletagmanager/.test(JSON.stringify(e.d)))).toBe(false);
  });
});
