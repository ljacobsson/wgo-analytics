import { afterEach, describe, expect, it } from 'vitest';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { fetchFont, fontSeam, fontType, MAX_FONT_BYTES } from '../src/lib/replayFonts';
import { handler } from '../src/handlers/replay';

const WOFF2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]); // "wOF2…"
const orig = { ...fontSeam };
afterEach(() => Object.assign(fontSeam, orig));

/** answers are looked up by URL; every host is public unless listed in `private` */
function serve(routes: Record<string, () => Response>, priv: string[] = []) {
  const seen: string[] = [];
  fontSeam.publicHost = async (h) => !priv.includes(h);
  fontSeam.fetch = async (url) => {
    seen.push(url.href);
    const r = routes[url.href];
    return r ? r() : new Response('nope', { status: 404 });
  };
  return seen;
}

const get = (u: string) => handler({ rawPath: '/replay/font', requestContext: { http: { method: 'GET' } }, queryStringParameters: { u } } as unknown as APIGatewayProxyEventV2) as Promise<APIGatewayProxyStructuredResultV2>;

describe('fontType', () => {
  it('knows fonts by their signature', () => {
    const b = (s: string) => new TextEncoder().encode(s);
    expect(fontType(b('wOF2xxxx'))).toBe('font/woff2');
    expect(fontType(b('wOFFxxxx'))).toBe('font/woff');
    expect(fontType(b('OTTOxxxx'))).toBe('font/otf');
    expect(fontType(b('ttcfxxxx'))).toBe('font/collection');
    expect(fontType(new Uint8Array([0, 1, 0, 0, 9]))).toBe('font/ttf');
    expect(fontType(b('<!DOCTYPE html>'))).toBeNull();
    expect(fontType(b('{"a":1}'))).toBeNull();
  });
});

describe('fetchFont', () => {
  it('passes a font on, with CORS and a long cache lifetime', async () => {
    serve({ 'https://site.test/_next/static/media/a.woff2': () => new Response(WOFF2) });
    const r = await get('https://site.test/_next/static/media/a.woff2');
    expect(r.statusCode).toBe(200);
    expect(r.isBase64Encoded).toBe(true);
    expect(Buffer.from(r.body!, 'base64')).toEqual(Buffer.from(WOFF2));
    expect(r.headers).toMatchObject({ 'content-type': 'font/woff2', 'access-control-allow-origin': '*' });
    expect(String(r.headers!['cache-control'])).toContain('max-age=86400');
  });

  it('refuses what isn’t a font, so it can’t proxy pages or APIs', async () => {
    serve({ 'https://site.test/page': () => new Response('<html>secret</html>', { headers: { 'content-type': 'font/woff2' } }) });
    const r = await get('https://site.test/page');
    expect(r.statusCode).toBe(415);
    expect(r.body).not.toContain('secret');
    expect(r.headers).toMatchObject({ 'access-control-allow-origin': '*' });
  });

  it('refuses private addresses, also behind a redirect', async () => {
    const seen = serve({
      'https://site.test/f.woff2': () => new Response(null, { status: 302, headers: { location: 'http://metadata.internal/latest' } }),
    }, ['metadata.internal', '169.254.169.254']);
    await expect(fetchFont('https://site.test/f.woff2')).rejects.toMatchObject({ status: 403 });
    await expect(fetchFont('http://169.254.169.254/f.woff2')).rejects.toMatchObject({ status: 403 });
    expect(seen).toEqual(['https://site.test/f.woff2']);
  });

  it('follows a few redirects to a public host', async () => {
    serve({
      'https://site.test/f.woff2': () => new Response(null, { status: 301, headers: { location: 'https://cdn.site.test/f.woff2' } }),
      'https://cdn.site.test/f.woff2': () => new Response(WOFF2),
    });
    expect((await fetchFont('https://site.test/f.woff2')).type).toBe('font/woff2');
  });

  it('refuses other schemes, ports, credentials and missing URLs', async () => {
    serve({});
    for (const u of ['file:///etc/passwd', 'https://site.test:8443/f.woff2', 'https://u:p@site.test/f.woff2', 'ftp://site.test/f', undefined]) {
      await expect(fetchFont(u)).rejects.toMatchObject({ status: 400 });
    }
  });

  it('refuses a font larger than the limit', async () => {
    const big = new Uint8Array(MAX_FONT_BYTES + 10);
    big.set(WOFF2);
    serve({ 'https://site.test/big.woff2': () => new Response(big) });
    await expect(fetchFont('https://site.test/big.woff2')).rejects.toMatchObject({ status: 413 });
  });

  it('says so when the site answers with an error', async () => {
    serve({});
    const r = await get('https://site.test/missing.woff2');
    expect(r.statusCode).toBe(502);
    expect(String(r.headers!['cache-control'])).toContain('max-age=300');
  });
});

