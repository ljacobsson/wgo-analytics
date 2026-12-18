/**
 * Workspaces mode in the mock (?mock_workspaces; ?mock_workspaces=new starts without a workspace, with an invite):
 * workspaces, members, invites, the workspace's AI keys and model, and the platform admins' list and defaults.
 */
import type {
  AiProviderId, FixEffort, PlatformWorkspace, Project, Workspace, WorkspaceAi, WorkspaceInvite, WorkspaceLimits, WorkspaceMember, WorkspaceRole,
} from '../api/contract';
import { WORKSPACE_FEATURES } from '../api/contract';

export class WorkspaceMockError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export const mockWorkspacesOn = () => new URLSearchParams(location.search).has('mock_workspaces');
export const MOCK_BILLING_URL = 'https://billing.example.com/plan';
export const MOCK_TERMS_URL = 'https://example.com/terms/';

interface MockWs { id: string; name: string; createdAt: string; limits: WorkspaceLimits | null; signals: number; pausedReason: string | null; billing: { plan: string | null; status: string | null } | null; createdBy: string; mcpEnabled?: boolean }
interface State {
  workspaces: MockWs[];
  members: Record<string, WorkspaceMember[]>;
  invites: WorkspaceInvite[];
  projectWs: Record<string, string>; // project id -> workspace id
  ai: Record<string, { keys: WorkspaceAi['keys']; modelId: string; effort: FixEffort; updatedBy: string | null; updatedAt: string | null }>;
  defaults: WorkspaceLimits;
}

const KEY = 'wgo.mock.workspaces';
const day = 86400e3;
const iso = (t: number) => new Date(t).toISOString();
const FREE: WorkspaceLimits = { monthlySignals: 50_000, projects: 1, seats: 2, retentionDays: 14, features: { fixAgent: false, siteReview: false, googleAds: false } };
const MODELS: WorkspaceAi['models'] = [
  { provider: 'anthropic', modelId: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: 'The strongest at tracing a bug across files. The default.', pricePerMTok: [4, 20] },
  { provider: 'anthropic', modelId: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', note: 'Half the price of Opus; good for most work.', pricePerMTok: [2, 10] },
  { provider: 'anthropic', modelId: 'claude-fable-5-2', label: 'Claude Fable 5.2', note: 'Anthropic’s most capable model; about twice the price of Opus.', pricePerMTok: [8, 40] },
];

function initial(email: string): State {
  const now = Date.now();
  const fresh = new URLSearchParams(location.search).get('mock_workspaces') === 'new';
  const acme: MockWs = {
    id: 'ws_acme', name: 'Acme', createdAt: iso(now - 40 * day), createdBy: email, signals: 84_210, pausedReason: null,
    limits: { monthlySignals: 100_000, projects: 3, seats: 5, retentionDays: 30, features: { googleAds: false } }, billing: { plan: 'Starter', status: null },
  };
  const globex: MockWs = { id: 'ws_globex', name: 'Globex', createdAt: iso(now - 90 * day), createdBy: 'hank@globex.dev', signals: 1_204_330, pausedReason: null, limits: null, billing: null };
  return {
    workspaces: fresh ? [globex] : [acme, globex],
    members: {
      ws_acme: fresh ? [] : [{ email, role: 'owner', createdAt: acme.createdAt }, { email: 'sam@acme.dev', role: 'admin', createdAt: iso(now - 9 * day) }, { email: 'kim@acme.dev', role: 'member', createdAt: iso(now - 2 * day) }],
      ws_globex: [{ email: 'hank@globex.dev', role: 'owner', createdAt: globex.createdAt }],
    },
    invites: [{ id: 'inv_globex', workspaceId: 'ws_globex', workspaceName: 'Globex', email, role: 'member', invitedBy: 'hank@globex.dev', createdAt: iso(now - 3600e3), expiresAt: iso(now + 14 * day - 3600e3) }],
    projectWs: {},
    ai: { ws_acme: { keys: { anthropic: { hint: 'x7Qa', setBy: email, setAt: iso(now - 20 * day) } }, modelId: 'claude-opus-5-5', effort: 'high', updatedBy: null, updatedAt: null } },
    defaults: FREE,
  };
}
function load(email: string): State {
  try { const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as State | null; if (s) return s; } catch { /* fall through */ }
  return initial(email);
}
const save = (s: State) => localStorage.setItem(KEY, JSON.stringify(s));

const roleOf = (s: State, wid: string, email: string) => s.members[wid]?.find((m) => m.email === email)?.role ?? null;
const rank = (r: WorkspaceRole) => ['member', 'admin', 'owner'].indexOf(r);
function need(s: State, wid: string, email: string, min: WorkspaceRole): MockWs {
  const w = s.workspaces.find((x) => x.id === wid);
  const r = w && roleOf(s, wid, email);
  if (!w || !r) throw new WorkspaceMockError(404, 'Workspace not found');
  if (rank(r) < rank(min)) throw new WorkspaceMockError(403, `Only the workspace's ${min === 'owner' ? 'owners' : 'owners and admins'} can do that`);
  return w;
}
const limitsOf = (s: State, w: MockWs) => w.limits ?? s.defaults;

function view(s: State, w: MockWs, email: string, projects: Project[]): Workspace {
  const limits = limitsOf(s, w);
  const seats = (s.members[w.id]?.length ?? 0) + s.invites.filter((i) => i.workspaceId === w.id && i.email !== email).length;
  return {
    id: w.id, name: w.name, role: roleOf(s, w.id, email) ?? 'member', createdAt: w.createdAt, pausedReason: w.pausedReason, limits,
    usage: { month: new Date().toISOString().slice(0, 7), signals: w.signals, projects: projects.filter((p) => s.projectWs[p.id] === w.id).length, seats, checkedAt: iso(Date.now() - 7 * 60e3), countedUntil: iso(Math.floor(Date.now() / 3600e3) * 3600e3 - 3600e3) },
    features: Object.fromEntries(WORKSPACE_FEATURES.map((f) => [f, limits.features[f] !== false])) as Workspace['features'],
    mcpEnabled: w.mcpEnabled !== false,
    billing: w.billing ? { ...w.billing, manageable: true } : null,
  };
}

/** Puts every project without a workspace into the caller's first one (like the backfill). */
function place(s: State, email: string, projects: Project[]) {
  const first = s.workspaces.find((w) => roleOf(s, w.id, email));
  for (const p of projects) if (!s.projectWs[p.id] && first) s.projectWs[p.id] = first.id;
}

/** /api/me in Workspaces mode: projects of the caller's workspaces, with their workspace ids. */
export function workspaceMe(email: string, projects: Project[]): { projects: Project[]; workspaces: Workspace[]; invites: WorkspaceInvite[] } {
  const s = load(email);
  place(s, email, projects); save(s);
  const mine = s.workspaces.filter((w) => roleOf(s, w.id, email));
  const ids = new Set(mine.map((w) => w.id));
  const visible = projects.filter((p) => ids.has(s.projectWs[p.id])).map((p) => {
    const r = roleOf(s, s.projectWs[p.id], email);
    const cap = limitsOf(s, s.workspaces.find((w) => w.id === s.projectWs[p.id])!).retentionDays;
    return { ...p, workspaceId: s.projectWs[p.id], role: r === 'member' ? 'member' as const : 'owner' as const, retention: cap ? { ...p.retention, maxDays: Math.min(p.retention.maxDays, cap), days: Math.min(p.retention.days, cap) } : p.retention };
  });
  return { projects: visible, workspaces: mine.map((w) => view(s, w, email, projects)), invites: s.invites.filter((i) => i.email === email) };
}

/** A new project (POST /api/projects): which workspace it goes in, after its limit. */
export function placeNewProject(email: string, projects: Project[], body: { workspaceId?: string }): string {
  const s = load(email);
  const admin = s.workspaces.filter((w) => { const r = roleOf(s, w.id, email); return r && r !== 'member'; });
  const wid = body.workspaceId ?? (admin.length === 1 ? admin[0].id : undefined);
  if (!wid) throw new WorkspaceMockError(400, admin.length ? 'Pick the workspace for the project' : 'Create a workspace first');
  const w = need(s, wid, email, 'admin');
  const cap = limitsOf(s, w).projects;
  if (cap !== null && projects.filter((p) => s.projectWs[p.id] === wid).length >= cap) throw new WorkspaceMockError(402, `${w.name}'s plan includes ${cap} project${cap === 1 ? '' : 's'}`);
  return wid;
}
export function setProjectWorkspace(email: string, pid: string, wid: string) {
  const s = load(email); s.projectWs[pid] = wid; save(s);
}

export function workspacesApi(method: string, parts: string[], body: unknown, email: string, projects: Project[]): unknown {
  const s = load(email);
  const b = (body ?? {}) as Record<string, unknown>;
  const done = <T>(v: T) => { save(s); return v; };
  if (parts[0] === 'invites') {
    const i = s.invites.find((x) => x.id === parts[1] && x.email === email);
    if (!i) throw new WorkspaceMockError(404, 'Invite not found');
    s.invites = s.invites.filter((x) => x !== i);
    if (parts[2] === 'accept' && method === 'POST') {
      (s.members[i.workspaceId] ??= []).push({ email, role: i.role, createdAt: iso(Date.now()) });
      return done(view(s, s.workspaces.find((w) => w.id === i.workspaceId)!, email, projects));
    }
    return done({ ok: true });
  }
  const [, wid, sub, target] = parts; // workspaces, {wid}, sub, target
  if (!wid && method === 'GET') return s.workspaces.filter((w) => roleOf(s, w.id, email)).map((w) => view(s, w, email, projects));
  if (!wid && method === 'POST') {
    const name = String(b.name ?? '').trim();
    if (!name) throw new WorkspaceMockError(400, 'Workspace name must be 1-100 characters');
    if (b.acceptTerms !== true) throw new WorkspaceMockError(400, 'Agree to the terms of service to create a workspace');
    const w: MockWs = { id: 'ws_' + Math.random().toString(36).slice(2, 10), name, createdAt: iso(Date.now()), createdBy: email, limits: null, signals: 0, pausedReason: null, billing: null };
    s.workspaces.push(w); s.members[w.id] = [{ email, role: 'owner', createdAt: w.createdAt }];
    return done(view(s, w, email, projects));
  }
  if (!sub) {
    if (method === 'GET') return view(s, need(s, wid, email, 'member'), email, projects);
    if (method === 'PATCH') { const w = need(s, wid, email, 'admin'); w.name = String(b.name ?? w.name).trim() || w.name; return done(view(s, w, email, projects)); }
    if (method === 'DELETE') { need(s, wid, email, 'owner'); s.workspaces = s.workspaces.filter((w) => w.id !== wid); delete s.members[wid]; return done({ ok: true }); }
  }
  if (sub === 'members') {
    const w = need(s, wid, email, 'member');
    const list = (s.members[wid] ??= []);
    if (!target) return { members: list, invites: s.invites.filter((i) => i.workspaceId === wid) };
    const who = decodeURIComponent(target);
    const m = list.find((x) => x.email === who);
    if (!m) throw new WorkspaceMockError(404, 'Not a member');
    const owners = list.filter((x) => x.role === 'owner').length;
    if (method === 'PATCH') {
      need(s, wid, email, 'owner');
      const role = b.role as WorkspaceRole;
      if (m.role === 'owner' && role !== 'owner' && owners === 1) throw new WorkspaceMockError(400, 'A workspace needs at least one owner');
      m.role = role; return done(m);
    }
    if (method === 'DELETE') {
      if (who !== email) need(s, wid, email, m.role === 'owner' ? 'owner' : 'admin');
      if (m.role === 'owner' && owners === 1) throw new WorkspaceMockError(400, `${w.name} needs at least one owner`);
      s.members[wid] = list.filter((x) => x !== m); return done({ ok: true });
    }
  }
  if (sub === 'invites') {
    const w = need(s, wid, email, 'admin');
    if (method === 'DELETE') { s.invites = s.invites.filter((i) => !(i.id === target && i.workspaceId === wid)); return done({ ok: true }); }
    const to = String(b.email ?? '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw new WorkspaceMockError(400, 'Enter an email address');
    if (s.members[wid]?.some((m) => m.email === to)) throw new WorkspaceMockError(409, `${to} is already a member`);
    const role = (b.role as WorkspaceRole) ?? 'member';
    if (role === 'owner') need(s, wid, email, 'owner');
    const seats = limitsOf(s, w).seats;
    if (seats !== null && view(s, w, email, projects).usage.seats >= seats) throw new WorkspaceMockError(402, `${w.name}'s plan includes ${seats} seats`);
    const i: WorkspaceInvite = { id: 'inv_' + Math.random().toString(36).slice(2, 10), workspaceId: wid, workspaceName: w.name, email: to, role, invitedBy: email, createdAt: iso(Date.now()), expiresAt: iso(Date.now() + 14 * day) };
    s.invites.push(i); return done(i);
  }
  if (sub === 'billing-link') { need(s, wid, email, 'owner'); return { url: `${MOCK_BILLING_URL}?t=mock-${wid}` }; }
  if (sub === 'mcp' && method === 'PATCH') {
    const w = need(s, wid, email, 'admin');
    w.mcpEnabled = b.enabled === true;
    return done(view(s, w, email, projects));
  }
  if (sub === 'ai') {
    need(s, wid, email, method === 'GET' ? 'member' : 'admin');
    const ai = (s.ai[wid] ??= { keys: {}, modelId: 'claude-opus-5-5', effort: 'high', updatedBy: null, updatedAt: null });
    if (target === 'keys' || parts[3] === 'keys') {
      const p = parts[4] as AiProviderId;
      if (method === 'PUT') {
        const k = String(b.apiKey ?? '').trim();
        if (k.length < 20) throw new WorkspaceMockError(400, 'That doesn’t look like an API key');
        ai.keys[p] = { hint: k.slice(-4), setBy: email, setAt: iso(Date.now()) };
      } else if (method === 'DELETE') delete ai.keys[p];
    } else if (parts[3] === 'model' && method === 'PATCH') {
      if (typeof b.modelId === 'string') ai.modelId = b.modelId;
      if (typeof b.effort === 'string') ai.effort = b.effort as FixEffort;
      ai.updatedBy = email; ai.updatedAt = iso(Date.now());
    }
    save(s);
    return { keys: ai.keys, model: { modelId: ai.modelId, effort: ai.effort, updatedBy: ai.updatedBy, updatedAt: ai.updatedAt }, models: MODELS } satisfies WorkspaceAi;
  }
  throw new WorkspaceMockError(405, 'Method not allowed');
}

/** The platform admins' pages: /api/install/workspaces[/{wid}], /api/install/workspace-defaults. */
export function platformApi(method: string, parts: string[], body: unknown, email: string, projects: Project[]): unknown {
  const s = load(email);
  if (parts[1] === 'workspace-defaults') {
    if (method === 'PUT') { s.defaults = body as WorkspaceLimits; save(s); }
    return s.defaults;
  }
  const pv = (w: MockWs): PlatformWorkspace => {
    const v = view(s, w, email, projects);
    const ms = s.members[w.id] ?? [];
    return { id: w.id, name: w.name, createdAt: w.createdAt, createdBy: w.createdBy, owners: ms.filter((m) => m.role === 'owner').map((m) => m.email), members: ms.length, limits: w.limits, effectiveLimits: v.limits, usage: v.usage, pausedReason: w.pausedReason, billing: v.billing, terms: null };
  };
  if (!parts[2]) return s.workspaces.map(pv);
  const w = s.workspaces.find((x) => x.id === parts[2]);
  if (!w) throw new WorkspaceMockError(404, 'Workspace not found');
  if (method === 'PATCH') {
    const p = body as { limits?: WorkspaceLimits | null; pausedReason?: string | null };
    if (p.limits !== undefined) w.limits = p.limits === null ? null : { ...limitsOf(s, w), ...p.limits, features: { ...limitsOf(s, w).features, ...p.limits.features } };
    if (p.pausedReason !== undefined) w.pausedReason = p.pausedReason;
    const cap = limitsOf(s, w).monthlySignals;
    const over = cap !== null && w.signals >= cap;
    if (w.pausedReason === 'limit' && !over) w.pausedReason = null;
    else if (!w.pausedReason && over) w.pausedReason = 'limit';
    save(s);
  }
  return pv(w);
}
