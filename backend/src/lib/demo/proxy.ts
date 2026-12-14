import { lookup } from 'node:dns/promises';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, isIP, type AddressInfo, type Socket } from 'node:net';
import { isPublicIp } from '../screenshot';
import { isPublicHost } from '../triggers';

/**
 * The only way out of an Instant Demo's Chromium: a forward proxy on 127.0.0.1 that every connection goes through
 * (Chromium runs with --proxy-server and `<-loopback>`, so not even localhost bypasses it). Request interception in
 * the page can't do this on its own: it never sees WebSockets, and Chromium resolves names itself, after any check
 * made in Node (DNS rebinding). Here, a host is resolved once per run, every address has to be public, and the
 * connection goes to the address that was checked, not to the name. Only ports 80 and 443. The total bytes in
 * both directions are counted, and connections are cut once the run's budget is spent.
 *
 * HTTPS (and wss:) arrive as CONNECT tunnels, so TLS stays between Chromium and the site; plain HTTP arrives as
 * absolute-URL requests and is forwarded.
 *
 * `trusted` host:port pairs skip the address check (the WGO endpoint when it runs on localhost in development, and
 * the fixture site of the tests).
 */

export interface ProxyOptions {
  maxBytes: number;
  maxConnections?: number;
  trusted?: string[]; // "host:port", lower-case
  /** resolves a name (tests) */
  resolve?: (host: string) => Promise<string[]>;
}

export interface DemoProxy {
  url: string; // http://127.0.0.1:<port>
  stats(): { bytes: number; connections: number; refused: number; overBudget: boolean; refusedHosts: string[] };
  close(): Promise<void>;
}

const PORTS = new Set([80, 443]);
const HOP = new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade']);

const defaultResolve = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address);

/** The address to connect to for host:port, or null when it isn't allowed. */
export function addressChecker(o: Pick<ProxyOptions, 'trusted' | 'resolve'>) {
  const trusted = new Set((o.trusted ?? []).map((t) => t.toLowerCase()));
  const resolve = o.resolve ?? defaultResolve;
  const cache = new Map<string, Promise<string | null>>();
  return (host: string, port: number): Promise<string | null> => {
    const bare = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return Promise.resolve(null);
    // trusted: no address check, but still the address the name resolves to now (what Chromium was told is checked)
    if (trusted.has(`${bare}:${port}`)) return isIP(bare) ? Promise.resolve(bare) : resolve(bare).then((as) => as[0] ?? null, () => null);
    if (!PORTS.has(port)) return Promise.resolve(null);
    if (isIP(bare)) return Promise.resolve(isPublicIp(bare) ? bare : null);
    if (!isPublicHost(bare)) return Promise.resolve(null);
    let p = cache.get(bare);
    if (!p) {
      // every address must be public, not just the first: a name with a public and a private address is refused
      p = resolve(bare).then((as) => (as.length && as.every(isPublicIp) ? as[0] : null), () => null);
      cache.set(bare, p);
    }
    return p;
  };
}

/** host and port of a CONNECT target ("example.com:443", "[2001:db8::1]:443"). */
export function parseAuthority(target: string): { host: string; port: number } | null {
  const m = /^(\[[^\]]+\]|[^:[\]/]+):(\d{1,5})$/.exec(target);
  return m ? { host: m[1], port: Number(m[2]) } : null;
}

export async function startProxy(o: ProxyOptions): Promise<DemoProxy> {
  const allowed = addressChecker(o);
  const maxConnections = o.maxConnections ?? 400;
  let bytes = 0, connections = 0, refused = 0, overBudget = false;
  const refusedHosts = new Set<string>();
  const refuse = (what: string) => { refused++; if (refusedHosts.size < 20) refusedHosts.add(what); };
  const open = new Set<Socket>();
  const tracked = new WeakSet<Socket>();

  // a keep-alive socket carries many requests: count it once
  const track = (s: Socket) => {
    if (tracked.has(s)) return;
    tracked.add(s);
    open.add(s);
    s.on('close', () => open.delete(s));
    s.on('data', (d: Buffer) => {
      bytes += d.length;
      if (bytes > o.maxBytes) {
        overBudget = true;
        for (const x of open) x.destroy();
      }
    });
  };
  const admit = () => {
    if (overBudget || connections >= maxConnections) return false;
    connections++;
    return true;
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      let u: URL;
      try {
        u = new URL(req.url ?? '');
      } catch {
        return void res.writeHead(400).end();
      }
      const port = Number(u.port || 80);
      const ip = u.protocol === 'http:' && !u.username && admit() ? await allowed(u.hostname, port) : null;
      if (!ip) {
        refuse(u.host);
        return void res.writeHead(403).end();
      }
      const headers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k)) headers[k] = v;
      headers.host = u.host;
      const up = httpRequest({ host: ip, port, method: req.method, path: u.pathname + u.search, headers, setHost: false, timeout: 20_000 }, (r) => {
        res.writeHead(r.statusCode ?? 502, Object.fromEntries(Object.entries(r.headers).filter(([k]) => !HOP.has(k))));
        r.pipe(res);
      });
      up.on('socket', track);
      up.on('timeout', () => up.destroy());
      up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(up);
    })();
  });

  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    void (async () => {
      const a = parseAuthority(req.url ?? '');
      const ip = a && admit() ? await allowed(a.host, a.port) : null;
      if (!a || !ip) {
        refuse(req.url ?? '');
        client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const up = connect({ host: ip, port: a.port, timeout: 20_000 });
      track(up);
      track(client);
      up.on('connect', () => {
        up.setTimeout(0);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) up.write(head);
        up.pipe(client);
        client.pipe(up);
      });
      const done = () => { up.destroy(); client.destroy(); };
      up.on('timeout', done);
      up.on('error', () => { if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); done(); });
      client.on('error', done);
    })();
  });
  server.on('clientError', (_err, s) => s.destroy());

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    stats: () => ({ bytes, connections, refused, overBudget, refusedHosts: [...refusedHosts] }),
    close: () => new Promise<void>((r) => {
      for (const s of open) s.destroy();
      server.close(() => r());
      server.closeAllConnections?.();
    }),
  };
}

/**
 * Chromium flags that send everything through the proxy: no implicit localhost bypass, no QUIC (it would be UDP,
 * which a proxy doesn't carry), and WebRTC limited to proxied TCP so a page can't reach addresses over UDP. Also no
 * background networking of Chromium's own (update checks, push channel), which has no business in a demo.
 */
export const proxyArgs = (proxyUrl: string) => [
  `--proxy-server=${proxyUrl}`,
  '--proxy-bypass-list=<-loopback>',
  '--disable-quic',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-features=DnsOverHttps',
  '--dns-prefetch-disable',
  '--disable-background-networking',
];
