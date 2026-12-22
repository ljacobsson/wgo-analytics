import { randomBytes } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { McpAuthorizeInfo, McpConsentRequest, McpConsentWorkspace, McpGrant } from '../contract';
import { query } from './db';
import { HttpError } from './http';
import { getSetting, mcpOn, type McpSetting } from './installSettings';
import { limitsOf } from './limits';
import { agentName, FULL_ACCESS, type McpAccess } from './mcp/access';
import { deleteTokens, issueCode } from './mcp/oauth';
import { isLoopback, redirectMatches } from './mcp/redirects';
import { workspacesOn } from './tenancy';
import { requireWorkspace, workspaceMcpOn, workspaceOfProject } from './workspaceAccess';

/**
 * Approving AI assistants (MCP clients). An assistant registers through /mcp/register (lib/mcp/http.ts) and signs in
 * through /mcp/authorize, which opens the dashboard's consent page (#/connect). There the person, already signed in to
 * the dashboard, sees which assistant it is and where the sign-in goes back to, and approves it for some of their
 * workspaces (Workspaces mode) or all of their projects. Only then does the assistant get its authorization code.
 *
 * Every MCP request checks the approval (resolveAccess). That also covers assistants that signed in with Cognito,
 * before WGO issued the tokens itself (lib/mcp/oauth.ts).
 *
 * In Workspaces mode an approval reaches a workspace's projects only while the workspace has MCP on (its own switch,
 * owners and admins) and its plan includes `mcp`.
 */

// ---------------------------------------------------------------- the McpAuth function

let lambda: LambdaClient | undefined;

/** Asks the MCP auth function (handlers/mcpauth.ts), the only code that may change the user pool. Locally: null. */
export async function invokeMcpAuth<T>(payload: Record<string, unknown>): Promise<T | null> {
  const fn = process.env.MCP_AUTH_FUNCTION;
  if (!fn) return null;
  lambda ??= new LambdaClient({});
  const res = await lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'RequestResponse', Payload: Buffer.from(JSON.stringify(payload)) }));
  const text = Buffer.from(res.Payload ?? []).toString();
  if (res.FunctionError) throw new Error(`MCP auth function (${String(payload.action)}): ${text.slice(0, 300)}`);
  return text ? (JSON.parse(text) as T) : null;
}

// ---------------------------------------------------------------- clients

export interface McpClient { clientId: string; name: string | null; redirectUris: string[] }
interface ClientRow { client_id: string; name: string | null; redirect_uris: string[] | null; source: string }

/** Registers a client (lib/mcp/http.ts registerClient) and returns its id. WGO keeps it: it isn't in the user pool. */
export async function registerClient(c: Omit<McpClient, 'clientId'>): Promise<string> {
  const clientId = `wgo_${randomBytes(16).toString('hex')}`;
  await query(`INSERT INTO mcp_clients (client_id, name, redirect_uris, source) VALUES ($1, $2, $3::jsonb, 'own')`, [clientId, c.name, JSON.stringify(c.redirectUris)]);
  return clientId;
}

/**
 * A registered client, or null. Clients that registered with Cognito before WGO did the registering may not be in
 * mcp_clients with their redirect URIs yet: the MCP auth function looks them up (registered clients only, never the
 * dashboard's own), once.
 */
export async function getClient(clientId: string): Promise<McpClient | null> {
  if (!/^[\w-]{1,128}$/.test(clientId)) return null;
  const [row] = await query<ClientRow>('SELECT client_id, name, redirect_uris, source FROM mcp_clients WHERE client_id = $1', [clientId]);
  if (row?.redirect_uris) return { clientId, name: row.name, redirectUris: row.redirect_uris };
  const found = await invokeMcpAuth<{ name: string | null; callbackUrls: string[] } | { missing: true }>({ action: 'describeClient', clientId });
  if (!found || 'missing' in found) return null;
  await query(
    `INSERT INTO mcp_clients (client_id, name, redirect_uris, source) VALUES ($1, $2, $3::jsonb, 'legacy')
     ON CONFLICT (client_id) DO UPDATE SET name = EXCLUDED.name, redirect_uris = EXCLUDED.redirect_uris`,
    [clientId, found.name, JSON.stringify(found.callbackUrls)],
  );
  return { clientId, name: found.name, redirectUris: found.callbackUrls };
}

/** Rate limit of /mcp/register: per source IP and for everyone together, per clock hour. */
export const REGISTRATIONS_PER_IP = 20;
export const REGISTRATIONS_PER_HOUR = 300;

export async function allowRegistration(ip: string, now = new Date()): Promise<boolean> {
  const hour = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000);
  const bump = async (key: string) => {
    const [r] = await query<{ n: number }>(
      `INSERT INTO mcp_registrations (ip, hour, n) VALUES ($1, $2, 1)
       ON CONFLICT (ip, hour) DO UPDATE SET n = mcp_registrations.n + 1 RETURNING n`,
      [key, hour],
    );
    return Number(r.n);
  };
  if ((await bump(`ip:${ip.slice(0, 64)}`)) > REGISTRATIONS_PER_IP) return false;
  return (await bump('*')) <= REGISTRATIONS_PER_HOUR;
}

// ---------------------------------------------------------------- the authorization request

export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  state: string | null;
  /** The PKCE challenge (S256). */
  challenge: string;
  /** This MCP server's URL. */
  resource: string;
}

const bad = (msg: string) => new HttpError(400, msg);

/**
 * Checks an OAuth authorization request (the query /mcp/authorize received) against what this server accepts:
 * the code flow with PKCE (S256), for this MCP server's URL as the resource.
 */
export function parseAuthorize(raw: string, mcpUrl: string): AuthorizeRequest {
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
  const one = (k: string) => {
    const all = params.getAll(k);
    if (all.length > 1) throw bad(`${k} appears more than once`);
    return all[0] ?? null;
  };
  if (one('response_type') !== 'code') throw bad('response_type must be code');
  const clientId = one('client_id');
  if (!clientId || !/^[\w-]{1,128}$/.test(clientId)) throw bad('client_id is missing or not valid');
  const redirectUri = one('redirect_uri');
  if (!redirectUri || !URL.canParse(redirectUri)) throw bad('redirect_uri is missing or not a URL');
  const challenge = one('code_challenge');
  if (!challenge) throw bad('code_challenge is missing: PKCE is required');
  if (one('code_challenge_method') !== 'S256') throw bad('code_challenge_method must be S256');
  const resource = one('resource');
  if (resource !== null && resource !== mcpUrl) throw bad(`resource must be ${mcpUrl}`);
  return { clientId, redirectUri, state: one('state'), challenge, resource: mcpUrl };
}

/** This install's MCP URL, the resource tokens are bound to (saved by the MCP auth function on every deploy). */
async function mcpUrl(): Promise<string> {
  const s = await getSetting<McpSetting>('mcp');
  const scope = s?.scopes?.find((x) => x.endsWith('/mcp/read'));
  if (!scope) throw new HttpError(404, 'This WGO has no MCP address. Deploy it again to get one');
  return scope.slice(0, -'/read'.length);
}

async function checkedRequest(raw: string): Promise<{ req: AuthorizeRequest; client: McpClient }> {
  if (!(await mcpOn())) throw new HttpError(403, 'MCP is turned off on this WGO');
  const req = parseAuthorize(raw, await mcpUrl());
  const client = await getClient(req.clientId);
  if (!client) throw bad('This assistant isn’t registered (any more). Remove it from the assistant and add it again');
  if (!redirectMatches(req.redirectUri, client.redirectUris)) throw bad('redirect_uri isn’t one this assistant registered');
  return { req, client };
}

// ---------------------------------------------------------------- approvals

interface GrantRow {
  client_id: string; email: string; workspace_ids: string[]; all_projects: boolean; client_name: string | null;
  redirect_uri: string; created_at: Date; last_used_at: Date | null;
}

const GRANT_COLS = 'client_id, email, workspace_ids, all_projects, client_name, redirect_uri, created_at, last_used_at';

async function grantRow(clientId: string, email: string): Promise<GrantRow | null> {
  const [r] = await query<GrantRow>(`SELECT ${GRANT_COLS} FROM mcp_grants WHERE client_id = $1 AND email = $2`, [clientId, email]);
  return r ?? null;
}

/** A grant made in the other mode (Workspaces mode switched on or off since) doesn't count: the person approves again. */
const usable = (g: GrantRow | null): g is GrantRow => !!g && (workspacesOn() ? !g.all_projects && g.workspace_ids.length > 0 : g.all_projects);

/** Whether `email` approves of client `clientId` at the moment (asked before its tokens are renewed). */
export const isApproved = async (clientId: string, email: string): Promise<boolean> => usable(await grantRow(clientId, email));

/** Whether a workspace's projects can be reached over MCP at all: its own switch and its plan. */
async function workspaceAvailable(wid: string): Promise<boolean> {
  return (await workspaceMcpOn(wid)) && (await limitsOf(wid)).features.mcp !== false;
}

export function accessOf(g: GrantRow): McpAccess {
  const agent = agentName(g.client_name);
  if (!workspacesOn()) return { ...FULL_ACCESS, agent };
  const ids = new Set(g.workspace_ids);
  const ok = async (wid: string | null) => !!wid && ids.has(wid) && (await workspaceAvailable(wid));
  return { project: async (pid) => ok(await workspaceOfProject(pid)), workspace: ok, agent };
}

// Approvals are cached for a minute per container, so revoking one takes up to a minute. A missing one isn't cached:
// the person may be approving it right now on the consent page.
const grants = new Map<string, { row: GrantRow; exp: number }>();
const TTL_MS = 60_000;

export const forgetGrants = () => grants.clear();

/** What `email` approved client `clientId` for, or null (the MCP server then answers 401). */
export async function resolveAccess(clientId: string, email: string): Promise<McpAccess | null> {
  const key = `${clientId}|${email}`;
  const hit = grants.get(key);
  if (hit && hit.exp > Date.now()) return accessOf(hit.row);
  const row = await grantRow(clientId, email);
  if (!usable(row)) {
    grants.delete(key);
    return null;
  }
  grants.set(key, { row, exp: Date.now() + TTL_MS });
  if (grants.size > 2000) grants.delete(grants.keys().next().value!);
  // when it was last used, to the hour (Connected apps)
  if (!row.last_used_at || Date.now() - row.last_used_at.getTime() > 3_600_000) {
    await query('UPDATE mcp_grants SET last_used_at = now() WHERE client_id = $1 AND email = $2', [clientId, email]).catch((err) => console.warn('mcp grant last_used_at', err));
  }
  return accessOf(row);
}

/** The workspaces `email` can see projects in: their own, and those of projects shared with them directly. */
async function consentWorkspaces(email: string, granted: Set<string>): Promise<McpConsentWorkspace[]> {
  const rows = await query<{ id: string; name: string; created_at: Date }>(
    `SELECT w.id, w.name, w.created_at FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.email = $1
     UNION
     SELECT w.id, w.name, w.created_at FROM project_members pm JOIN projects p ON p.id = pm.project_id JOIN workspaces w ON w.id = p.workspace_id
      WHERE pm.email = $1`,
    [email],
  );
  rows.sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id));
  return Promise.all(rows.map(async (r) => ({ id: r.id, name: r.name, available: await workspaceAvailable(r.id), granted: granted.has(r.id) })));
}

const hostOf = (uri: string) => new URL(uri).hostname || new URL(uri).protocol.replace(/:$/, '');

/** GET /api/mcp/authorize: what the consent page shows. */
export async function authorizeInfo(email: string, raw: string): Promise<McpAuthorizeInfo> {
  const { req, client } = await checkedRequest(raw);
  const g = await grantRow(req.clientId, email);
  const ok = usable(g) ? g : null;
  const workspaces = workspacesOn() ? await consentWorkspaces(email, new Set(ok?.workspace_ids ?? [])) : null;
  return {
    clientId: req.clientId,
    clientName: client.name?.trim() || 'An unnamed assistant',
    redirectUri: req.redirectUri,
    redirectHost: hostOf(req.redirectUri),
    local: isLoopback(req.redirectUri),
    // Continue straight away only when the approval still reaches something, and only to a website. Anything running on
    // the person's computer can listen on localhost or claim an app's scheme and pass for an assistant they approved
    // (RFC 8252 8.6), so there they approve every time.
    approved: !!ok && new URL(req.redirectUri).protocol === 'https:' && (!workspaces || workspaces.some((w) => w.granted && w.available)),
    workspaces,
  };
}

/**
 * POST /api/mcp/consent: records the approval (or not) and says where the browser goes next: back to the assistant,
 * with its authorization code or access_denied. `username` is the caller's in the user pool.
 */
export async function consent(email: string, username: string, body: Partial<McpConsentRequest>): Promise<{ redirect: string }> {
  if (typeof body.query !== 'string' || body.query.length > 8192) throw bad('query must be the authorization request');
  const { req, client } = await checkedRequest(body.query);
  const back = (params: Record<string, string>) => {
    const to = new URL(req.redirectUri);
    // iss (RFC 9207): the client can tell which server the answer is from
    for (const [k, v] of Object.entries({ ...params, iss: new URL(req.resource).origin })) to.searchParams.set(k, v);
    if (req.state !== null) to.searchParams.set('state', req.state);
    return { redirect: to.toString() };
  };
  if (body.allow !== true) return back({ error: 'access_denied', error_description: 'The person did not approve this assistant' });
  let workspaceIds: string[] = [];
  if (workspacesOn()) {
    const picked = body.workspaceIds;
    if (!Array.isArray(picked) || !picked.length || picked.length > 200 || picked.some((w) => typeof w !== 'string')) {
      throw bad('Pick at least one workspace');
    }
    const options = await consentWorkspaces(email, new Set());
    for (const wid of new Set(picked)) {
      const w = options.find((o) => o.id === wid);
      if (!w) throw new HttpError(404, 'Workspace not found');
      if (!w.available) throw new HttpError(403, `MCP is turned off for ${w.name}`);
      workspaceIds.push(wid);
    }
  }
  await query(
    `INSERT INTO mcp_grants (client_id, email, workspace_ids, all_projects, client_name, redirect_uri)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6)
     ON CONFLICT (client_id, email) DO UPDATE SET workspace_ids = EXCLUDED.workspace_ids, all_projects = EXCLUDED.all_projects,
       client_name = EXCLUDED.client_name, redirect_uri = EXCLUDED.redirect_uri, updated_at = now()`,
    [req.clientId, email, JSON.stringify(workspaceIds), !workspacesOn(), client.name, req.redirectUri],
  );
  grants.delete(`${req.clientId}|${email}`);
  return back({ code: await issueCode({ clientId: req.clientId, email, username, resource: req.resource, redirectUri: req.redirectUri, challenge: req.challenge }) });
}

// ---------------------------------------------------------------- Connected apps

const toGrant = (r: GrantRow, only?: string): McpGrant => ({
  clientId: r.client_id,
  clientName: r.client_name?.trim() || 'An unnamed assistant',
  email: r.email,
  redirectHost: URL.canParse(r.redirect_uri) ? hostOf(r.redirect_uri) : '',
  workspaceIds: r.all_projects ? null : only ? [only] : r.workspace_ids,
  createdAt: r.created_at.toISOString(),
  lastUsedAt: r.last_used_at?.toISOString() ?? null,
});

/** Your approvals, or (owners and admins) everyone's approvals that include workspace `wid`. */
export async function listGrants(email: string, wid?: string): Promise<McpGrant[]> {
  if (!wid) {
    const rows = await query<GrantRow>(`SELECT ${GRANT_COLS} FROM mcp_grants WHERE email = $1 ORDER BY created_at`, [email]);
    return rows.map((r) => toGrant(r));
  }
  await requireWorkspace(email, wid, 'admin');
  const rows = await query<GrantRow>(
    `SELECT ${GRANT_COLS} FROM mcp_grants WHERE email IN (
       SELECT email FROM workspace_members WHERE workspace_id = $1
       UNION SELECT pm.email FROM project_members pm JOIN projects p ON p.id = pm.project_id WHERE p.workspace_id = $1)
     ORDER BY created_at`,
    [wid],
  );
  return rows.filter((r) => r.workspace_ids.includes(wid)).map((r) => toGrant(r, wid));
}

/**
 * Revokes your approval of a client, or (owners and admins, with `wid`) removes workspace `wid` from `who`'s. When no
 * approval of the client is left, the client itself is deleted (from the user pool too, if it registered there, which
 * ends the refresh tokens Cognito gave it).
 */
export async function revokeGrant(email: string, clientId: string, opts: { workspace?: string; who?: string } = {}): Promise<void> {
  const who = (opts.who ?? email).trim().toLowerCase();
  if (opts.workspace) await requireWorkspace(email, opts.workspace, 'admin');
  else if (who !== email) throw new HttpError(403, 'You can only revoke your own approvals');
  const row = await grantRow(clientId, who);
  if (!row || (opts.workspace && !row.workspace_ids.includes(opts.workspace))) throw new HttpError(404, 'Approval not found');
  const rest = opts.workspace ? row.workspace_ids.filter((w) => w !== opts.workspace) : [];
  if (rest.length) await query('UPDATE mcp_grants SET workspace_ids = $3::jsonb, updated_at = now() WHERE client_id = $1 AND email = $2', [clientId, who, JSON.stringify(rest)]);
  else await query('DELETE FROM mcp_grants WHERE client_id = $1 AND email = $2', [clientId, who]);
  grants.delete(`${clientId}|${who}`);
  if (rest.length) return;
  await deleteTokens(clientId, who);
  const [left] = await query<{ n: number }>('SELECT count(*)::int AS n FROM mcp_grants WHERE client_id = $1', [clientId]);
  if (Number(left.n) > 0) return;
  try {
    const [client] = await query<{ source: string }>('SELECT source FROM mcp_clients WHERE client_id = $1', [clientId]);
    if (client?.source !== 'own') await invokeMcpAuth({ action: 'deleteClient', clientId });
    await query('DELETE FROM mcp_clients WHERE client_id = $1', [clientId]);
  } catch (err) {
    // the approval is gone, which is what counts; the daily sweep deletes the client later
    console.warn('could not delete the MCP client', clientId, err);
  }
}
