import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, Check, CreditCard, KeyRound, LogOut, Moon, PauseCircle, Sun, Trash2, UserPlus, Users, X } from 'lucide-react';
import type { AiProviderId, FixEffort, Workspace, WorkspaceFeature, WorkspaceInvite, WorkspaceRole } from '../api/contract';
import { AI_PROVIDERS, FIX_EFFORTS, WORKSPACE_FEATURES } from '../api/contract';
import {
  useAnswerInvite, useBillingLink, useCreateWorkspace, useDeleteWorkspace, useDeleteWorkspaceKey, useInviteToWorkspace, useRemoveWorkspaceMember,
  useRenameWorkspace, useRevokeInvite, useSaveWorkspaceKey, useSaveWorkspaceModel, useSetMemberRole, useWorkspaceAi, useWorkspaceMembers,
} from '../api/workspaces';
import { useFeatures, useMe } from '../api/hooks';
import { getConfig } from '../api/config';
import { signOut } from '../auth/cognito';
import { cn, fmtNum, relTime } from '../lib/format';
import { navigate } from '../lib/router';
import { useTheme } from '../shell/Shell';
import { Button, Card, CardHeader, Dialog, EmptyState, ErrorState, Field, Segmented, Skeleton, useToast } from '../ui/kit';
import { LogoLockup } from '../ui/Logo';
import { AiSearchAdmin } from './aiSearch/Providers';

/*
 * Workspaces mode (RuntimeConfig.workspaces): a workspace holds projects and the people who see them. These pages are
 * only reachable in that mode.
 */

const ROLE_LABEL: Record<WorkspaceRole, string> = { owner: 'Owner', admin: 'Admin', member: 'Member' };
const ROLE_NOTE: Record<WorkspaceRole, string> = {
  owner: 'Everything, including billing, roles and deleting the workspace',
  admin: 'Projects, members and AI keys',
  member: 'Sees every project in the workspace',
};
const FEATURE_LABEL: Record<WorkspaceFeature, string> = {
  fixAgent: 'GitHub Agent', siteReview: 'Site reviews', aiSearch: 'AI search', googleAds: 'Google Ads', outreach: 'Outreach', recordings: 'Session recordings',
};
/** When an invite expires: "in 14 days", "tomorrow", "today". */
const expiry = (at: string) => {
  const days = Math.floor((Date.parse(at) - Date.now()) / 86400e3);
  return days > 1 ? `in ${days} days` : days === 1 ? 'tomorrow' : 'today';
};
const atLeast = (r: WorkspaceRole, min: WorkspaceRole) => ['member', 'admin', 'owner'].indexOf(r) >= ['member', 'admin', 'owner'].indexOf(min);
export const workspaceHref = (wid: string, tab?: string) => `/w/${wid}${tab && tab !== 'general' ? `/${tab}` : ''}`;

/** The pages around the menu-less workspace screens: logo, theme, who's signed in. */
function Frame({ email, back, children }: { email: string; back?: ReactNode; children: ReactNode }) {
  const [theme, toggleTheme] = useTheme();
  return (
    <div className="bg-atmos h-full overflow-y-auto">
      <header className="sticky top-0 z-30 border-b border-line bg-[color-mix(in_srgb,var(--bg)_70%,transparent)] backdrop-blur-xl">
        <div className="mx-auto flex h-14 w-full max-w-[1080px] items-center justify-between gap-3 px-4 md:px-6">
          <div className="flex items-center gap-4"><LogoLockup size={30} />{back}</div>
          <div className="flex items-center gap-2">
            <button onClick={toggleTheme} title="Toggle theme" className="grid h-8 w-8 place-items-center rounded-lg border border-line bg-[var(--hl)] text-muted hover:text-fg cursor-pointer">{theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}</button>
            <span className="hidden max-w-[220px] truncate text-[12px] text-muted sm:block" title={email}>{email}</span>
            <button onClick={() => void signOut()} title="Sign out" className="grid h-8 w-8 place-items-center rounded-lg text-faint hover:text-fg cursor-pointer"><LogOut size={15} /></button>
          </div>
        </div>
      </header>
      <main className="page-in mx-auto w-full max-w-[1080px] p-4 md:p-6">{children}</main>
    </div>
  );
}

// ---------------------------------------------------------------- invites and the first workspace

/** Invites waiting for the signed-in person: join or decline. */
export function InvitesCard({ invites }: { invites: WorkspaceInvite[] }) {
  const answer = useAnswerInvite();
  const toast = useToast();
  if (!invites.length) return null;
  const go = (i: WorkspaceInvite, accept: boolean) => answer.mutate({ id: i.id, accept }, {
    onSuccess: () => toast({ title: accept ? `You joined ${i.workspaceName}` : 'Invite declined', tone: 'good' }),
    onError: (er) => toast({ title: accept ? 'Couldn’t join' : 'Couldn’t decline', body: (er as Error).message, tone: 'bad' }),
  });
  return (
    <Card>
      <CardHeader title={invites.length === 1 ? 'You’re invited to a workspace' : 'You’re invited to workspaces'} sub="Join to see its projects." />
      <div className="divide-y divide-line/60 border-t border-line">
        {invites.map((i) => (
          <div key={i.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-[13px]">
            <Users size={15} className="text-faint" />
            <span className="min-w-0 flex-1"><span className="font-medium">{i.workspaceName}</span>
              <span className="text-muted"> as {ROLE_LABEL[i.role].toLowerCase()}, from {i.invitedBy}</span>
              <span className="block text-[11.5px] text-faint">Expires {expiry(i.expiresAt)}</span></span>
            <Button variant="ghost" size="sm" disabled={answer.isPending} onClick={() => go(i, false)}>Decline</Button>
            <Button variant="primary" size="sm" disabled={answer.isPending} onClick={() => go(i, true)}>Join</Button>
          </div>
        ))}
      </div>
    </Card>
  );
}

/** Someone without a workspace: join one they're invited to, or create their own. */
export function WelcomePage({ email }: { email: string }) {
  const me = useMe();
  const invites = me.data?.invites ?? [];
  const another = !!me.data?.workspaces?.length;
  const create = useCreateWorkspace();
  const [name, setName] = useState(() => `${email.split('@')[0]}’s workspace`);
  return (
    <Frame email={email} back={another ? <a href="#/projects" className="flex items-center gap-1.5 text-[12.5px] text-muted hover:text-fg"><ArrowLeft size={14} />All projects</a> : undefined}>
      <div className="mx-auto max-w-[640px] space-y-6 py-8">
        <div>
          <h1 className="text-[28px] font-semibold tracking-tight">{another ? 'New workspace' : 'Welcome to WGO'}</h1>
          <p className="mt-2 text-[14px] text-muted">
            A workspace holds your projects and the people who see them. {invites.length ? 'Join the workspace you’re invited to, or create your own.' : 'Create one to add your first project; you can invite teammates to it later.'}
          </p>
        </div>
        <InvitesCard invites={invites} />
        <Card>
          <CardHeader title="Create a workspace" sub="You become its owner." />
          <form className="flex gap-3 px-4 pb-4" onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(name.trim(), { onSuccess: () => navigate('/new', true) }); }}>
            <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme" maxLength={100} />
            <Button variant="primary" disabled={!name.trim() || create.isPending}>{create.isPending ? 'Creating…' : 'Create workspace'}</Button>
          </form>
          {create.isError && <p className="px-4 pb-4 text-[13px] text-bad">{(create.error as Error).message}</p>}
        </Card>
      </div>
    </Frame>
  );
}

// ---------------------------------------------------------------- a workspace's settings

const TABS = [{ value: 'general', label: 'General' }, { value: 'members', label: 'Members' }, { value: 'ai', label: 'AI' }, { value: 'usage', label: 'Usage and plan' }] as const;
type Tab = (typeof TABS)[number]['value'];

export function WorkspacePage({ wid, tab, email }: { wid: string; tab?: string; email: string }) {
  const me = useMe();
  const w = me.data?.workspaces?.find((x) => x.id === wid);
  const t: Tab = TABS.some((x) => x.value === tab) ? (tab as Tab) : 'general';
  const back = <a href="#/projects" className="flex items-center gap-1.5 text-[12.5px] text-muted hover:text-fg"><ArrowLeft size={14} />All projects</a>;
  if (!w) return <Frame email={email} back={back}><EmptyState title="Workspace not found">You’re not a member of this workspace, or it was deleted.</EmptyState></Frame>;
  return (
    <Frame email={email} back={back}>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">{w.name}</h1>
          <p className="mt-1 text-[13px] text-muted">{w.role === 'owner' ? 'You own this workspace.' : w.role === 'admin' ? 'You’re an admin of this workspace.' : 'You’re a member of this workspace.'}</p>
        </div>
        <Segmented<Tab> value={t} onChange={(v) => navigate(workspaceHref(wid, v), true)} options={TABS.map((x) => ({ value: x.value, label: x.label }))} />
      </div>
      <PausedNote w={w} />
      {t === 'general' && <General w={w} />}
      {t === 'members' && <Members w={w} email={email} />}
      {t === 'ai' && <AiTab w={w} />}
      {t === 'usage' && <Usage w={w} />}
    </Frame>
  );
}

/** Collection is paused for every project of the workspace. */
export function PausedNote({ w, compact }: { w: Workspace; compact?: boolean }) {
  if (!w.pausedReason) return null;
  const why = w.pausedReason === 'limit'
    ? `${w.name} used this month’s ${fmtNum(w.limits.monthlySignals ?? 0)} signals, so its projects stopped collecting data. It starts again next month${w.billing?.manageable ? ', or when the plan includes more' : ''}.`
    : `Data collection is paused for every project in ${w.name} (${w.pausedReason}).`;
  return (
    <div className={cn('flex flex-wrap items-center gap-2 rounded-xl border border-bad/30 bg-bad/10 px-4 py-2.5 text-[13px]', compact ? 'mb-4' : 'mb-5')}>
      <PauseCircle size={16} className="text-bad" />
      <span className="flex-1">{why} New events, recordings, traces, logs and metrics aren’t stored.</span>
      {compact && <a className="text-accent hover:underline" href={'#' + workspaceHref(w.id, 'usage')}>See usage</a>}
    </div>
  );
}

function General({ w }: { w: Workspace }) {
  const me = useMe();
  const toast = useToast();
  const rename = useRenameWorkspace(w.id);
  const del = useDeleteWorkspace(w.id);
  const [name, setName] = useState(w.name);
  const [confirm, setConfirm] = useState(false);
  const [typed, setTyped] = useState('');
  useEffect(() => setName(w.name), [w.name]);
  const admin = atLeast(w.role, 'admin');
  const projects = (me.data?.projects ?? []).filter((p) => p.workspaceId === w.id);
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="Name" sub="Shown in the project switcher and in invites" />
        <form className="flex gap-3 px-4 pb-4" onSubmit={(e) => { e.preventDefault(); if (name.trim() && name !== w.name) rename.mutate(name.trim(), { onSuccess: () => toast({ title: 'Workspace renamed', tone: 'good' }), onError: (er) => toast({ title: 'Couldn’t rename', body: (er as Error).message, tone: 'bad' }) }); }}>
          <input className="field" disabled={!admin} value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
          <Button variant="primary" disabled={!admin || !name.trim() || name === w.name || rename.isPending}>Save</Button>
        </form>
        <div className="border-t border-line px-4 py-3 text-[12px] text-faint">Workspace ID <span className="ml-1 font-mono text-muted">{w.id}</span>{!admin && <span className="ml-3">Owners and admins change settings.</span>}</div>
      </Card>

      <Card>
        <CardHeader title="Projects" sub={`${projects.length} project${projects.length === 1 ? '' : 's'}${w.limits.projects !== null ? ` of ${w.limits.projects} the plan includes` : ''}`}
          right={admin ? <Button size="sm" variant="primary" onClick={() => navigate(`/new?w=${w.id}`)}>New project</Button> : undefined} />
        <div className="divide-y divide-line/60 border-t border-line">
          {projects.map((p) => (
            <a key={p.id} href={`#/p/${p.id}/overview`} className="flex items-center gap-3 px-4 py-2.5 text-[13px] hover:bg-[var(--hl)]">
              <span className="flex-1 truncate">{p.name}</span><span className="text-[12px] text-faint">Created {relTime(p.createdAt)}</span>
            </a>
          ))}
          {!projects.length && <p className="px-4 py-3 text-[13px] text-muted">No projects yet.</p>}
        </div>
      </Card>

      {w.role === 'owner' && (
        <Card>
          <CardHeader title="Delete workspace" sub="Deletes every project in it, with all their data, and its AI keys" />
          <div className="px-4 pb-4"><Button variant="danger" onClick={() => setConfirm(true)}><Trash2 size={14} />Delete workspace</Button></div>
        </Card>
      )}
      <Dialog open={confirm} onClose={() => setConfirm(false)} title={`Delete ${w.name}?`}
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="danger" disabled={typed !== w.name || del.isPending} onClick={() => del.mutate(undefined, {
            onSuccess: () => { setConfirm(false); toast({ title: `${w.name} was deleted`, tone: 'good' }); navigate('/projects', true); },
            onError: (er) => toast({ title: 'Couldn’t delete', body: (er as Error).message, tone: 'bad' }),
          })}>{del.isPending ? 'Deleting…' : 'Delete for good'}</Button></>}>
        <div className="space-y-3 text-[13px] text-muted">
          <p>{projects.length ? `Its ${projects.length} project${projects.length === 1 ? '' : 's'}, with all their data and settings, are deleted for good.` : 'It has no projects.'} Members lose access, and its AI keys are deleted.{w.billing?.plan ? ' Its plan is canceled.' : ''}</p>
          <Field label={`Type ${w.name} to confirm`}><input className="field" value={typed} onChange={(e) => setTyped(e.target.value)} /></Field>
        </div>
      </Dialog>
    </div>
  );
}

function Members({ w, email }: { w: Workspace; email: string }) {
  const toast = useToast();
  const list = useWorkspaceMembers(w.id);
  const invite = useInviteToWorkspace(w.id);
  const revoke = useRevokeInvite(w.id);
  const setRole = useSetMemberRole(w.id);
  const remove = useRemoveWorkspaceMember(w.id);
  const [inv, setInv] = useState('');
  const [role, setInvRole] = useState<WorkspaceRole>('member');
  const admin = atLeast(w.role, 'admin');
  const owner = w.role === 'owner';
  const roles: WorkspaceRole[] = owner ? ['member', 'admin', 'owner'] : ['member', 'admin'];
  const fail = (title: string) => (er: unknown) => toast({ title, body: (er as Error).message, tone: 'bad' });
  const seats = w.limits.seats;
  const full = seats !== null && w.usage.seats >= seats;
  const leave = () => remove.mutate(email, { onSuccess: () => { toast({ title: `You left ${w.name}`, tone: 'good' }); navigate('/projects', true); }, onError: fail('Couldn’t leave') });
  return (
    <div className="space-y-4">
      {admin && (
        <Card>
          <CardHeader title="Invite someone" sub={`They get an email with a link and join when they sign in with that address.${seats !== null ? ` ${w.usage.seats} of ${seats} seats used (members and open invites).` : ''}`} />
          <form className="flex flex-wrap gap-3 px-4 pb-4" onSubmit={(e) => {
            e.preventDefault(); const v = inv.trim(); if (!v) return;
            invite.mutate({ email: v, role }, { onSuccess: () => { setInv(''); toast({ title: `Invite sent to ${v}`, tone: 'good' }); }, onError: fail('Invite failed') });
          }}>
            <input className="field min-w-[220px] flex-1" type="email" placeholder="teammate@company.com" value={inv} onChange={(e) => setInv(e.target.value)} />
            <select className="field !w-36" value={role} onChange={(e) => setInvRole(e.target.value as WorkspaceRole)} aria-label="Role">
              {roles.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
            </select>
            <Button variant="primary" disabled={!inv.trim() || invite.isPending || full}><UserPlus size={14} />Invite</Button>
          </form>
          {full && <p className="-mt-2 px-4 pb-4 text-[12.5px] text-warn">Every seat is taken.{owner && w.billing?.manageable ? ' A bigger plan has more.' : ''}</p>}
          <div className="grid gap-1 border-t border-line px-4 py-3 text-[12px] text-faint sm:grid-cols-3">
            {(['owner', 'admin', 'member'] as WorkspaceRole[]).map((r) => <span key={r}><span className="text-muted">{ROLE_LABEL[r]}:</span> {ROLE_NOTE[r]}</span>)}
          </div>
        </Card>
      )}

      <Card>
        <CardHeader title="Members" sub="Everyone here sees every project in the workspace." />
        <div className="divide-y divide-line/60 border-t border-line">
          {list.isPending ? <div className="space-y-2 p-4"><Skeleton className="h-8" /><Skeleton className="h-8" /></div>
            : list.isError ? <div className="p-4"><ErrorState error={list.error} retry={() => list.refetch()} /></div>
              : list.data.members.map((m) => (
                <div key={m.email} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-[var(--line-strong)] text-[11px] font-semibold">{m.email.slice(0, 1).toUpperCase()}</span>
                  <span className="min-w-0 flex-1 truncate">{m.email}{m.email === email && <span className="ml-2 text-faint">(you)</span>}</span>
                  <span className="hidden text-[12px] text-faint sm:block">Joined {relTime(m.createdAt)}</span>
                  {owner && m.email !== email ? (
                    <select className="field !w-28 !py-1 text-[12.5px]" value={m.role} aria-label={`Role of ${m.email}`}
                      onChange={(e) => setRole.mutate({ email: m.email, role: e.target.value as WorkspaceRole }, { onError: fail('Couldn’t change the role') })}>
                      {(['member', 'admin', 'owner'] as WorkspaceRole[]).map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
                    </select>
                  ) : <span className="w-28 text-[12.5px] text-muted">{ROLE_LABEL[m.role]}</span>}
                  {m.email === email
                    ? <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={leave}>Leave</Button>
                    : admin && (owner || m.role !== 'owner')
                      ? <button onClick={() => remove.mutate(m.email, { onError: fail('Couldn’t remove') })} className="rounded-md p-1.5 text-faint hover:bg-bad/15 hover:text-bad cursor-pointer" title={`Remove ${m.email}`}><Trash2 size={14} /></button>
                      : <span className="w-7" />}
                </div>
              ))}
        </div>
      </Card>

      {!!list.data?.invites.length && (
        <Card>
          <CardHeader title="Open invites" sub="Each one holds a seat until it’s accepted, declined or expires." />
          <div className="divide-y divide-line/60 border-t border-line">
            {list.data.invites.map((i) => (
              <div key={i.id} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
                <span className="min-w-0 flex-1 truncate">{i.email}<span className="text-faint"> as {ROLE_LABEL[i.role].toLowerCase()}, invited by {i.invitedBy}</span></span>
                <span className="hidden text-[12px] text-faint sm:block">Expires {expiry(i.expiresAt)}</span>
                {admin && <Button size="sm" variant="ghost" disabled={revoke.isPending} onClick={() => revoke.mutate(i.id, { onError: fail('Couldn’t revoke') })}>Revoke</Button>}
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the workspace's own AI

const KEY_USE: Record<AiProviderId, string> = {
  anthropic: 'Every AI feature: the GitHub Agent, site reviews, Google Ads plans, outreach posts and AI search with Claude.',
  openai: 'AI search with ChatGPT only.',
  gemini: 'AI search with Gemini only.',
};

function AiTab({ w }: { w: Workspace }) {
  const ai = useWorkspaceAi(w.id);
  const aiSearch = useFeatures().aiSearch && w.features.aiSearch;
  const admin = atLeast(w.role, 'admin');
  if (ai.isError) return <ErrorState error={ai.error} retry={() => ai.refetch()} />;
  if (!ai.data) return <div className="space-y-4"><Skeleton className="h-44" /><Skeleton className="h-32" /></div>;
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="API keys" sub="AI features run on your own keys and are billed by the provider to you, never through WGO. Keys are kept in AWS Secrets Manager and never shown again." />
        <div className="divide-y divide-line/60 border-t border-line">
          {AI_PROVIDERS.map((p) => <KeyRow key={p.id} wid={w.id} provider={p.id} info={ai.data.keys[p.id]} admin={admin} />)}
        </div>
      </Card>
      <ModelCard w={w} admin={admin} />
      {aiSearch && admin && (
        <div className="space-y-2 pt-2">
          <h2 className="text-[15px] font-semibold tracking-tight">AI search</h2>
          <p className="text-[12.5px] text-muted">Which models the workspace’s projects may ask, and a monthly budget per provider. The keys are the ones above.</p>
          <AiSearchAdmin workspaceId={w.id} />
        </div>
      )}
    </div>
  );
}

function KeyRow({ wid, provider, info, admin }: { wid: string; provider: AiProviderId; info?: { hint: string; setBy: string; setAt: string }; admin: boolean }) {
  const p = AI_PROVIDERS.find((x) => x.id === provider)!;
  const save = useSaveWorkspaceKey(wid);
  const del = useDeleteWorkspaceKey(wid);
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  const submit = () => save.mutate({ provider, apiKey: key.trim() }, {
    onSuccess: () => { setKey(''); setEditing(false); toast({ title: `${p.label} key saved`, body: `${p.label} accepted it.`, tone: 'good' }); },
    onError: (er) => toast({ title: `Couldn’t save the ${p.label} key`, body: (er as Error).message, tone: 'bad' }),
  });
  return (
    <div className="space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <span className="w-24 font-medium">{p.label}</span>
        {info && !editing ? (<>
          <KeyRound size={14} className="text-faint" /><span className="font-mono text-[12.5px]">…{info.hint}</span>
          <span className="text-[12px] text-faint">saved by {info.setBy} {relTime(info.setAt)}</span>
          {admin && <span className="ml-auto flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>Replace</Button>
            <Button size="sm" variant="ghost" disabled={del.isPending} onClick={() => del.mutate(provider, { onError: (er) => toast({ title: 'Couldn’t remove the key', body: (er as Error).message, tone: 'bad' }) })}>Remove</Button>
          </span>}
        </>) : admin ? (
          <form className="flex min-w-[260px] flex-1 gap-2" onSubmit={(e) => { e.preventDefault(); if (key.trim()) submit(); }}>
            <input className="field font-mono text-[12px]" type="password" autoComplete="off" placeholder={p.keyPlaceholder} value={key} onChange={(e) => setKey(e.target.value)} aria-label={`${p.label} API key`} />
            {info && <Button variant="ghost" type="button" onClick={() => { setEditing(false); setKey(''); }}>Cancel</Button>}
            <Button variant="primary" disabled={!key.trim() || save.isPending}>{save.isPending ? 'Checking…' : 'Save'}</Button>
          </form>
        ) : <span className="text-[12.5px] text-faint">Not set. Owners and admins add it.</span>}
      </div>
      <p className="text-[12px] text-faint sm:pl-[108px]">{KEY_USE[provider]}{provider === 'anthropic' && p.keyNote ? ` ${p.keyNote}` : ''} <a className="text-accent hover:underline" href={p.keysUrl} target="_blank" rel="noreferrer">Create a key</a></p>
    </div>
  );
}

function ModelCard({ w, admin }: { w: Workspace; admin: boolean }) {
  const ai = useWorkspaceAi(w.id).data!;
  const save = useSaveWorkspaceModel(w.id);
  const toast = useToast();
  const [modelId, setModelId] = useState(ai.model.modelId);
  const [effort, setEffort] = useState<FixEffort>(ai.model.effort);
  useEffect(() => { setModelId(ai.model.modelId); setEffort(ai.model.effort); }, [ai.model.modelId, ai.model.effort]);
  const dirty = modelId !== ai.model.modelId || effort !== ai.model.effort;
  const pick = ai.models.find((m) => m.modelId === modelId);
  return (
    <Card>
      <CardHeader title="Model" sub="The Claude model the GitHub Agent, site reviews, Google Ads plans and outreach posts use, on the Anthropic key above." />
      <div className="grid gap-4 px-4 pb-4 sm:grid-cols-[1fr_auto]">
        <Field label="Model" hint={pick?.note}>
          <select className="field" disabled={!admin} value={modelId} onChange={(e) => setModelId(e.target.value)}>
            {ai.models.map((m) => <option key={m.modelId} value={m.modelId}>{m.label}{m.pricePerMTok ? ` ($${m.pricePerMTok[0]} / $${m.pricePerMTok[1]} per 1M tokens)` : ''}</option>)}
            {!ai.models.some((m) => m.modelId === modelId) && <option value={modelId}>{modelId}</option>}
          </select>
        </Field>
        <Field label="Effort">
          <select className="field !w-36" disabled={!admin} value={effort} onChange={(e) => setEffort(e.target.value as FixEffort)}>
            {FIX_EFFORTS.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
        </Field>
      </div>
      <div className="flex items-center gap-3 border-t border-line px-4 py-3">
        <span className="text-[12px] text-faint">{ai.model.updatedBy ? `Changed by ${ai.model.updatedBy} ${relTime(ai.model.updatedAt!)}.` : ''}{!ai.keys.anthropic ? ' Add an Anthropic key above to use AI features.' : ''}</span>
        {admin && <Button className="ml-auto" variant="primary" disabled={!dirty || save.isPending}
          onClick={() => save.mutate({ modelId, effort }, { onSuccess: () => toast({ title: 'Model saved', tone: 'good' }), onError: (er) => toast({ title: 'Couldn’t save the model', body: (er as Error).message, tone: 'bad' }) })}>Save</Button>}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- usage, limits and the plan

function Meter({ label, used, limit, note }: { label: string; used: number; limit: number | null; note?: string }) {
  const share = limit ? Math.min(1, used / limit) : 0;
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3 text-[12.5px]">
        <span className="text-muted">{label}</span>
        <span className="tnum"><span className="font-medium text-fg">{fmtNum(used)}</span> <span className="text-faint">{limit === null ? 'no limit' : `of ${fmtNum(limit)}`}</span></span>
      </div>
      {limit !== null && <div className="h-1.5 overflow-hidden rounded-full bg-[var(--hl)]">
        <div className={cn('h-full rounded-full', share >= 1 ? 'bg-bad' : share >= 0.8 ? 'bg-warn' : 'bg-accent')} style={{ width: `${share * 100}%` }} />
      </div>}
      {note && <div className="text-[11.5px] text-faint">{note}</div>}
    </div>
  );
}

function Usage({ w }: { w: Workspace }) {
  const link = useBillingLink(w.id);
  const toast = useToast();
  const billingUrl = (() => { try { return getConfig().billingUrl; } catch { return undefined; } })();
  const install = useFeatures();
  const openBilling = () => link.mutate(undefined, {
    onSuccess: ({ url }) => { window.location.href = url; },
    onError: (er) => toast({ title: 'Couldn’t open billing', body: (er as Error).message, tone: 'bad' }),
  });
  const month = new Date(`${w.usage.month}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const installOn = (f: WorkspaceFeature) => f === 'outreach' || f === 'recordings' || install[f];
  return (
    <div className="space-y-4">
      {(w.billing || billingUrl) && (
        <Card>
          <CardHeader title="Plan" sub={w.billing?.plan ? `${w.name} is on the ${w.billing.plan} plan.` : 'The plan sets what the workspace includes each month.'}
            right={billingUrl && w.role === 'owner' ? <Button variant="primary" disabled={link.isPending} onClick={openBilling}><CreditCard size={14} />{link.isPending ? 'Opening…' : 'Plan and billing'}</Button> : undefined} />
          {(w.billing?.status || (billingUrl && w.role !== 'owner')) && (
            <div className="space-y-1 px-4 pb-4 text-[12.5px]">
              {w.billing?.status && <p className="text-warn">{w.billing.status}</p>}
              {billingUrl && w.role !== 'owner' && <p className="text-faint">Owners change the plan.</p>}
            </div>
          )}
        </Card>
      )}
      <Card>
        <CardHeader title="Usage" sub={`${month}, counted ${w.usage.checkedAt ? relTime(w.usage.checkedAt) : 'soon'}`} />
        <div className="grid gap-5 px-4 pb-4 sm:grid-cols-3">
          <Meter label="Signals this month" used={w.usage.signals} limit={w.limits.monthlySignals}
            note="Events, recordings, spans, logs and metric points. Collection pauses at the limit until next month." />
          <Meter label="Projects" used={w.usage.projects} limit={w.limits.projects} />
          <Meter label="Seats" used={w.usage.seats} limit={w.limits.seats} note="Members and open invites" />
        </div>
      </Card>
      <Card>
        <CardHeader title="What’s included" />
        <div className="grid gap-2 px-4 pb-4 text-[13px] sm:grid-cols-2">
          <div className="text-muted">Raw data kept for up to <span className="text-fg">{w.limits.retentionDays === null ? 'the longest retention there is' : `${w.limits.retentionDays} days`}</span></div>
          <div />
          {WORKSPACE_FEATURES.map((f) => {
            const on = w.features[f];
            return (
              <div key={f} className={cn('flex items-center gap-2', on ? 'text-fg' : 'text-faint')}>
                {on ? <Check size={14} className="text-good" /> : <X size={14} />}{FEATURE_LABEL[f]}
                {!on && !installOn(f) && <span className="text-[11.5px]">(not on for this WGO)</span>}
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}
