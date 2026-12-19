import { createSign } from 'node:crypto';
import { HttpError } from './http';
import { getSecret, getSetting, putSecret, setSetting } from './installSettings';

/**
 * Google APIs for Search Console: access tokens (from an OAuth refresh token or a service account key) and the two
 * Search Console calls WGO makes, listing properties and querying search analytics. Read-only scope.
 */
export const GSC_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/webmasters/v3';

// ---------------------------------------------------------------- the install's Google app (OAuth client)

export interface GoogleApp { clientId: string; clientSecret: string }
const SECRET_NAME = 'google-client-secret';

/** The install's Google OAuth client ("Sign in with Google"); GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET also work (local development). */
export async function googleApp(fresh = false): Promise<GoogleApp | null> {
  const s = await getSetting<{ clientId: string }>('google_app', fresh);
  if (s?.clientId) {
    const secret = await getSecret(SECRET_NAME, fresh);
    if (secret) return { clientId: s.clientId, clientSecret: secret };
  }
  const clientId = process.env.GOOGLE_CLIENT_ID ?? '';
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET ?? '';
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

// Admin pages read fresh: right after a save, the next request may reach a Lambda instance that cached the old value.
export async function googleAppSettings(): Promise<{ clientId: string | null; secretSet: boolean }> {
  const [s, secret] = await Promise.all([getSetting<{ clientId: string }>('google_app', true), getSecret(SECRET_NAME, true)]);
  return { clientId: s?.clientId ?? null, secretSet: !!(s && secret) };
}

const CLIENT_ID = /^[\w-]+\.apps\.googleusercontent\.com$/;

/** Save the install's OAuth client after checking it with Google (a made-up code tells a wrong client from a wrong code). */
export async function saveGoogleApp(body: { clientId?: unknown; clientSecret?: unknown }, by: string): Promise<void> {
  const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
  const given = typeof body.clientSecret === 'string' ? body.clientSecret.trim() : '';
  if (!CLIENT_ID.test(clientId)) throw new HttpError(400, 'That doesn’t look like a Google OAuth client ID (it ends in .apps.googleusercontent.com)');
  const clientSecret = given || (await getSecret(SECRET_NAME)) || '';
  if (clientSecret.length < 10 || /\s/.test(clientSecret)) throw new HttpError(400, 'Paste the OAuth client’s secret too');
  const res = await tokenRequest({ grant_type: 'authorization_code', code: 'wgo-credentials-check', client_id: clientId, client_secret: clientSecret, redirect_uri: 'https://localhost/' });
  if (res.error === 'invalid_client' || res.error === 'unauthorized_client') throw new HttpError(400, 'Google doesn’t accept that client ID and secret. Copy both from the OAuth client in Google Cloud (APIs & Services → Credentials)');
  await putSecret(SECRET_NAME, clientSecret, by, 'Client secret of the WGO Google OAuth client');
  await setSetting('google_app', { clientId }, by);
}

export async function deleteGoogleApp(by: string): Promise<void> {
  await setSetting('google_app', null, by);
  await putSecret(SECRET_NAME, null, by);
}

// ---------------------------------------------------------------- tokens

interface TokenResponse { access_token?: string; refresh_token?: string; id_token?: string; scope?: string; expires_in?: number; error?: string; error_description?: string }

async function tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new HttpError(502, 'Google didn’t answer. Try again');
  }
  return (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as TokenResponse;
}

/** Access was revoked or the credential is no longer valid: the project has to connect again. */
export class GoogleAuthError extends HttpError {
  constructor(message: string) { super(400, message); }
}

export const redirectUrl = (apiDomain: string) => `${/^(localhost|127\.0\.0\.1)(:|$)/.test(apiDomain) ? 'http' : 'https'}://${apiDomain}/google/callback`;

/** "Sign in with Google" asking for `scope` (Search Console by default; Google Ads passes its own). */
export function authorizeUrl(app: GoogleApp, apiDomain: string, state: string, scope = GSC_SCOPE): string {
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.searchParams.set('client_id', app.clientId);
  u.searchParams.set('redirect_uri', redirectUrl(apiDomain));
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', `openid email ${scope}`);
  // a refresh token every time (Google only sends one on the first consent otherwise)
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('prompt', 'consent');
  u.searchParams.set('state', state);
  return u.toString();
}

/** Exchange the callback's code for a refresh token and the account's email (GoogleScopeError: `scope` wasn't granted). */
export async function exchangeCode(app: GoogleApp, code: string, apiDomain: string, scope = GSC_SCOPE): Promise<{ refreshToken: string; email: string }> {
  const res = await tokenRequest({ grant_type: 'authorization_code', code, client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: redirectUrl(apiDomain) });
  if (res.error || !res.access_token) throw new HttpError(502, `Google: ${res.error_description ?? res.error ?? 'no token returned'}`);
  if (!(res.scope ?? '').split(' ').includes(scope)) throw new GoogleScopeError(scope);
  if (!res.refresh_token) throw new HttpError(502, 'Google sent no refresh token. Try again');
  // the ID token comes straight from Google's token endpoint over TLS, so its claims can be read without checking the signature
  let email = '';
  try {
    email = (JSON.parse(Buffer.from((res.id_token ?? '').split('.')[1] ?? '', 'base64url').toString()) as { email?: string }).email ?? '';
  } catch { /* no email: shown as "Google account" */ }
  return { refreshToken: res.refresh_token, email: email || 'Google account' };
}

/** The person unticked the access WGO asked for (Search Console, or Google Ads) on Google's consent screen. */
export class GoogleScopeError extends HttpError {
  constructor(scope = GSC_SCOPE) {
    super(400, scope === GSC_SCOPE ? 'WGO needs to see your Search Console data: tick that box on Google’s consent screen' : 'WGO needs access to your Google Ads account: tick that box on Google’s consent screen');
  }
}

/** A service account's JSON key, as downloaded from Google Cloud. */
export interface ServiceAccountKey { client_email: string; private_key: string; token_uri?: string }

export function parseServiceAccountKey(raw: unknown): ServiceAccountKey {
  let k: Partial<ServiceAccountKey> & { type?: string };
  try {
    k = typeof raw === 'string' ? JSON.parse(raw) : (raw as object);
  } catch {
    throw new HttpError(400, 'That isn’t JSON. Paste the whole key file you downloaded for the service account');
  }
  if (!k || typeof k !== 'object' || k.type !== 'service_account' || typeof k.client_email !== 'string' || typeof k.private_key !== 'string' || !k.private_key.includes('PRIVATE KEY')) {
    throw new HttpError(400, 'That isn’t a service account key. In Google Cloud, open the service account, then Keys → Add key → JSON');
  }
  const tokenUri = typeof k.token_uri === 'string' && /^https:\/\/[\w.-]+\.googleapis\.com\//.test(k.token_uri) ? k.token_uri : TOKEN_URL;
  return { client_email: k.client_email, private_key: k.private_key, token_uri: tokenUri };
}

/** A signed JWT assertion for the service account (RS256). */
export function serviceAccountAssertion(key: ServiceAccountKey, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iss: key.client_email, scope: GSC_SCOPE, aud: key.token_uri ?? TOKEN_URL, iat, exp: iat + 3600 })}`;
  let sig: string;
  try {
    sig = createSign('RSA-SHA256').update(data).sign(key.private_key, 'base64url');
  } catch {
    throw new HttpError(400, 'The key file’s private key can’t be read. Download a new JSON key for the service account');
  }
  return `${data}.${sig}`;
}

export type Credential = { auth: 'oauth'; refreshToken: string } | { auth: 'service_account'; key: ServiceAccountKey };

const tokens = new Map<string, { token: string; exp: number }>();

/** An access token for the credential (cached until shortly before it expires). `cacheKey` is usually the project id. */
export async function accessToken(cred: Credential, cacheKey: string, product = 'Search Console'): Promise<string> {
  const hit = tokens.get(cacheKey);
  if (hit && hit.exp > Date.now()) return hit.token;
  let res: TokenResponse;
  if (cred.auth === 'oauth') {
    const app = await googleApp();
    if (!app) throw new GoogleAuthError('This WGO no longer has a Google app: connect with a service account instead');
    res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: cred.refreshToken, client_id: app.clientId, client_secret: app.clientSecret });
    if (res.error === 'invalid_grant') throw new GoogleAuthError(`Google access was revoked or has expired. Connect ${product} again`);
  } else {
    res = await tokenRequest({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: serviceAccountAssertion(cred.key) });
    if (res.error === 'invalid_grant') throw new GoogleAuthError('Google doesn’t accept the service account key (deleted or disabled?). Add a new key');
  }
  if (res.error === 'invalid_client') throw new GoogleAuthError('Google doesn’t accept WGO’s Google app any more. An admin has to check its client ID and secret');
  if (!res.access_token) throw new HttpError(502, `Google: ${res.error_description ?? res.error ?? 'no access token'}`);
  tokens.set(cacheKey, { token: res.access_token, exp: Date.now() + Math.max(60, (res.expires_in ?? 3600) - 300) * 1000 });
  return res.access_token;
}

export const forgetToken = (cacheKey: string) => tokens.delete(cacheKey);

// ---------------------------------------------------------------- Search Console

async function gsc<T>(token: string, path: string, body?: object): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new HttpError(502, 'Search Console didn’t answer. Try again');
  }
  const json = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; status?: string } };
  if (!res.ok) {
    const msg = json.error?.message ?? `HTTP ${res.status}`;
    if (res.status === 403 && /has not been used|is disabled/i.test(msg)) {
      throw new GoogleAuthError('The Search Console API is off in this Google Cloud project. Turn on “Google Search Console API” there, then try again');
    }
    if (res.status === 403) throw new GoogleAuthError(`Search Console refused access: ${msg}`);
    if (res.status === 401) throw new GoogleAuthError('Google access was revoked or has expired. Connect Search Console again');
    throw new HttpError(502, `Search Console: ${msg}`);
  }
  return json;
}

export interface GscSite { siteUrl: string; permissionLevel: string }

/** The properties the credential can read (unverified ones left out). */
export async function listSites(token: string): Promise<GscSite[]> {
  const r = await gsc<{ siteEntry?: GscSite[] }>(token, '/sites');
  return (r.siteEntry ?? []).filter((s) => s.permissionLevel !== 'siteUnverifiedUser');
}

export interface GscRow { keys?: string[]; clicks: number; impressions: number; ctr: number; position: number }

/**
 * searchAnalytics.query for web search, fresh data included (Search Console's own reports do the same; the last
 * days change until they're final, so the sync fetches them again).
 */
export async function searchAnalytics(token: string, siteUrl: string, q: { startDate: string; endDate: string; dimensions: string[]; rowLimit?: number; startRow?: number }): Promise<GscRow[]> {
  const r = await gsc<{ rows?: GscRow[] }>(token, `/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, {
    ...q, type: 'web', dataState: 'all', rowLimit: q.rowLimit ?? 1000,
  });
  return r.rows ?? [];
}
