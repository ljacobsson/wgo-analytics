import type { McpAuthorizeInfo, McpConsentRequest, McpGrant, Project, Workspace } from '../api/contract';
import { mockWorkspacesOn, workspaceMe } from './workspaces';

/**
 * AI assistants in mock mode (lib/mcpGrants.ts): the consent page and Connected apps. Clients: dcr_claude (Claude
 * Code, on this computer) and dcr_web (a web assistant at assistant.example.com); any other client_id is unknown.
 */

export class McpMockError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const KEY = 'wgo.mock.mcpGrants';
const CLIENTS: Record<string, { name: string; redirect: string }> = {
  dcr_claude: { name: 'Claude Code', redirect: 'http://localhost/callback' },
  dcr_web: { name: 'Web Assistant', redirect: 'https://assistant.example.com/oauth/callback' },
};

const load = (): McpGrant[] => {
  try { return JSON.parse(localStorage.getItem(KEY) ?? 'null') ?? seed(); } catch { return seed(); }
};
const save = (g: McpGrant[]) => localStorage.setItem(KEY, JSON.stringify(g));
const seed = (): McpGrant[] => [
  { clientId: 'dcr_cursor', clientName: 'Cursor', email: 'teammate@example.com', redirectHost: 'cursor', workspaceIds: null, createdAt: new Date(Date.now() - 9 * 86400e3).toISOString(), lastUsedAt: new Date(Date.now() - 3600e3).toISOString() },
];

function check(raw: string) {
  const q = new URLSearchParams(raw);
  if (q.get('response_type') !== 'code') throw new McpMockError(400, 'response_type must be code');
  if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) throw new McpMockError(400, 'code_challenge is missing: PKCE is required');
  const c = CLIENTS[q.get('client_id') ?? ''];
  if (!c) throw new McpMockError(400, 'This assistant isn’t registered (any more). Remove it from the assistant and add it again');
  const redirect = q.get('redirect_uri') ?? '';
  const u = URL.canParse(redirect) ? new URL(redirect) : null;
  const reg = new URL(c.redirect);
  if (!u || u.protocol !== reg.protocol || u.hostname !== reg.hostname || u.pathname !== reg.pathname) throw new McpMockError(400, 'redirect_uri isn’t one this assistant registered');
  return { q, client: c, clientId: q.get('client_id')!, redirect: u };
}

export function mcpApi(method: string, parts: string[], url: URL, body: unknown, email: string, projects: Project[]): unknown {
  const ws: Workspace[] | null = mockWorkspacesOn() ? workspaceMe(email, projects).workspaces : null;
  const grants = load();
  const mine = (clientId: string) => grants.find((g) => g.clientId === clientId && g.email === email);
  if (parts[1] === 'authorize' && method === 'GET') {
    const { client, clientId, redirect } = check(url.search.slice(1));
    const g = mine(clientId);
    const workspaces = ws?.map((w) => ({ id: w.id, name: w.name, available: w.mcpEnabled && w.features.mcp !== false, granted: !!g?.workspaceIds?.includes(w.id) })) ?? null;
    return {
      clientId, clientName: client.name, redirectUri: redirect.toString(), redirectHost: redirect.hostname, local: redirect.hostname === 'localhost',
      approved: !!g && redirect.protocol === 'https:' && (!workspaces || workspaces.some((w) => w.granted && w.available)), workspaces,
    } satisfies McpAuthorizeInfo;
  }
  if (parts[1] === 'consent' && method === 'POST') {
    const b = body as McpConsentRequest;
    const { client, clientId, redirect, q } = check(b.query);
    if (!b.allow) {
      redirect.searchParams.set('error', 'access_denied');
      if (q.get('state')) redirect.searchParams.set('state', q.get('state')!);
      return { redirect: redirect.toString() };
    }
    if (ws && !b.workspaceIds?.length) throw new McpMockError(400, 'Pick at least one workspace');
    const rest = grants.filter((g) => !(g.clientId === clientId && g.email === email));
    save([...rest, { clientId, clientName: client.name, email, redirectHost: redirect.hostname, workspaceIds: ws ? b.workspaceIds! : null, createdAt: new Date().toISOString(), lastUsedAt: null }]);
    return { redirect: 'about:blank#mock-back-to-assistant' };
  }
  if (parts[1] === 'grants' && !parts[2] && method === 'GET') {
    const wid = url.searchParams.get('workspace');
    if (!wid) return grants.filter((g) => g.email === email);
    const w = ws?.find((x) => x.id === wid);
    if (!w || w.role === 'member') throw new McpMockError(403, 'Only workspace owners and admins can do that');
    return grants.filter((g) => g.workspaceIds === null || g.workspaceIds.includes(wid)).map((g) => ({ ...g, workspaceIds: [wid] }));
  }
  if (parts[1] === 'grants' && parts[2] && method === 'DELETE') {
    const id = decodeURIComponent(parts[2]);
    const wid = url.searchParams.get('workspace');
    const who = url.searchParams.get('email') ?? email;
    const g = grants.find((x) => x.clientId === id && x.email === who);
    if (!g) throw new McpMockError(404, 'Approval not found');
    if (wid && g.workspaceIds && g.workspaceIds.length > 1) g.workspaceIds = g.workspaceIds.filter((x) => x !== wid);
    else grants.splice(grants.indexOf(g), 1);
    save(grants);
    return { ok: true };
  }
  throw new McpMockError(405, 'Method not allowed');
}
