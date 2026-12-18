/** Redirect URIs of MCP clients: which ones registration accepts, and matching one against a client's. */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Whether `uri` goes back to this computer (http on a loopback host). */
export const isLoopback = (uri: string): boolean => {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && LOOPBACK.has(u.hostname);
  } catch {
    return false;
  }
};
export const MAX_REDIRECT_URIS = 10;

/**
 * Why a redirect URI isn't accepted, or null. A sign-in goes back to it with the authorization code, so: https, http
 * only on this computer (loopback, what desktop and CLI clients use), or an app's own scheme (cursor://, vscode://).
 * Never javascript:, data: or file:, and no fragment (RFC 6749 3.1.2).
 */
export function redirectUriProblem(uri: unknown): string | null {
  if (typeof uri !== 'string' || !uri || uri.length > 1024) return 'must be a URL of at most 1024 characters';
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return 'is not a URL';
  }
  if (u.hash || uri.includes('#')) return 'must not have a fragment';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:') return LOOPBACK.has(u.hostname) ? null : 'must use https (http only for localhost)';
  if (['javascript:', 'data:', 'file:', 'blob:', 'vbscript:', 'about:', 'ws:', 'wss:', 'ftp:'].includes(u.protocol)) return `can't use ${u.protocol}`;
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) ? null : 'has an unsupported scheme';
}

/** Whether `uri` is one of a client's registered redirect URIs. On loopback hosts any port matches (RFC 8252 7.3, as Cognito does). */
export function redirectMatches(uri: string, registered: string[]): boolean {
  if (registered.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' || !LOOPBACK.has(u.hostname)) return false;
  const portless = (x: URL) => `${x.protocol}//${x.hostname}${x.pathname}${x.search}`;
  return registered.some((r) => {
    try {
      return portless(new URL(r)) === portless(u);
    } catch {
      return false;
    }
  });
}
