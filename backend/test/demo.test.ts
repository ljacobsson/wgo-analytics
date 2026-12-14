import { createServer, request, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { DEMO_DROPPED_FLAGS, cleanEnv, demoEndpointAllows, emptyResponse, initScript, isTracker, requestVerdict, userAgentFor } from '../src/lib/demo/browser';
import { chooseLink, pageKey, pickWeighted, rng, safeControl, safeLink, type LinkCandidate, type PageScan } from '../src/lib/demo/explore';
import { DEFAULT_VISITORS, PROFILES } from '../src/lib/demo/profiles';
import { addressChecker, parseAuthority, proxyArgs, startProxy, type DemoProxy } from '../src/lib/demo/proxy';
import { parseRobotsFor, robotsAllows, robotsRules } from '../src/lib/demo/robots';
import { normalizeStartUrl, simulate } from '../src/lib/demo/simulate';
import { isPublicIp } from '../src/lib/screenshot';

const yes = () => true;
const link = (href: string, text = 'Read more', over: Partial<LinkCandidate> = {}): LinkCandidate =>
  ({ i: 0, href, text, region: 'main', visible: true, download: false, newTab: false, ...over });

describe('which links a simulated visitor may follow', () => {
  const here = 'https://shop.example.com/products';
  it('follows ordinary pages of the same site, www or not', () => {
    expect(safeLink(link('https://shop.example.com/pricing'), here, yes)).toBe(true);
    expect(safeLink(link('https://www.shop.example.com/about'), here, yes)).toBe(true);
    expect(safeLink(link('https://shop.example.com/blog?page=2'), here, yes)).toBe(true);
    expect(safeLink(link('https://shop.example.com/blog/post-1'), here, yes)).toBe(true);
    expect(safeLink(link('https://shop.example.com/pricing/pay-as-you-go'), here, yes)).toBe(true);
  });
  it('never leaves the site, changes port or protocol, or carries credentials', () => {
    expect(safeLink(link('https://other.example.org/'), here, yes)).toBe(false);
    expect(safeLink(link('https://shop.example.com:8443/x'), here, yes)).toBe(false);
    expect(safeLink(link('javascript:alert(1)'), here, yes)).toBe(false);
    expect(safeLink(link('mailto:sales@example.com'), here, yes)).toBe(false);
    expect(safeLink(link('tel:+4612345'), here, yes)).toBe(false);
    expect(safeLink(link('https://user:pw@shop.example.com/x'), here, yes)).toBe(false);
  });
  it('never signs in or out, buys, deletes or downloads', () => {
    for (const href of ['/logout', '/account/sign-out', '/login', '/signup', '/wp-login.php', '/cart', '/checkout/step-1', '/wp-admin/', '/api/users', '/downloads/app', '/files/report.pdf', '/setup.exe', '/donate', '/shop/add-to-cart/42']) {
      expect(safeLink(link(`https://shop.example.com${href}`), here, yes), href).toBe(false);
    }
    for (const text of ['Log out', 'Sign in', 'Buy now', 'Add to cart', 'Delete', 'Unsubscribe', 'Download', 'Join the waitlist', 'Start free trial']) {
      expect(safeLink(link('https://shop.example.com/x', text), here, yes), text).toBe(false);
    }
    // GET links that are actions (WooCommerce, CSRF-protected endpoints)
    expect(safeLink(link('https://shop.example.com/products?add-to-cart=42'), here, yes)).toBe(false);
    expect(safeLink(link('https://shop.example.com/x?_wpnonce=abc&action=trash'), here, yes)).toBe(false);
    expect(safeLink(link('https://shop.example.com/x', 'Report', { download: true }), here, yes)).toBe(false);
    expect(safeLink(link('https://shop.example.com/x', 'Docs', { newTab: true }), here, yes)).toBe(false);
  });
  it('skips the page it is on and what robots.txt keeps it out of', () => {
    expect(safeLink(link('https://shop.example.com/products#reviews'), here, yes)).toBe(false);
    expect(safeLink(link('https://shop.example.com/private/x'), here, (p) => !p.startsWith('/private'))).toBe(false);
  });
  it('survives malformed URLs', () => {
    expect(safeLink(link('http://[::1'), here, yes)).toBe(false);
    expect(safeLink(link('not a url'), 'also not a url', yes)).toBe(false);
  });
});

describe('which controls a simulated visitor may open', () => {
  const c = (over: Partial<Parameters<typeof safeControl>[0]>) => ({ i: 0, kind: 'expander' as const, text: 'Show more', visible: true, inForm: false, submit: false, ...over });
  it('opens disclosure widgets', () => {
    expect(safeControl(c({}))).toBe(true);
    expect(safeControl(c({ kind: 'details', text: 'What does it cost?' }))).toBe(true);
    expect(safeControl(c({ kind: 'tab', text: 'Monthly', inForm: true }))).toBe(true);
    expect(safeControl(c({ kind: 'menu', text: 'Menu' }))).toBe(true);
  });
  it('never presses a form button, a submit, or anything that sounds like an action', () => {
    expect(safeControl(c({ inForm: true }))).toBe(false);
    expect(safeControl(c({ submit: true }))).toBe(false);
    expect(safeControl(c({ visible: false }))).toBe(false);
    for (const text of ['Accept all cookies', 'Delete account', 'Subscribe', 'Send', 'Chat with us', 'Get started']) expect(safeControl(c({ text })), text).toBe(false);
  });
});

describe('choosing the next page', () => {
  const scan = (links: LinkCandidate[]): PageScan => ({ href: 'https://example.com/', title: 'Home', height: 3000, viewport: 800, challenge: false, links, controls: [] });
  it('is repeatable with the same seed and spreads over the options', () => {
    const s = scan(['/a', '/b', '/c', '/d'].map((p, i) => ({ ...link(`https://example.com${p}`, `Page ${p}`), i })));
    const picks = (seed: number) => Array.from({ length: 30 }, (_, n) => chooseLink(rng(seed + n), s, { regions: {} }, new Set(), yes)!.href);
    expect(picks(7)).toEqual(picks(7));
    expect(new Set(picks(7)).size).toBe(4);
  });
  it('prefers what the profile looks for, and pages it has not seen', () => {
    const s = scan([link('https://example.com/blog/post-1', 'A story'), link('https://example.com/pricing', 'Pricing')]);
    const counts = { pricing: 0, other: 0 };
    for (let n = 0; n < 200; n++) {
      const l = chooseLink(rng(n), s, PROFILES.customer.taste, new Set(), yes)!;
      if (l.href.endsWith('/pricing')) counts.pricing++; else counts.other++;
    }
    expect(counts.other).toBeGreaterThan(0);
    expect(counts.pricing).toBeGreaterThan(counts.other * 4);
    const seen = new Set([pageKey('https://example.com/pricing')]);
    let fresh = 0;
    for (let n = 0; n < 200; n++) if (!chooseLink(rng(n), s, { regions: {} }, seen, yes)!.href.endsWith('/pricing')) fresh++;
    expect(fresh).toBeGreaterThan(150);
  });
  it('never picks hidden or unsafe links, and gives up when nothing is left', () => {
    const s = scan([link('https://example.com/menu-item', 'Hidden', { visible: false }), link('https://example.com/logout', 'Log out')]);
    expect(chooseLink(rng(1), s, { regions: {} }, new Set(), yes)).toBeNull();
    expect(pickWeighted(rng(1), [{ item: 'x', weight: 0 }])).toBeNull();
  });
  it('has five visitors with sensible ranges', () => {
    expect(DEFAULT_VISITORS).toHaveLength(5);
    for (const id of DEFAULT_VISITORS) {
      const p = PROFILES[id];
      for (const [a, b] of [p.pages, p.dwellMs, p.scrollDepth, p.interactions, p.startDelayMs]) expect(a).toBeLessThanOrEqual(b);
    }
    expect(PROFILES.mobile.device).toBe('mobile');
    expect(PROFILES.impatient.patienceMs).toBeLessThan(PROFILES.explorer.patienceMs);
  });
});

describe('robots.txt', () => {
  const text = `
User-agent: *
Disallow: /private
Allow: /private/press
Disallow: /*.json$

User-agent: Googlebot
Disallow: /

User-agent: WGO-InstantDemo
User-agent: other
Disallow: /shop
`;
  it('uses our own group when there is one, else *', () => {
    const mine = parseRobotsFor(text);
    expect(robotsAllows(mine, '/shop/item')).toBe(false);
    expect(robotsAllows(mine, '/private')).toBe(true); // the * group doesn't apply when ours exists
    const star = parseRobotsFor(text.replace('WGO-InstantDemo', 'SomethingElse'));
    expect(robotsAllows(star, '/private/x')).toBe(false);
    expect(robotsAllows(star, '/private/press/2024')).toBe(true); // longest match wins
    expect(robotsAllows(star, '/data/x.json')).toBe(false);
    expect(robotsAllows(star, '/data/x.json?y')).toBe(true); // $ ends the path
    expect(robotsAllows(star, '/')).toBe(true);
  });
  it('can keep us out entirely, and treats errors as RFC 9309 says', () => {
    expect(robotsAllows(parseRobotsFor('User-agent: wgo-instantdemo\nDisallow: /'), '/')).toBe(false);
    expect(robotsAllows(parseRobotsFor('User-agent: *\nDisallow:'), '/anything')).toBe(true);
    expect(robotsAllows(robotsRules(404, null), '/x')).toBe(true);
    expect(robotsAllows(robotsRules(503, null), '/x')).toBe(false);
    expect(robotsAllows(robotsRules(0, null), '/x')).toBe(false);
  });
  it('reads special characters in patterns literally', () => {
    expect(robotsAllows(parseRobotsFor('User-agent: *\nDisallow: /a.b(c)+$d'), '/aXb')).toBe(true);
    expect(robotsAllows(parseRobotsFor('User-agent: *\nDisallow: /a.b(c)+$d'), '/a.b(c)+$d/e')).toBe(false);
  });
});

describe('addresses the demo may connect to', () => {
  it('refuses private, loopback, link-local, metadata, reserved and multicast IPv4', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '192.0.0.170', '198.18.0.1', '224.0.0.1', '240.0.0.1', '255.255.255.255']) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
    expect(isPublicIp('93.184.215.14')).toBe(true);
  });
  it('refuses IPv6 loopback, ULA (incl. the EC2 metadata address), link-local, multicast and IPv4 in disguise', () => {
    for (const ip of ['::1', '::', 'fd00:ec2::254', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '2001:db8::1']) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
    expect(isPublicIp('2606:4700::6810:84e5')).toBe(true);
  });
  it('resolves a name once, wants every address public, allows only ports 80 and 443', async () => {
    const calls: string[] = [];
    const dns: Record<string, string[]> = { 'ok.example': ['93.184.215.14'], 'mixed.example': ['93.184.215.14', '10.0.0.5'], 'meta.example': ['169.254.169.254'] };
    const check = addressChecker({ resolve: async (h) => { calls.push(h); return dns[h] ?? []; } });
    expect(await check('ok.example', 443)).toBe('93.184.215.14');
    expect(await check('OK.example.', 80)).toBe('93.184.215.14');
    expect(calls).toEqual(['ok.example']); // cached: the second answer can't be a different (private) one
    expect(await check('mixed.example', 443)).toBeNull();
    expect(await check('meta.example', 443)).toBeNull();
    expect(await check('unknown.example', 443)).toBeNull();
    expect(await check('ok.example', 9001)).toBeNull(); // the Lambda runtime API's port
    expect(await check('ok.example', 22)).toBeNull();
    expect(await check('localhost', 443)).toBeNull();
    expect(await check('intranet', 443)).toBeNull();
    expect(await check('db.internal', 443)).toBeNull();
    expect(await check('[::1]', 443)).toBeNull();
    expect(await check('127.0.0.1', 80)).toBeNull();
  });
  it('lets a trusted host:port through, at the address it resolves to', async () => {
    const check = addressChecker({ trusted: ['localhost:8787'], resolve: async () => ['127.0.0.1'] });
    expect(await check('localhost', 8787)).toBe('127.0.0.1');
    expect(await check('localhost', 8788)).toBeNull();
  });
  it('parses CONNECT targets', () => {
    expect(parseAuthority('example.com:443')).toEqual({ host: 'example.com', port: 443 });
    expect(parseAuthority('[2001:db8::1]:443')).toEqual({ host: '[2001:db8::1]', port: 443 });
    expect(parseAuthority('example.com')).toBeNull();
    expect(parseAuthority('a/b:443')).toBeNull();
  });
  it('turns off what would bypass the proxy', () => {
    const args = proxyArgs('http://127.0.0.1:1234');
    expect(args).toContain('--proxy-server=http://127.0.0.1:1234');
    expect(args).toContain('--proxy-bypass-list=<-loopback>');
    expect(args).toContain('--disable-quic');
    expect(args.some((a) => a.startsWith('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'))).toBe(true);
  });
});

describe('the proxy', () => {
  let proxy: DemoProxy | null = null;
  let canary: Server | null = null;
  let hits = 0;
  afterEach(async () => {
    await proxy?.close();
    await new Promise<void>((r) => (canary ? canary.close(() => r()) : r()));
    proxy = canary = null;
    hits = 0;
  });
  const startCanary = async () => {
    canary = createServer((_q, s) => { hits++; s.end('secret'); });
    await new Promise<void>((r) => canary!.listen(0, '127.0.0.1', r));
    return (canary.address() as AddressInfo).port;
  };
  const proxyPort = () => Number(new URL(proxy!.url).port);
  const connectVia = (target: string) => new Promise<string>((resolve) => {
    const s = connect(proxyPort(), '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.once('data', (d) => { resolve(d.toString().split('\r\n')[0]); s.destroy(); });
    s.on('error', () => resolve('error'));
  });
  const getVia = (url: string) => new Promise<number>((resolve) => {
    request({ host: '127.0.0.1', port: proxyPort(), path: url, headers: { host: new URL(url).host } }, (r) => { r.resume(); resolve(r.statusCode ?? 0); })
      .on('error', () => resolve(0)).end();
  });

  it('refuses tunnels and requests to loopback, by address or by a name that resolves there', async () => {
    const port = await startCanary();
    proxy = await startProxy({ maxBytes: 1e6, resolve: async (h) => (h === 'rebind.example' ? ['127.0.0.1'] : []) });
    expect(await connectVia(`127.0.0.1:${port}`)).toBe('HTTP/1.1 403 Forbidden');
    expect(await connectVia(`localhost:${port}`)).toBe('HTTP/1.1 403 Forbidden');
    expect(await connectVia('rebind.example:443')).toBe('HTTP/1.1 403 Forbidden');
    expect(await connectVia('169.254.169.254:80')).toBe('HTTP/1.1 403 Forbidden');
    expect(await getVia(`http://127.0.0.1:${port}/`)).toBe(403);
    expect(await getVia('http://rebind.example/')).toBe(403);
    expect(hits).toBe(0);
    expect(proxy.stats().refused).toBe(6);
  });
  it('forwards to a trusted target and cuts connections over the byte budget', async () => {
    const port = await startCanary();
    proxy = await startProxy({ maxBytes: 1e6, trusted: [`site.test:${port}`], resolve: async () => ['127.0.0.1'] });
    expect(await getVia(`http://site.test:${port}/`)).toBe(200);
    expect(await connectVia(`site.test:${port}`)).toBe('HTTP/1.1 200 Connection Established');
    expect(hits).toBe(1);
    await proxy.close();

    canary!.removeAllListeners('request');
    canary!.on('request', (_q, s) => s.end('x'.repeat(50_000)));
    proxy = await startProxy({ maxBytes: 10_000, trusted: [`site.test:${port}`], resolve: async () => ['127.0.0.1'] });
    await getVia(`http://site.test:${port}/big`);
    expect(proxy.stats().overBudget).toBe(true);
    expect(await getVia(`http://site.test:${port}/next`)).toBe(403);
  });
});

describe('what a visitor page may request', () => {
  const ep = new URL('https://wgo.example.net');
  const v = (url: string, over: Partial<{ method: string; resourceType: string; topNavigation: boolean }> = {}) =>
    requestVerdict({ url, method: 'GET', resourceType: 'script', topNavigation: false, ...over }, 'shop.example.com', ep);
  it('lets the site load its pages and resources', () => {
    expect(v('https://shop.example.com/', { topNavigation: true, resourceType: 'document' })).toBe('continue');
    expect(v('https://cdn.other.net/app.js')).toBe('continue');
    expect(v('data:image/png;base64,AAAA')).toBe('continue');
  });
  it('keeps navigations on the site, and GETs', () => {
    expect(v('https://evil.example.org/', { topNavigation: true })).toBe('abort');
    expect(v('https://shop.example.com/form', { topNavigation: true, method: 'POST' })).toBe('abort');
    expect(v('file:///etc/passwd', { topNavigation: true })).toBe('abort');
    expect(v('chrome://settings', { topNavigation: true })).toBe('abort');
    expect(v('https://user:pw@shop.example.com/')).toBe('abort');
  });
  it('keeps our visitors out of the site\'s own analytics and error tracking', () => {
    expect(v('https://www.google-analytics.com/g/collect?v=2')).toBe('empty');
    expect(v('https://www.googletagmanager.com/gtag/js?id=G-1')).toBe('empty');
    expect(v('https://o1.ingest.sentry.io/api/1/envelope/')).toBe('empty');
    expect(v('https://plausible.io/api/event')).toBe('empty');
    expect(v('https://shop.example.com/matomo.php?idsite=1')).toBe('empty');
    expect(v('https://wgo.someone-else.com/sdk/v1/wgo.js')).toBe('empty'); // the site's own WGO
    expect(v('https://wgo.someone-else.com/ingest', { method: 'POST' })).toBe('empty');
    expect(isTracker(new URL('https://shop.example.com/assets/app.js'))).toBe(false);
  });
  it('allows only the SDK\'s calls to our endpoint, and never media', () => {
    expect(v('https://wgo.example.net/ingest', { method: 'POST' })).toBe('continue');
    expect(v('https://wgo.example.net/ingest', { method: 'OPTIONS' })).toBe('continue');
    expect(v('https://wgo.example.net/replay/config?k=wk_x')).toBe('continue');
    expect(v('https://wgo.example.net/sdk/v1/wgo-replay.js')).toBe('continue');
    expect(v('https://wgo.example.net/api/projects')).toBe('abort');
    expect(v('https://wgo.example.net/ingest')).toBe('abort');
    expect(demoEndpointAllows(new URL('https://wgo.example.net/kiosk/v1/state'), 'GET')).toBe(false);
    expect(v('https://cdn.other.net/film.mp4', { resourceType: 'media' })).toBe('abort');
  });
});

describe('the browser and the injected SDK', () => {
  it('gives Chromium no credentials', () => {
    const env = cleanEnv({ PATH: '/usr/bin', AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 's', AWS_SESSION_TOKEN: 't', AWS_LAMBDA_RUNTIME_API: '127.0.0.1:9001', DSQL_ENDPOINT: 'x', DATABASE_URL: 'postgres://', LD_LIBRARY_PATH: '/tmp/al2023/lib' });
    expect(env).toEqual({ PATH: '/usr/bin', LD_LIBRARY_PATH: '/tmp/al2023/lib', HOME: '/tmp' });
  });
  it('says who it is in the user agent', () => {
    const desktop = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.7000.0 Safari/537.36';
    expect(userAgentFor(desktop, 'desktop', 'https://wgo-analytics.com/try/')).toBe(`${desktop} WGO-InstantDemo/1.0 (+https://wgo-analytics.com/try/)`);
    expect(userAgentFor(desktop, 'mobile', 'https://x.test/')).toMatch(/Android .* Chrome\/153\.0\.7000\.0 Mobile Safari\/537\.36 WGO-InstantDemo\/1\.0/);
  });
  it('injects the SDK in the top frame of http(s) pages only, labelled synthetic', () => {
    const s = initScript('var WGO = { setContext: function (c) { window.__ctx = c } };', { writeKey: 'wk_x', endpoint: 'https://wgo.example.net', visitor: 'explorer', run: 'r1' });
    const run = (top: boolean, protocol: string) => {
      const win: Record<string, unknown> = { addEventListener: () => {} };
      win.top = top ? win : {};
      new Function('window', 'location', s)(win, { protocol });
      return win;
    };
    const w = run(true, 'https:');
    expect(w.WGOConfig).toMatchObject({ writeKey: 'wk_x', endpoint: 'https://wgo.example.net', tracePropagation: false, compress: false, surveys: false });
    expect(w.__ctx).toEqual({ syn: true, visitor: 'explorer', demo: 'r1' });
    expect(run(false, 'https:').WGOConfig).toBeUndefined();
    expect(run(true, 'about:').WGOConfig).toBeUndefined();
  });
});

describe('starting a simulation', () => {
  it('accepts public http(s) URLs and normalizes them', () => {
    expect(normalizeStartUrl('example.com')?.href).toBe('https://example.com/');
    expect(normalizeStartUrl(' https://example.com/pricing#plans ')?.href).toBe('https://example.com/pricing');
    expect(normalizeStartUrl('http://example.com:80/')?.href).toBe('http://example.com/');
  });
  it('refuses other schemes, ports, credentials and single-label hosts', () => {
    for (const u of ['ftp://example.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'https://example.com:8080/', 'https://a:b@example.com/', 'http://intranet/', 'data:text/html,hi']) {
      expect(normalizeStartUrl(u), u).toBeNull();
    }
  });
  it('never launches a browser for a private or unresolvable address', async () => {
    let launched = false;
    const launch = async () => { launched = true; throw new Error('should not launch'); };
    for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://10.0.0.1/', 'https://localhost/', 'https://nonexistent.invalid/']) {
      const r = await simulate({ url, writeKey: 'wk_x', endpoint: 'https://wgo.example.net', run: 'r', infoUrl: 'https://x.test/', sdkSource: '', launch });
      expect(['unreachable', 'invalid-url'], url).toContain(r.outcome);
    }
    expect(launched).toBe(false);
  });
});

describe('requests we answer empty', () => {
  const req = (type: string, headers: Record<string, string> = {}, frameUrl = 'https://shop.example.com/products') =>
    ({ resourceType: () => type, method: () => 'POST', headers: () => headers, frame: () => ({ parentFrame: () => null, url: () => frameUrl }) });
  it('succeed for the page, CORS included, so a blocked analytics call never shows as a failed request', () => {
    const r = emptyResponse(req('fetch', { origin: 'https://shop.example.com', 'access-control-request-headers': 'content-type,x-gtm' }));
    expect(r).toMatchObject({ status: 204, body: '' });
    expect(r.headers).toMatchObject({ 'access-control-allow-origin': 'https://shop.example.com', 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'content-type,x-gtm' });
  });
  it('take the page origin when the request has none, and are an empty script for scripts', () => {
    expect(emptyResponse(req('xhr')).headers['access-control-allow-origin']).toBe('https://shop.example.com');
    expect(emptyResponse(req('script'))).toMatchObject({ status: 200, contentType: 'text/javascript' });
    expect(emptyResponse(req('fetch', {}, 'about:blank')).headers).toEqual({});
  });
});

describe('the demo browser on Lambda', () => {
  it('runs without the layer flags that crash a second context or turn off CORS', () => {
    // --single-process: Target.createTarget fails ("Target closed") as soon as a visit opens its own context
    expect(DEMO_DROPPED_FLAGS).toEqual(expect.arrayContaining(['--single-process', '--disable-web-security', '--allow-running-insecure-content']));
  });
});
