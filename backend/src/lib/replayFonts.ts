import { HttpError } from './http';
import { publicAddress } from './screenshot';

/**
 * GET /replay/font?u=<font URL>: a recorded site's web font, for the recording player.
 *
 * The player shows a snapshot in an iframe on the dashboard's origin, and browsers always load web fonts with CORS.
 * Most sites serve their own fonts without Access-Control-Allow-Origin (Next.js' /_next/static/media/*.woff2, say),
 * so the replay fell back to another font. The player points the snapshot's @font-face URLs here instead, and this
 * answers with the font and `Access-Control-Allow-Origin: *`.
 *
 * No auth (a stylesheet can't send any), so this mustn't become a general proxy: only http(s) on the default ports,
 * every hop of a redirect to public addresses only, no cookies or Referer sent, at most MAX_FONT_BYTES, and only
 * bytes that are a font (WOFF2, WOFF, OpenType/TrueType or a collection, by their signature) are passed on.
 * Fonts at a URL don't change (the names are usually content hashes), so CloudFront and browsers keep them a day.
 */

export const MAX_FONT_BYTES = 2 * 1024 * 1024;
const FETCH_MS = 8_000, MAX_REDIRECTS = 3;

/** Seam for tests: whether a host may be fetched, and on which ports. */
export const fontSeam = {
  publicHost: (host: string) => publicAddress(host, new Map()),
  ports: new Set(['', '80', '443']),
  fetch: (url: URL, init: RequestInit) => fetch(url, init),
};

/** The font's MIME type from its first bytes, or null when they aren't a font's. */
export function fontType(b: Uint8Array): string | null {
  if (b.length < 4) return null;
  const tag = String.fromCharCode(b[0], b[1], b[2], b[3]);
  if (tag === 'wOF2') return 'font/woff2';
  if (tag === 'wOFF') return 'font/woff';
  if (tag === 'OTTO') return 'font/otf';
  if (tag === 'ttcf') return 'font/collection';
  if (tag === 'true' || (b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0)) return 'font/ttf';
  return null;
}

export async function fetchFont(raw: string | undefined): Promise<{ bytes: Buffer; type: string }> {
  let url: URL;
  try { url = new URL(raw ?? ''); } catch { throw new HttpError(400, 'u must be a font URL'); }
  const signal = AbortSignal.timeout(FETCH_MS);
  for (let hop = 0; ; hop++) {
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || !fontSeam.ports.has(url.port)) {
      throw new HttpError(400, 'Only http(s) URLs on the default port');
    }
    if (!(await fontSeam.publicHost(url.hostname))) throw new HttpError(403, 'Not a public address');
    let res: Response;
    try {
      res = await fontSeam.fetch(url, {
        redirect: 'manual', signal, credentials: 'omit', referrerPolicy: 'no-referrer',
        headers: { 'user-agent': 'WGO-replay/1.0', accept: 'font/woff2,font/woff,font/*;q=0.9,*/*;q=0.1' },
      });
    } catch {
      throw new HttpError(502, 'The font’s server didn’t answer');
    }
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      if (hop >= MAX_REDIRECTS) throw new HttpError(502, 'Too many redirects');
      url = new URL(location, url);
      continue;
    }
    if (!res.ok || !res.body) throw new HttpError(502, `The font’s server answered ${res.status}`);
    if (Number(res.headers.get('content-length') ?? 0) > MAX_FONT_BYTES) throw new HttpError(413, 'Font too large');
    const chunks: Uint8Array[] = [];
    let n = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > MAX_FONT_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, 'Font too large');
      }
      // check the signature as soon as it has arrived: no point downloading the rest of something else
      if (chunks.length === 0 && value.length >= 4 && !fontType(value)) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(415, 'Not a font');
      }
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    const type = fontType(bytes);
    if (!type) throw new HttpError(415, 'Not a font');
    return { bytes, type };
  }
}
