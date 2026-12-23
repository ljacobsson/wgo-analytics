import { useEffect, useState } from 'react';
import { GitPullRequest, Loader2, Lock, MessagesSquare, Plus, Search } from 'lucide-react';
import type { DevSessionSummary } from '../../api/contract';
import { SCRATCHPAD } from '../../api/contract';
import { useCreateDevSession, useDevSessions } from '../../api/devSessions';
import { relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { navigate, useRoute, useSetParams } from '../../lib/router';
import { Button, Card, CopyButton, Dialog, EmptyState, ErrorState, Field, Segmented, SkeletonRows, useToast } from '../../ui/kit';
import { authorName, contributorNames, sessionHref, sessionPath, STATUS } from './shared';

type Tab = 'active' | 'attention' | 'done' | 'archived';
const TABS: Array<{ value: Tab; label: string }> = [{ value: 'active', label: 'Active' }, { value: 'attention', label: 'Needs you' }, { value: 'done', label: 'Done' }, { value: 'archived', label: 'Archived' }];
const STATUSES: Record<Tab, string | undefined> = { active: 'idea,ready,in_progress,in_review', attention: undefined, done: 'done', archived: 'archived' };
const AGES = [['', 'Any time'], ['1', 'Last 24 hours'], ['7', 'Last 7 days'], ['30', 'Last 30 days']] as const;
const EXAMPLES = [
  'Save this in WGO so I can continue with Claude later',
  'Pick up where I left off with ChatGPT earlier today',
  'Send it to the WGO agent and have it create a pull request',
];

const PAD_EXAMPLES = [
  'Put this in my scratchpad',
  'What’s in my scratchpad about pricing?',
  'Move that idea to my shop project',
];

/** Development sessions, most recently updated first. Filters live in the URL. */
export function SessionList() {
  const { project, home: around } = useProject();
  const pad = project.id === SCRATCHPAD.id;
  const home = pad ? around : project;
  const { params } = useRoute();
  const set = useSetParams();
  const tab = (TABS.some((t) => t.value === params.get('tab')) ? params.get('tab') : 'active') as Tab;
  const status = params.get('status') ?? '', agent = params.get('agent') ?? '', age = params.get('age') ?? '', q = params.get('q') ?? '', all = !pad && params.get('all') === '1';
  const [qIn, setQIn] = useState(q);
  useEffect(() => setQIn(q), [q]);
  const [since, setSince] = useState<string>();
  useEffect(() => setSince(age ? new Date(Date.now() - Number(age) * 86400e3).toISOString() : undefined), [age]);
  const [creating, setCreating] = useState(false);
  const list = useDevSessions(project.id, { q, agent, since, all, attention: tab === 'attention', status: tab === 'active' && status ? status : STATUSES[tab] });
  const sessions = list.data?.pages.flatMap((p) => p.sessions) ?? [];
  // what can be picked: the names seen so far, plus the one picked
  const agents = [...new Set([...sessions.flatMap((s) => s.contributors.map((c) => c.agent)).filter((a): a is string => !!a), ...(agent && agent !== 'people' ? [agent] : [])])].sort();
  const filtered = !!(q || agent || age || status);
  const select = 'field !h-8 !w-auto !py-0 text-[12.5px]';

  return (
    <div className="mx-auto max-w-[1100px] space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented<Tab> value={tab} onChange={(v) => set({ tab: v === 'active' ? null : v, status: null })} options={TABS} />
        <div className="relative w-full sm:w-60">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
          <input className="field !h-8 !pl-8 text-[12.5px]" placeholder="Search everything said…" aria-label="Search sessions" value={qIn}
            onChange={(e) => setQIn(e.target.value)} onBlur={() => set({ q: qIn.trim() || null })} onKeyDown={(e) => { if (e.key === 'Enter') set({ q: qIn.trim() || null }); }} />
        </div>
        {tab === 'active' && (
          <select className={select} aria-label="Status" value={status} onChange={(e) => set({ status: e.target.value || null })}>
            <option value="">Any status</option>
            {(['idea', 'ready', 'in_progress', 'in_review'] as const).map((s) => <option key={s} value={s}>{STATUS[s].label}</option>)}
          </select>
        )}
        <select className={select} aria-label="Contributor" value={agent} onChange={(e) => set({ agent: e.target.value || null })}>
          <option value="">Anyone</option>
          <option value="people">People, in WGO</option>
          {agents.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
        <select className={select} aria-label="Updated" value={age} onChange={(e) => set({ age: e.target.value || null })}>
          {AGES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        {home && (
          <select className={select} aria-label="Where" value={pad ? 'pad' : all ? 'all' : ''} onChange={(e) => {
            const p = new URLSearchParams(params);
            p.delete('all');
            if (e.target.value === 'all') p.set('all', '1');
            navigate(`${sessionPath(e.target.value === 'pad' ? SCRATCHPAD.id : home.id)}${p.size ? `?${p}` : ''}`);
          }}>
            <option value="">{home.name}</option>
            <option value="pad">{SCRATCHPAD.name}</option>
            <option value="all">Everything</option>
          </select>
        )}
        <Button size="sm" variant="primary" className="ml-auto" onClick={() => setCreating(true)}><Plus size={14} />{pad ? 'New thought' : 'New session'}</Button>
      </div>

      <Card className="overflow-hidden">
        {list.isPending ? <SkeletonRows n={5} h="h-14" />
          : list.isError ? <ErrorState error={list.error} retry={() => list.refetch()} />
            : sessions.length ? (
              <ul className="divide-y divide-line/60">{sessions.map((s) => <Row key={s.id} s={s} showProject={all} />)}</ul>
            ) : filtered || tab !== 'active' ? (
              <EmptyState icon={<MessagesSquare size={22} />} title={tab === 'attention' && !filtered ? 'Nothing waits for you' : 'No sessions here'}>
                {filtered ? 'Try other filters.' : tab === 'attention' ? 'Questions from assistants and pull requests to review show up here.' : `Sessions you mark as ${tab} show up here.`}
              </EmptyState>
            ) : pad ? <PadIntro pid={home?.id} /> : <Intro pid={project.id} />}
      </Card>
      {list.hasNextPage && <div className="text-center"><Button size="sm" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>Show more</Button></div>}
      {creating && <NewSession onClose={() => setCreating(false)} />}
    </div>
  );
}

function Row({ s, showProject }: { s: DevSessionSummary; showProject: boolean }) {
  const { email } = useProject();
  const st = STATUS[s.status];
  const Icon = s.agentWorking ? Loader2 : st.icon;
  const pr = s.pullRequests[0];
  const others = contributorNames(s.contributors.filter((c) => authorName(c, email) !== authorName(s.lastAuthor, email)), email);
  return (
    <li className="group relative flex flex-wrap items-start gap-x-4 gap-y-1.5 px-4 py-3 transition-colors hover:bg-[var(--hl)]">
      <div className="flex-fill flex gap-3">
        <Icon size={16} className={`mt-0.5 shrink-0 ${s.agentWorking ? 'animate-spin text-accent' : st.color}`} aria-hidden />
        <div className="min-w-0 flex-1">
          <a href={sessionHref(s.projectId, s.id)} className="block text-[13.5px] font-medium after:absolute after:inset-0 group-hover:text-accent [overflow-wrap:anywhere]">{s.title}{!s.shared && <Lock size={12} aria-label="Private" className="ml-1.5 inline align-[-1px] text-faint" />}</a>
          <p className="mt-0.5 line-clamp-2 text-[12.5px] text-muted [overflow-wrap:anywhere]">{s.preview.replace(/[*#`]+/g, '')}</p>
          <p className="mt-1 text-[12px] text-faint">
            {[showProject && s.projectName, s.agentWorking ? 'The GitHub Agent is working on it' : st.label, `updated ${relTime(s.updatedAt)} by ${authorName(s.lastAuthor, email).replace(/^You$/, 'you')}`,
              others && `with ${others.replace(/^You\b/, 'you')}`, s.counts.requirements > 0 && `${s.counts.requirementsDone} of ${s.counts.requirements} requirements done`].filter(Boolean).join(' · ')}
          </p>
        </div>
      </div>
      {(s.attention.length > 0 || pr) && (
        <div className="ml-7 text-[12.5px] sm:ml-0 sm:text-right">
          {s.attention.map((a) => <p key={a} className="text-warn">{a}</p>)}
          {pr && <a href={pr.url} target="_blank" rel="noreferrer" className="relative z-10 inline-flex items-center gap-1 text-accent hover:underline"><GitPullRequest size={12} />#{pr.number}{pr.state ? ` ${pr.state}` : ''}</a>}
        </div>
      )}
    </li>
  );
}

function Intro({ pid }: { pid: string }) {
  return (
    <div className="mx-auto max-w-xl px-5 py-10 text-[13px] leading-relaxed text-muted">
      <h2 className="text-[16px] font-semibold text-fg">Start with one assistant, continue with another</h2>
      <p className="mt-2">A development session keeps an idea, the decisions about it and what’s been done, so ChatGPT, Claude Code and WGO’s GitHub Agent all know where things stand. A session is private to you until you share it, and nothing changes your code until you ask for that.</p>
      <p className="mt-4 font-medium text-fg">Say something like</p>
      <Examples list={EXAMPLES} />
      <p className="mt-4">Your assistant needs to be <a className="text-accent hover:underline" href={`#/p/${pid}/mcp`}>connected to WGO</a> first. You can also start a session here with <span className="text-fg">New session</span>.</p>
    </div>
  );
}

function Examples({ list }: { list: string[] }) {
  return (
    <ul className="mt-2 space-y-1.5">
      {list.map((e) => <li key={e} className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2"><span className="flex-fill">{e}</span><CopyButton text={e} /></li>)}
    </ul>
  );
}

function PadIntro({ pid }: { pid?: string }) {
  return (
    <div className="mx-auto max-w-xl px-5 py-10 text-[13px] leading-relaxed text-muted">
      <h2 className="text-[16px] font-semibold text-fg">For thoughts that don’t belong to a project</h2>
      <p className="mt-2">Keep any idea here, however rough. Only you and your assistants see it, and it stays until you delete it. When something becomes real work, move it to a project.</p>
      <p className="mt-4 font-medium text-fg">Say something like</p>
      <Examples list={PAD_EXAMPLES} />
      <p className="mt-4">{pid ? <>Your assistant needs to be <a className="text-accent hover:underline" href={`#/p/${pid}/mcp`}>connected to WGO</a> first. You can also write here with <span className="text-fg">New thought</span>.</> : <>Write the first one with <span className="text-fg">New thought</span>.</>}</p>
    </div>
  );
}

function NewSession({ onClose }: { onClose: () => void }) {
  const { project } = useProject();
  const pad = project.id === SCRATCHPAD.id;
  const toast = useToast();
  const create = useCreateDevSession(project.id);
  const [title, setTitle] = useState('');
  const [idea, setIdea] = useState('');
  const ok = !!title.trim() && !!idea.trim() && !create.isPending;
  const submit = () => create.mutate({ title, idea }, {
    onSuccess: (s) => { onClose(); navigate(sessionPath(project.id, s.id)); },
    onError: (e) => toast({ title: 'Not saved', body: (e as Error).message, tone: 'bad' }),
  });
  return (
    <Dialog open onClose={onClose} title={pad ? 'New thought' : 'New development session'} width={560}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!ok} onClick={submit}>{pad ? 'Save' : 'Create session'}</Button></>}>
      <div className="space-y-3">
        <Field label="Title"><input autoFocus className="field" maxLength={200} value={title} placeholder={pad ? 'A newsletter about slow software' : 'Remember the selected date range'} onChange={(e) => setTitle(e.target.value)} /></Field>
        <Field label={pad ? 'What’s on your mind?' : 'The idea or problem'} hint={pad ? 'Vague is fine. Only you and your assistants see it.' : 'Vague is fine. Only you and your assistants see it until you share it.'}>
          <textarea className="field min-h-32" maxLength={20000} value={idea} onChange={(e) => setIdea(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && ok) submit(); }} />
        </Field>
      </div>
    </Dialog>
  );
}
