import {
  bearerAuthChallengeResponse, buildOAuthProtectedResourceMetadata, createMcpHandler, getOAuthProtectedResourceMetadataUrl,
  localhostAllowedOrigins, OAuthError, OAuthErrorCode, oauthMetadataResponse, originValidationResponse, verifyBearerToken,
  type AuthInfo, type AuthMetadataOptions, type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { allowlistMessage, emailAllowed } from '../allowlist';
import { FULL_ACCESS, type McpAccess } from './access';
import { MAX_REDIRECT_URIS, redirectUriProblem } from './redirects';
import { buildMcpServer } from './tools';

/**
 * WGO's MCP endpoint as a web-standard fetch handler, shared by the Lambda (handlers/mcp.ts) and the local
 * dev server. Routes:
 *
 *   POST /mcp                                        Streamable HTTP, stateless (2026-07-28 + 2025-era clients)
 *   GET  /.well-known/oauth-protected-resource[/mcp] RFC 9728: the resource (= the /mcp URL) and its authorization server
 *   GET  /.well-known/oauth-authorization-server     RFC 8414 metadata describing Cognito's OAuth endpoints
 *   POST /mcp/register                               RFC 7591 registration, done for the client with Cognito DCR (see registerClient)
 *   GET  /mcp/authorize                              the authorization endpoint: opens the dashboard's consent page
 *
 * Authorization is Cognito's MCP auth, with WGO in front of it where Cognito has no safeguards:
 * - registration: Cognito's open registration is off. Clients register here, and WGO registers them with an initial
 *   access token only it has (authenticated DCR), after checking their redirect URIs and how many registered lately;
 * - consent: the authorization endpoint is the dashboard's consent page (#/connect), which names the client and where
 *   it sends the sign-in, and records the person's approval before passing them on to Cognito managed login;
 * - every request: the token must be bound to this server's URL (RFC 8707 resource indicator, the token's `aud`)
 *   with the read scope, and its user must have approved its client (resolveAccess). A token from a sign-in that
 *   skipped the consent page gets 401, which makes the client sign in again through it.
 */

export const MCP_PATH = '/mcp';
export const REGISTER_PATH = '/mcp/register';
export const AUTHORIZE_PATH = '/mcp/authorize';
/** The dashboard's consent page (dashboard/src/pages/Connect.tsx), hash-routed. */
export const CONSENT_PATH = '/#/connect';

/** Cognito's authenticated registration, done for the client (handlers/mcp.ts wires it to Cognito and the database). */
export interface McpRegistration {
  /** An initial access token (client credentials with aws.cognito/dcr/register). `fresh`: not a cached one. */
  initialAccessToken(fresh?: boolean): Promise<string>;
  /** False when `ip` (or everyone together) registered too many clients lately. */
  allow(ip: string): Promise<boolean>;
  /** After Cognito registered a client: remember it, and limit it to the OAuth flow. */
  registered(client: { clientId: string; name: string | null; redirectUris: string[] }): Promise<void>;
}

export interface McpAuthConfig {
  /** Cognito user pool domain, e.g. `wgo-1a2b3c4d.auth.eu-west-1.amazoncognito.com` (managed login). */
  cognitoDomain: string;
  /** `https://cognito-idp.{region}.amazonaws.com/{userPoolId}`: where the signing keys live. */
  cognitoIssuer: string;
  /** Verifies a Cognito access token and returns its claims as AuthInfo (resource = the token's `aud`). */
  verifier: OAuthTokenVerifier;
  /** Maps a verified token to the WGO user's email (Cognito access tokens carry no email claim). */
  resolveEmail: (auth: AuthInfo) => Promise<string | null>;
  /** What `email` approved the token's client for on the consent page; null: never approved (401). */
  resolveAccess: (auth: AuthInfo, email: string) => Promise<McpAccess | null>;
  registration: McpRegistration;
}

export interface McpFetchOptions {
  /** Public origin clients use, e.g. `https://wgo.example.com` (no trailing slash). */
  publicOrigin: string;
  /** `null` = local development: no OAuth, every request acts as `devEmail`. */
  auth: McpAuthConfig | null;
  devEmail?: string;
  /** The caller's IP address, for rate-limiting registrations. */
  clientIp?: string;
}

/** The OAuth scope for read access: `<resource URL>/read`, the format Cognito gives resource server scopes. */
export const readScope = (resourceUrl: string) => `${resourceUrl}/read`;

const handler = createMcpHandler(
  (ctx) => {
    const email = ctx.authInfo?.extra?.email;
    if (typeof email !== 'string' || !email) throw new Error('MCP request without a resolved user');
    const { origin, ingestOrigin, access } = ctx.authInfo?.extra ?? {};
    if (!access) throw new Error('MCP request without resolved access');
    return buildMcpServer(email, typeof origin === 'string' ? origin : undefined, typeof ingestOrigin === 'string' ? ingestOrigin : undefined, access as McpAccess);
  },
  { responseMode: 'json', keepAliveMs: 0, maxRequestBodySize: 256 * 1024, onerror: (err) => console.warn('mcp:', err.message) },
);

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function authMetadata(publicOrigin: string, auth: McpAuthConfig): AuthMetadataOptions {
  const resourceUrl = `${publicOrigin}${MCP_PATH}`;
  const as = `https://${auth.cognitoDomain}`;
  return {
    resourceServerUrl: new URL(resourceUrl),
    resourceName: 'WGO analytics',
    scopesSupported: [readScope(resourceUrl)],
    // Cognito publishes OIDC discovery under its issuer but no RFC 8414 document, and its tokens are
    // issued from a different host than the one users sign in on. We describe Cognito's endpoints here
    // so every MCP client (including ones that only try RFC 8414) finds them; clients never validate the
    // access token's `iss`, and this server checks it against Cognito directly.
    oauthMetadata: {
      issuer: publicOrigin,
      // ours, not Cognito's: the consent page, which passes the person on to Cognito's once they approve the client
      authorization_endpoint: `${publicOrigin}${AUTHORIZE_PATH}`,
      token_endpoint: `${as}/oauth2/token`,
      // ours, not Cognito's: registerClient registers the client with an initial access token, and with the read scope
      registration_endpoint: `${publicOrigin}${REGISTER_PATH}`,
      revocation_endpoint: `${as}/oauth2/revoke`,
      jwks_uri: `${auth.cognitoIssuer}/.well-known/jwks.json`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
      scopes_supported: [readScope(resourceUrl), 'openid', 'email', 'profile'],
    },
  };
}

/** Scopes every registered client may request: the read scope plus the OIDC ones in scopesSupported. */
const registeredScopes = (resourceUrl: string) => [readScope(resourceUrl), 'openid', 'email', 'profile'];

const regError = (status: number, error: string, description: string, headers: Record<string, string> = {}) =>
  jsonResponse(status, { error, error_description: description }, { 'cache-control': 'no-store', ...headers });

/**
 * Dynamic client registration (RFC 7591). Cognito's open registration is off: WGO registers the client with Cognito's
 * /oauth2/register using an initial access token only it holds, after checking the redirect URIs and the rate.
 * Cognito gives a client that registers without a `scope` only `openid`, so its later authorization request for the
 * read scope fails with invalid_scope. ChatGPT registers that way (Claude sends a scope). The scopes we advertise are
 * added to every registration. The client still gets only the scopes it asks for when it authorizes.
 */
async function registerClient(request: Request, publicOrigin: string, auth: McpAuthConfig, clientIp: string): Promise<Response> {
  const text = await request.text();
  if (text.length > 64 * 1024) return regError(413, 'invalid_client_metadata', 'Request too large');
  let metadata: unknown;
  try {
    metadata = JSON.parse(text);
  } catch {
    return regError(400, 'invalid_client_metadata', 'Body must be JSON client metadata');
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return regError(400, 'invalid_client_metadata', 'Body must be a JSON object');
  const meta = metadata as Record<string, unknown>;
  const uris = meta.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > MAX_REDIRECT_URIS) {
    return regError(400, 'invalid_redirect_uri', `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URLs`);
  }
  for (const uri of uris) {
    const problem = redirectUriProblem(uri);
    if (problem) return regError(400, 'invalid_redirect_uri', `Redirect URI ${String(uri).slice(0, 200)} ${problem}`);
  }
  if (!(await auth.registration.allow(clientIp))) {
    return regError(429, 'temporarily_unavailable', 'Too many registrations. Try again in an hour', { 'retry-after': '3600' });
  }
  const requested = typeof meta.scope === 'string' ? meta.scope.split(' ').filter(Boolean) : [];
  const scope = [...new Set([...requested, ...registeredScopes(`${publicOrigin}${MCP_PATH}`)])].join(' ');
  const body = JSON.stringify({ ...meta, scope });

  const send = async (fresh: boolean) => fetch(`https://${auth.cognitoDomain}/oauth2/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${await auth.registration.initialAccessToken(fresh)}` },
    body,
  });
  let res = await send(false);
  // the cached initial access token expired (or the registrar client was replaced): once more with a new one
  if (res.status === 401) res = await send(true);
  const out = await res.text();
  if (res.status === 201) {
    const client = JSON.parse(out) as { client_id: string; client_name?: string; redirect_uris?: string[] };
    await auth.registration.registered({ clientId: client.client_id, name: client.client_name ?? null, redirectUris: client.redirect_uris ?? (uris as string[]) });
  } else if (res.status === 401) {
    console.error('mcp: Cognito refused the initial access token', out.slice(0, 300));
    return regError(503, 'temporarily_unavailable', 'Registration is not available right now');
  }
  // only the body and status: Cognito also sets an XSRF cookie for its own host
  return new Response(out, {
    status: res.status,
    headers: { 'content-type': res.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' },
  });
}

export async function mcpFetch(request: Request, opts: McpFetchOptions): Promise<Response> {
  const url = new URL(request.url);
  const { auth, publicOrigin } = opts;

  if (url.pathname.startsWith('/.well-known/')) {
    if (!auth) return jsonResponse(404, { error: 'Not found (no OAuth in local development)' });
    const meta = authMetadata(publicOrigin, auth);
    // RFC 9728 path-aware location (/.well-known/oauth-protected-resource/mcp) and the AS document
    const doc = oauthMetadataResponse(request, meta);
    if (doc) return doc;
    // root location, which clients try after the path-aware one
    if (url.pathname === '/.well-known/oauth-protected-resource' && request.method === 'GET') {
      return jsonResponse(200, buildOAuthProtectedResourceMetadata(meta), { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' });
    }
    return jsonResponse(404, { error: 'Not found' });
  }

  if (url.pathname === REGISTER_PATH) {
    if (!auth) return jsonResponse(404, { error: 'Not found (no OAuth in local development)' });
    if (request.method !== 'POST') return jsonResponse(405, { error: 'Method not allowed' }, { allow: 'POST' });
    return registerClient(request, publicOrigin, auth, opts.clientIp ?? 'unknown');
  }

  // The authorization endpoint: always the dashboard's own consent page, with the OAuth query as it came. It checks
  // the request (GET /api/mcp/authorize), so this redirect only ever goes to this host.
  if (url.pathname === AUTHORIZE_PATH) {
    if (!auth) return jsonResponse(404, { error: 'Not found (no OAuth in local development)' });
    if (request.method !== 'GET') return jsonResponse(405, { error: 'Method not allowed' }, { allow: 'GET' });
    return new Response(null, { status: 302, headers: { location: `${publicOrigin}${CONSENT_PATH}?${url.searchParams}`, 'cache-control': 'no-store' } });
  }

  if (url.pathname !== MCP_PATH) return jsonResponse(404, { error: 'Not found' });

  // Bearer tokens (not cookies) protect this endpoint, but the spec requires Origin validation: browsers may
  // only call it from this host or a localhost tool such as the MCP Inspector. Non-browser clients send none.
  const rejected = originValidationResponse(request, [new URL(publicOrigin).hostname, ...localhostAllowedOrigins()]);
  if (rejected) return rejected;

  let authInfo: AuthInfo;
  if (!auth) {
    authInfo = { token: 'dev', clientId: 'dev', scopes: [], extra: { email: opts.devEmail ?? 'dev@localhost.test', ingestOrigin: publicOrigin, access: FULL_ACCESS } };
  } else {
    const resourceUrl = `${publicOrigin}${MCP_PATH}`;
    const bearer = {
      verifier: auth.verifier,
      requiredScopes: [readScope(resourceUrl)],
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(resourceUrl)),
    };
    try {
      // checks signature/expiry (verifier), aud === this server's URL (RFC 8707) and the read scope
      authInfo = await verifyBearerToken(request.headers.get('authorization'), { ...bearer, expectedResource: new URL(resourceUrl) });
    } catch (err) {
      return bearerAuthChallengeResponse(err, bearer);
    }
    const email = await auth.resolveEmail(authInfo);
    if (!email) return bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown or disabled user'), bearer);
    if (!emailAllowed(email)) return jsonResponse(403, { error: allowlistMessage() });
    // not approved on the consent page (a sign-in that went to Cognito directly, a token from before consent existed,
    // or an approval that was revoked): invalid_token makes the client sign in again, through the consent page
    const access = await auth.resolveAccess(authInfo, email);
    if (!access) return bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, 'This assistant is not approved: sign in again to approve it'), bearer);
    // through CloudFront, the public origin is the dashboard's: tools link to its pages
    // and it also serves the SDK and ingest (the IngestUrl and SdkUrl stack outputs)
    authInfo = { ...authInfo, extra: { ...authInfo.extra, email, origin: publicOrigin, ingestOrigin: publicOrigin, access } };
  }

  return handler.fetch(request, { authInfo });
}
