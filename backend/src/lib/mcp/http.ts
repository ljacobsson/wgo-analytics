import {
  bearerAuthChallengeResponse, buildOAuthProtectedResourceMetadata, createMcpHandler, getOAuthProtectedResourceMetadataUrl,
  localhostAllowedOrigins, OAuthError, OAuthErrorCode, oauthMetadataResponse, originValidationResponse, verifyBearerToken,
  type AuthInfo, type AuthMetadataOptions, type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { allowlistMessage, emailAllowed } from '../allowlist';
import { agentName, FULL_ACCESS, type McpAccess } from './access';
import { isOwnToken, type IssuedTokens } from './oauth';
import { MAX_REDIRECT_URIS, redirectUriProblem } from './redirects';
import { buildMcpServer } from './tools';

/**
 * WGO's MCP endpoint as a web-standard fetch handler, shared by the Lambda (handlers/mcp.ts) and the local
 * dev server. Routes:
 *
 *   POST /mcp                                        Streamable HTTP, stateless (2026-07-28 + 2025-era clients)
 *   GET  /.well-known/oauth-protected-resource[/mcp] RFC 9728: the resource (= the /mcp URL) and its authorization server
 *   GET  /.well-known/oauth-authorization-server     RFC 8414 metadata: the endpoints below
 *   POST /mcp/register                               RFC 7591 client registration
 *   GET  /mcp/authorize                              the authorization endpoint: opens the dashboard's consent page
 *   POST /mcp/token                                  authorization code or refresh token -> tokens (lib/mcp/oauth.ts)
 *   POST /mcp/revoke                                 RFC 7009 revocation
 *
 * WGO is the authorization server. Cognito only signs people in to the dashboard, where the consent page (#/connect)
 * names the client and where it sends the sign-in, records the approval and gives the client its code.
 *
 * On every request the token must be bound to this server's URL (RFC 8707, the token's resource) with the read scope,
 * and its user must have approved its client (resolveAccess). Otherwise the client gets 401 and signs in again. Tokens
 * Cognito issued, before WGO did, are accepted on the same terms until they run out, but get 403 when their client isn't
 * approved: signing in again at Cognito can't change that.
 */

export const MCP_PATH = '/mcp';
export const REGISTER_PATH = '/mcp/register';
export const AUTHORIZE_PATH = '/mcp/authorize';
export const TOKEN_PATH = '/mcp/token';
export const REVOKE_PATH = '/mcp/revoke';
/** The dashboard's consent page (dashboard/src/pages/Connect.tsx), hash-routed. */
export const CONSENT_PATH = '/#/connect';

/** Client registration (handlers/mcp.ts wires it to the database). */
export interface McpRegistration {
  /** False when `ip` (or everyone together) registered too many clients lately. */
  allow(ip: string): Promise<boolean>;
  /** Saves a client and returns its id. */
  register(client: { name: string | null; redirectUris: string[] }): Promise<string>;
}

/** The token endpoint's work (lib/mcp/oauth.ts). null: the code or refresh token isn't good (any more). */
export interface McpTokens {
  exchange(p: { code: string; clientId: string; redirectUri: string; verifier: string }): Promise<IssuedTokens | null>;
  refresh(p: { refreshToken: string; clientId: string }): Promise<IssuedTokens | null>;
  revoke(token: string, clientId: string): Promise<void>;
}

export interface McpAuthConfig {
  /** Verifies an access token (WGO's or, from before, Cognito's) and returns it as AuthInfo. */
  verifier: OAuthTokenVerifier;
  /** Maps a verified token to the WGO user's email in the user pool now (null: disabled or deleted). */
  resolveEmail: (auth: AuthInfo) => Promise<string | null>;
  /** What `email` approved the token's client for on the consent page; null: never approved (401). */
  resolveAccess: (auth: AuthInfo, email: string) => Promise<McpAccess | null>;
  registration: McpRegistration;
  tokens: McpTokens;
}

export interface McpFetchOptions {
  /** Public origin clients use, e.g. `https://wgo.example.com` (no trailing slash). */
  publicOrigin: string;
  /** `null` = local development: no OAuth, every request acts as `devEmail`. */
  auth: McpAuthConfig | null;
  devEmail?: string;
  /** Local development: where the dashboard runs, for links to its pages (deployed, it's the public origin). */
  dashboardOrigin?: string;
  /** The caller's IP address, for rate-limiting registrations. */
  clientIp?: string;
}

/** What a client from before WGO issued the tokens is told when nobody approved it. */
export const OLD_CONNECTION = 'This connection to WGO is from an older version and is not approved. Remove WGO from your assistant and add it again, then approve it in WGO. With the wgo command line, run wgo login';

/** The OAuth scope: `<resource URL>/read`. */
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

export function authMetadata(publicOrigin: string): AuthMetadataOptions {
  const resourceUrl = `${publicOrigin}${MCP_PATH}`;
  return {
    resourceServerUrl: new URL(resourceUrl),
    resourceName: 'WGO analytics',
    scopesSupported: [readScope(resourceUrl)],
    oauthMetadata: {
      issuer: publicOrigin,
      authorization_endpoint: `${publicOrigin}${AUTHORIZE_PATH}`,
      token_endpoint: `${publicOrigin}${TOKEN_PATH}`,
      registration_endpoint: `${publicOrigin}${REGISTER_PATH}`,
      revocation_endpoint: `${publicOrigin}${REVOKE_PATH}`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
      scopes_supported: [readScope(resourceUrl)],
    },
  };
}

const oauthError = (status: number, error: string, description: string, headers: Record<string, string> = {}) =>
  jsonResponse(status, { error, error_description: description }, { 'cache-control': 'no-store', ...headers });

/**
 * Dynamic client registration (RFC 7591), open to anyone: the redirect URIs and the rate are checked, and a client gets
 * nothing until a person approves it. Whatever it asks for, it becomes a public client (PKCE, no secret) with the read scope.
 */
async function registerClient(request: Request, publicOrigin: string, auth: McpAuthConfig, clientIp: string): Promise<Response> {
  const text = await request.text();
  if (text.length > 64 * 1024) return oauthError(413, 'invalid_client_metadata', 'Request too large');
  let metadata: unknown;
  try {
    metadata = JSON.parse(text);
  } catch {
    return oauthError(400, 'invalid_client_metadata', 'Body must be JSON client metadata');
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return oauthError(400, 'invalid_client_metadata', 'Body must be a JSON object');
  const meta = metadata as Record<string, unknown>;
  const uris = meta.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > MAX_REDIRECT_URIS) {
    return oauthError(400, 'invalid_redirect_uri', `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URLs`);
  }
  for (const uri of uris) {
    const problem = redirectUriProblem(uri);
    if (problem) return oauthError(400, 'invalid_redirect_uri', `Redirect URI ${String(uri).slice(0, 200)} ${problem}`);
  }
  if (!(await auth.registration.allow(clientIp))) {
    return oauthError(429, 'temporarily_unavailable', 'Too many registrations. Try again in an hour', { 'retry-after': '3600' });
  }
  const name = typeof meta.client_name === 'string' ? meta.client_name.replace(/\p{C}/gu, '').trim().slice(0, 128) || null : null;
  const clientId = await auth.registration.register({ name, redirectUris: uris as string[] });
  return jsonResponse(201, {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    ...(name ? { client_name: name } : {}),
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: readScope(`${publicOrigin}${MCP_PATH}`),
  }, { 'cache-control': 'no-store' });
}

/** The form a client posts to /mcp/token and /mcp/revoke, or what's wrong with it. */
async function oauthForm(request: Request): Promise<{ get: (k: string) => string | null; clientId: string } | Response> {
  const text = await request.text();
  if (text.length > 16 * 1024) return oauthError(413, 'invalid_request', 'Request too large');
  const form = new URLSearchParams(text);
  for (const k of new Set(form.keys())) if (form.getAll(k).length > 1) return oauthError(400, 'invalid_request', `${k} appears more than once`);
  let clientId = form.get('client_id');
  // Clients are public. Some that registered with Cognito have a secret from it and send it, maybe with their id only in
  // the Authorization header: the id is all that's used
  const basic = /^Basic\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!clientId && basic) {
    try {
      clientId = decodeURIComponent(Buffer.from(basic, 'base64').toString().split(':')[0]);
    } catch { /* missing */ }
  }
  if (!clientId) return oauthError(400, 'invalid_request', 'client_id is missing');
  return { get: (k) => form.get(k) || null, clientId };
}

/** The token endpoint: an authorization code (with its PKCE verifier) or a refresh token for new tokens. */
async function tokenEndpoint(request: Request, publicOrigin: string, auth: McpAuthConfig): Promise<Response> {
  const form = await oauthForm(request);
  if (form instanceof Response) return form;
  const { get, clientId } = form;
  const resourceUrl = `${publicOrigin}${MCP_PATH}`;
  const resource = get('resource');
  if (resource && resource !== resourceUrl) return oauthError(400, 'invalid_target', `resource must be ${resourceUrl}`);
  let tokens: IssuedTokens | null;
  switch (get('grant_type')) {
    case 'authorization_code': {
      const code = get('code'), redirectUri = get('redirect_uri'), verifier = get('code_verifier');
      if (!code || !redirectUri || !verifier) return oauthError(400, 'invalid_request', 'code, redirect_uri and code_verifier are required');
      tokens = await auth.tokens.exchange({ code, clientId, redirectUri, verifier });
      break;
    }
    case 'refresh_token': {
      const refreshToken = get('refresh_token');
      if (!refreshToken) return oauthError(400, 'invalid_request', 'refresh_token is missing');
      // one from Cognito (before WGO issued tokens) is unknown here: the client signs in again
      tokens = await auth.tokens.refresh({ refreshToken, clientId });
      break;
    }
    default:
      return oauthError(400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  }
  if (!tokens) return oauthError(400, 'invalid_grant', 'The code or refresh token is not valid (any more): sign in again');
  return jsonResponse(200, {
    access_token: tokens.accessToken, token_type: 'Bearer', expires_in: tokens.expiresIn, refresh_token: tokens.refreshToken, scope: readScope(resourceUrl),
  }, { 'cache-control': 'no-store' });
}

/** RFC 7009: 200 also for tokens that don't exist (any more). */
async function revokeEndpoint(request: Request, auth: McpAuthConfig): Promise<Response> {
  const form = await oauthForm(request);
  if (form instanceof Response) return form;
  const token = form.get('token');
  if (!token) return oauthError(400, 'invalid_request', 'token is missing');
  if (!isOwnToken(token)) return oauthError(400, 'unsupported_token_type', 'Not a token this server issued');
  await auth.tokens.revoke(token, form.clientId);
  return jsonResponse(200, {}, { 'cache-control': 'no-store' });
}

/** Local development has no registered client: the assistant's name is guessed from its User-Agent (claude-code/2.1.0). */
function localAgent(request: Request): string {
  const product = /^([\w.-]+)/.exec(request.headers.get('user-agent') ?? '')?.[1] ?? '';
  const known: Record<string, string> = { 'claude-code': 'Claude Code', chatgpt: 'ChatGPT', codex: 'Codex', cursor: 'Cursor' };
  return agentName(known[product.toLowerCase()] ?? (/^(node|undici|mozilla)$/i.test(product) ? '' : product));
}

export async function mcpFetch(request: Request, opts: McpFetchOptions): Promise<Response> {
  const url = new URL(request.url);
  const { auth, publicOrigin } = opts;

  if (url.pathname.startsWith('/.well-known/')) {
    if (!auth) return jsonResponse(404, { error: 'Not found (no OAuth in local development)' });
    const meta = authMetadata(publicOrigin);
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

  if (url.pathname === TOKEN_PATH || url.pathname === REVOKE_PATH) {
    if (!auth) return jsonResponse(404, { error: 'Not found (no OAuth in local development)' });
    if (request.method !== 'POST') return jsonResponse(405, { error: 'Method not allowed' }, { allow: 'POST' });
    return url.pathname === TOKEN_PATH ? tokenEndpoint(request, publicOrigin, auth) : revokeEndpoint(request, auth);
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
    authInfo = { token: 'dev', clientId: 'dev', scopes: [], extra: { email: opts.devEmail ?? 'dev@localhost.test', ingestOrigin: publicOrigin, origin: opts.dashboardOrigin, access: { ...FULL_ACCESS, agent: localAgent(request) } } };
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
    const access = await auth.resolveAccess(authInfo, email);
    // A Cognito token without an approval: its client keeps signing in at Cognito's endpoints, which it saved before WGO
    // issued the tokens. That never opens the consent page, so a 401 would make it sign in over and over. A 403 without
    // a challenge ends that and says what helps
    if (!access && !isOwnToken(authInfo.token)) return jsonResponse(403, { error: OLD_CONNECTION });
    // an approval that was revoked: invalid_token makes the client sign in again, through the consent page
    if (!access) return bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, 'This assistant is not approved: sign in again to approve it'), bearer);
    // through CloudFront, the public origin is the dashboard's: tools link to its pages
    // and it also serves the SDK and ingest (the IngestUrl and SdkUrl stack outputs)
    authInfo = { ...authInfo, extra: { ...authInfo.extra, email, origin: publicOrigin, ingestOrigin: publicOrigin, access } };
  }

  return handler.fetch(request, { authInfo });
}
