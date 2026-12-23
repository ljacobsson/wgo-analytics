import { useState, type ReactNode } from 'react';
import { ArrowLeft, Bot, Check, ChevronDown, ExternalLink, FolderInput, GitMerge, GitPullRequest, GitPullRequestClosed, Loader2, Lock, Pencil, Play, Trash2, Users } from 'lucide-react';
import type { DevItem, DevSession, DevSessionStatus, DevSessionUpdateInput } from '../../api/contract';
import { DEV_SESSION_STATUSES, SCRATCHPAD } from '../../api/contract';
import { useDeleteDevSession, useDevSession, useDispatchDevSession, useMoveDevSession, useUpdateDevSession } from '../../api/devSessions';
import { useCancelFix, useFeatures, useFixSettings } from '../../api/hooks';
import { cn, fmtDateTime, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { navigate } from '../../lib/router';
import { Button, Card, CardHeader, CopyButton, Dialog, ErrorState, Field, Skeleton, useToast } from '../../ui/kit';
import { authorName, contributorNames, itemsOf, REFERENCE_LABEL, referenceHref, RichText, sessionHref, sessionPath, STATUS } from './shared';
import { Timeline } from './Timeline';

type Update = (b: DevSessionUpdateInput, done?: () => void) => void;

export function SessionDetail({ id }: { id: string }) {
  const { project } = useProject();
  const toast = useToast();
  const q = useDevSession(project.id, id);
  const save = useUpdateDevSession(project.id, id);
  const update: Update = (b, done) => save.mutate(b, { onSuccess: done, onError: (e) => toast({ title: 'Not saved', body: (e as Error).message.split(' The summary now:')[0], tone: 'bad' }) });
  const back = <a href={sessionHref(project.id)} className="inline-flex items-center gap-1 text-[12.5px] text-muted hover:text-fg"><ArrowLeft size={14} />{project.id === SCRATCHPAD.id ? SCRATCHPAD.name : 'All sessions'}</a>;
  if (q.isPending) return <div className="mx-auto max-w-[1300px] space-y-3">{back}<Skeleton className="h-12" /><Skeleton className="h-80" /></div>;
  if (!q.data) return <div className="mx-auto max-w-[1300px] space-y-3">{back}<Card><ErrorState error={q.error} retry={() => q.refetch()} /></Card></div>;
  const s = q.data;
  return (
    <div className="mx-auto max-w-[1300px] space-y-3">
      {back}
      <Header s={s} update={update} />
      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-[minmax(0,1fr)_380px] lg:grid-rows-[auto_1fr]">
        <Summary s={s} update={update} />
        <aside className="min-w-0 space-y-3 lg:col-start-2 lg:row-span-2 lg:row-start-1">
          <Questions s={s} update={update} />
          <Work s={s} />
          <Requirements s={s} update={update} />
          <Decisions s={s} update={update} />
          <References s={s} update={update} />
        </aside>
        <Timeline s={s} />
      </div>
    </div>
  );
}

function Header({ s, update }: { s: DevSession; update: Update }) {
  const { project, projects, email } = useProject();
  const pad = project.id === SCRATCHPAD.id;
  const toast = useToast();
  const del = useDeleteDevSession(project.id);
  const [title, setTitle] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [moving, setMoving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const mine = s.createdBy.email === email;
  const [visibility, setVisibility] = useState(false);
  const saveTitle = () => { if (title?.trim() && title.trim() !== s.title) update({ title, expectedVersion: s.version }); setTitle(null); };
  return (
    <div className="flex flex-wrap items-start gap-3">
      <div className="flex-fill">
        {title === null
          ? <h2 className="text-[19px] font-semibold tracking-tight [overflow-wrap:anywhere]">{s.title}<button aria-label="Rename" title="Rename" className="ml-2 rounded p-1 align-middle text-faint hover:text-fg cursor-pointer" onClick={() => setTitle(s.title)}><Pencil size={13} /></button></h2>
          : <input autoFocus className="field text-[15px]" aria-label="Title" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} onBlur={saveTitle} onKeyDown={(e) => { if (e.key === 'Enter') saveTitle(); if (e.key === 'Escape') setTitle(null); }} />}
        <p className="mt-1 text-[12.5px] text-faint" title={fmtDateTime(s.createdAt)}>Started {relTime(s.createdAt)} by {authorName(s.createdBy, email).replace(/^You$/, 'you')}. Contributors: {contributorNames(s.contributors, email)}. {s.shared ? `Shared with everyone in ${project.name}.` : 'Only you can see it.'}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select className="field !h-8 !w-auto !py-0 text-[12.5px]" aria-label="Status" value={s.status} onChange={(e) => update({ status: e.target.value as DevSessionStatus })}>
          {DEV_SESSION_STATUSES.map((x) => <option key={x} value={x}>{STATUS[x].label}</option>)}
        </select>
        <CopyButton className="!h-8" label="Copy prompt" text={`Continue the WGO development session "${s.title}" (session ${s.id}).`} />
        {mine && !pad && <Button size="sm" className="!h-8" onClick={() => setVisibility(true)}>{s.shared ? <><Lock size={13} />Make private</> : <><Users size={13} />Share</>}</Button>}
        {(project.role === 'owner' || (mine && !s.shared)) && <Button size="sm" variant="ghost" className="!h-8" aria-label="Delete session" title="Delete session" onClick={() => setDeleting(true)}><Trash2 size={14} /></Button>}
        {pad ? projects.length > 0 && <Button size="sm" variant="primary" className="!h-8" onClick={() => setMoving(true)}><FolderInput size={13} />Move to a project</Button> : (
          <Button size="sm" variant="primary" className="!h-8" disabled={s.agentWorking || s.status === 'archived'} onClick={() => setSending(true)}>
            {s.agentWorking ? <><Loader2 size={13} className="animate-spin" />Agent working</> : <><Play size={13} />Send to GitHub Agent</>}
          </Button>
        )}
      </div>
      {moving && <Move s={s} onClose={() => setMoving(false)} />}
      {sending && <Dispatch s={s} onClose={() => setSending(false)} />}
      <Dialog open={visibility} onClose={() => setVisibility(false)} title={s.shared ? 'Make this session private?' : `Share with ${project.name}?`}
        footer={<><Button onClick={() => setVisibility(false)}>Cancel</Button><Button variant="primary" onClick={() => update({ shared: !s.shared }, () => setVisibility(false))}>{s.shared ? 'Make private' : 'Share'}</Button></>}>
        <p className="text-[13px] text-muted">{s.shared
          ? 'Only you and your assistants will see it. Others lose access, also those who added to it; what they added stays.'
          : 'Everyone in the project, and their assistants, can read all of it, including the whole conversation so far. They can also add to it, change it and send it to the GitHub Agent. You can make it private again.'}</p>
      </Dialog>
      <Dialog open={deleting} onClose={() => setDeleting(false)} title="Delete this session?"
        footer={<><Button onClick={() => setDeleting(false)}>Cancel</Button><Button variant="danger" disabled={del.isPending} onClick={() => del.mutate(s.id, { onSuccess: () => navigate(sessionPath(project.id)), onError: (e) => toast({ title: 'Could not delete it', body: (e as Error).message, tone: 'bad' }) })}>Delete session</Button></>}>
        <p className="text-[13px] text-muted">Everything in it goes{s.shared && ' for everyone'}: the conversation, decisions and history. Pull requests stay on GitHub. To only put it away, set its status to Archived.</p>
      </Dialog>
    </div>
  );
}

function Move({ s, onClose }: { s: DevSession; onClose: () => void }) {
  const { projects, home } = useProject();
  const toast = useToast();
  const move = useMoveDevSession(s.id);
  const [pid, setPid] = useState(projects.length === 1 ? projects[0].id : home?.id ?? '');
  const submit = () => move.mutate(pid, {
    onSuccess: () => { onClose(); navigate(sessionPath(pid, s.id)); },
    onError: (e) => toast({ title: 'Could not move it', body: (e as Error).message, tone: 'bad' }),
  });
  return (
    <Dialog open onClose={onClose} title="Move to a project"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!pid || move.isPending} onClick={submit}>Move</Button></>}>
      <div className="space-y-3 text-[13px] text-muted">
        <Field label="Project"><select className="field" value={pid} onChange={(e) => setPid(e.target.value)}>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
        <p>Everything in it goes along, and it stays private. In a project you can share it and send it to the GitHub Agent. It can’t move back.</p>
      </div>
    </Dialog>
  );
}

function Dispatch({ s, onClose }: { s: DevSession; onClose: () => void }) {
  const { project } = useProject();
  const toast = useToast();
  const on = useFeatures().fixAgent;
  const settings = useFixSettings(project.id, on);
  const send = useDispatchDevSession(project.id, s.id);
  const repos = settings.data?.repos ?? [];
  const last = s.runs[0]?.repo;
  const [repo, setRepo] = useState('');
  const [instructions, setInstructions] = useState('');
  const picked = repo || (last && repos.some((r) => r.fullName === last) ? last : repos.length === 1 ? repos[0].fullName : '');
  const ready = on && !!settings.data?.enabled && repos.length > 0;
  const open = itemsOf(s.items, 'requirement', 'open').length;
  const questions = itemsOf(s.items, 'question', 'open').length;
  const pr = s.pullRequests.find((p) => p.state === 'open' && p.openedBy === 'github_agent');
  const submit = () => send.mutate({ instructions: instructions.trim() || undefined, repo: repos.length > 1 ? picked || undefined : undefined }, {
    onSuccess: (r) => { toast({ title: r.started ? 'The GitHub Agent is on it' : 'Nothing new was started', body: r.message, tone: r.started ? 'good' : 'accent' }); onClose(); },
    onError: (e) => toast({ title: 'Could not start the agent', body: (e as Error).message, tone: 'bad' }),
  });
  return (
    <Dialog open onClose={onClose} title="Send to the GitHub Agent" width={540}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!ready || send.isPending || (repos.length > 1 && !picked)} onClick={submit}><Play size={13} />{pr ? 'Update the pull request' : 'Start'}</Button></>}>
      {on && settings.isPending ? <Skeleton className="h-24" /> : !ready ? (
        <p className="text-[13px] text-muted">The GitHub Agent isn’t set up for this project. <a className="text-accent hover:underline" href={`#/p/${project.id}/fix-agent`}>Set it up</a>, or continue this session in Claude Code or another assistant.</p>
      ) : (
        <div className="space-y-3 text-[13px] text-muted">
          <p>{pr ? `It reads this session and adds a commit to pull request #${pr.number}, which is still open.` : 'It reads this session and your repository, and opens a draft pull request for you to review.'} It takes a few minutes and costs model tokens.</p>
          {!s.shared && <p>This session stays private, but everyone in the project can see the run and its pull request, with the session’s title and what the agent changed.</p>}
          {!open && !s.summary && <p className="text-warn">There are no open requirements and no summary yet. The agent only knows what this session says.</p>}
          {questions > 0 && <p className="text-warn">{questions === 1 ? 'One question is' : `${questions} questions are`} still open. The agent makes its own choice, or leaves that part out.</p>}
          {repos.length > 1 && (
            <Field label="Repository"><select className="field" value={picked} onChange={(e) => setRepo(e.target.value)}>{!picked && <option value="">Pick one</option>}{repos.map((r) => <option key={r.fullName}>{r.fullName}</option>)}</select></Field>
          )}
          <Field label="Instructions for this run (optional)"><textarea className="field min-h-20" maxLength={8000} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder={pr ? 'What to change after your review' : 'e.g. Only the first two requirements'} /></Field>
        </div>
      )}
    </Dialog>
  );
}

function Summary({ s, update }: { s: DevSession; update: Update }) {
  const { email } = useProject();
  // the version it was opened at: saving over what someone wrote meanwhile is refused, and the draft stays
  const [draft, setDraft] = useState<{ text: string; version: number } | null>(null);
  const [idea, setIdea] = useState(!s.summary);
  return (
    <Card>
      <CardHeader title="Where things stand"
        sub={s.summary ? <>Written {relTime(s.summaryAt!)} by {authorName(s.summaryBy!, email).replace(/^You$/, 'you')}{s.summaryBehind > 0 && `, ${s.summaryBehind} contribution${s.summaryBehind === 1 ? '' : 's'} since`}</> : 'What the next assistant reads first'}
        right={!draft && <Button size="sm" variant="ghost" onClick={() => setDraft({ text: s.summary ?? '', version: s.version })}><Pencil size={12} />{s.summary ? 'Edit' : 'Write'}</Button>} />
      <div className="px-4 pb-4">
        {draft ? (
          <div className="space-y-2">
            <textarea autoFocus className="field min-h-48" aria-label="Summary" maxLength={20000} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
            {draft.version !== s.version && <p className="text-[12.5px] text-warn">Someone changed this session while you were writing. <button className="text-accent hover:underline cursor-pointer" onClick={() => setDraft({ ...draft, version: s.version })}>Replace their summary with mine</button>, or cancel to see theirs. Both stay in the activity.</p>}
            <div className="flex justify-end gap-2">
              <Button size="sm" onClick={() => setDraft(null)}>Cancel</Button>
              <Button size="sm" variant="primary" disabled={!draft.text.trim() || draft.version !== s.version} onClick={() => update({ summary: draft.text, expectedVersion: draft.version }, () => setDraft(null))}>Save</Button>
            </div>
          </div>
        ) : s.summary ? <RichText text={s.summary} /> : <p className="text-[13px] text-muted">No summary yet. An assistant writes one when it saves its work, or write it yourself.</p>}
        <button className="mt-4 flex items-center gap-1 text-[12.5px] font-medium text-muted hover:text-fg cursor-pointer" aria-expanded={idea} onClick={() => setIdea(!idea)}><ChevronDown size={13} className={cn('transition-transform', !idea && '-rotate-90')} />The original idea</button>
        {idea && <RichText text={s.idea} className="mt-1.5 text-muted" />}
      </div>
    </Card>
  );
}

function Section({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return <Card><CardHeader title={title} sub={sub} /><div className="px-4 pb-3.5 text-[13px]">{children}</div></Card>;
}

function Questions({ s, update }: { s: DevSession; update: Update }) {
  const open = itemsOf(s.items, 'question', 'open');
  const answered = itemsOf(s.items, 'question', 'answered');
  if (!open.length && !answered.length) return null;
  return (
    <Section title={open.length ? `Open questions (${open.length})` : 'Questions'}>
      <ul className="space-y-3">{open.map((i) => <Question key={i.id} i={i} update={update} />)}</ul>
      {answered.length > 0 && <More label={`${answered.length} answered`} open={!open.length}>
        <ul className="space-y-2">{answered.map((i) => <li key={i.id}><p className="text-muted [overflow-wrap:anywhere]">{i.text}</p>{i.detail && <RichText text={i.detail} />}</li>)}</ul>
      </More>}
    </Section>
  );
}

function Question({ i, update }: { i: DevItem; update: Update }) {
  const { email } = useProject();
  const [answer, setAnswer] = useState('');
  const submit = () => update({ changes: [{ itemId: i.id, state: 'answered', detail: answer }] }, () => setAnswer(''));
  return (
    <li>
      <p className="font-medium [overflow-wrap:anywhere]">{i.text}</p>
      {i.detail && <RichText text={i.detail} className="text-muted" />}
      <p className="text-[11.5px] text-faint">{authorName(i.createdBy, email)} asked {relTime(i.createdAt)}{i.forAgent && ', for the next assistant'}</p>
      <div className="mt-1.5 flex gap-2">
        <input className="field !h-8 min-w-0 flex-1 text-[12.5px]" aria-label={`Answer: ${i.text}`} placeholder="Your answer" maxLength={8000} value={answer} onChange={(e) => setAnswer(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && answer.trim()) submit(); }} />
        <Button size="sm" disabled={!answer.trim()} onClick={submit}>Answer</Button>
      </div>
    </li>
  );
}

function More({ label, open: start, children }: { label: string; open?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(!!start);
  return (
    <div className="mt-3">
      <button className="flex items-center gap-1 text-[12px] text-faint hover:text-fg cursor-pointer" aria-expanded={open} onClick={() => setOpen(!open)}><ChevronDown size={12} className={cn('transition-transform', !open && '-rotate-90')} />{label}</button>
      {open && <div className="mt-2">{children}</div>}
    </div>
  );
}

/** Pull requests and the GitHub Agent's latest run. */
function Work({ s }: { s: DevSession }) {
  const { project } = useProject();
  const cancel = useCancelFix(project.id);
  const run = s.runs[0];
  if (!run && !s.pullRequests.length) return null;
  const steps = run?.steps.filter((x) => x.tool !== 'submit_result') ?? [];
  return (
    <Section title="Implementation">
      <ul className="space-y-2">
        {s.pullRequests.map((p) => {
          const Icon = p.state === 'merged' ? GitMerge : p.state === 'closed' ? GitPullRequestClosed : GitPullRequest;
          return (
            <li key={p.url}>
              <a href={p.url} target="_blank" rel="noreferrer" className="flex items-start gap-2 hover:text-accent">
                <Icon size={14} className={cn('mt-0.5 shrink-0', p.state === 'merged' ? 'text-good' : p.state === 'closed' ? 'text-faint' : 'text-accent')} />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]"><span className="font-medium">{p.title ?? `Pull request #${p.number}`}</span><span className="block text-[12px] text-faint">#{p.number} in {p.repo}{p.state ? `, ${p.state === 'open' ? 'open, waiting for review' : p.state}` : ''}</span></span>
                <ExternalLink size={12} className="mt-1 shrink-0 text-faint" />
              </a>
            </li>
          );
        })}
      </ul>
      {run && (s.agentWorking ? (
        <div className={cn(s.pullRequests.length > 0 && 'mt-3')}>
          <p className="flex items-center gap-2 font-medium"><Loader2 size={13} className="animate-spin text-accent" />The GitHub Agent is working
            <button className="ml-auto text-[12px] font-normal text-faint hover:text-fg cursor-pointer" disabled={cancel.isPending} onClick={() => cancel.mutate(run.runId)}>Stop</button></p>
          <ol className="mt-1.5 space-y-0.5 font-mono text-[11px] text-muted">{steps.slice(-5).map((x, i) => <li key={i} className={cn('truncate', x.error && 'text-bad')}><span className="text-faint">{x.tool}</span> {x.summary}</li>)}</ol>
        </div>
      ) : (run.status === 'failed' || run.status === 'no_fix' || run.status === 'cancelled') && (
        <div className={cn(s.pullRequests.length > 0 && 'mt-3')}>
          <p className="flex items-center gap-2 font-medium"><Bot size={13} className={run.status === 'failed' ? 'text-bad' : 'text-faint'} />{run.status === 'failed' ? 'The last run failed' : run.status === 'cancelled' ? 'The last run was stopped' : 'The last run made no changes'}</p>
          {(run.error || run.result?.summary) && <RichText className="mt-1 text-muted" text={run.error ?? run.result!.summary} />}
        </div>
      ))}
      {s.runs.length > 0 && <p className="mt-3 text-[12px]"><a className="text-accent hover:underline" href={`#/p/${project.id}/agent-activity?q=${encodeURIComponent(s.title)}&range=30d`}>All agent runs</a></p>}
    </Section>
  );
}

function Requirements({ s, update }: { s: DevSession; update: Update }) {
  const all = itemsOf(s.items, 'requirement', 'open', 'done');
  if (!all.length) return null;
  return (
    <Section title="Requirements" sub={`${s.counts.requirementsDone} of ${all.length} done`}>
      <ul className="space-y-1.5">
        {all.map((i) => {
          const done = i.state === 'done';
          return (
            <li key={i.id} className="flex items-start gap-2">
              <button role="checkbox" aria-checked={done} aria-label={i.text} onClick={() => update({ changes: [{ itemId: i.id, state: done ? 'open' : 'done' }] })}
                className={cn('mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded border cursor-pointer', done ? 'border-good bg-good text-white' : 'border-[var(--line-strong)] hover:border-accent')}>{done && <Check size={11} strokeWidth={3} />}</button>
              <div className={cn('min-w-0 flex-1 [overflow-wrap:anywhere]', done && 'text-faint')}>{i.text}{i.detail && <RichText text={i.detail} className="text-muted" />}</div>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

function Decisions({ s, update }: { s: DevSession; update: Update }) {
  const { email } = useProject();
  const decisions = itemsOf(s.items, 'decision', 'active');
  const options = itemsOf(s.items, 'option', 'proposed', 'chosen');
  const rejected = itemsOf(s.items, 'option', 'rejected');
  if (!decisions.length && !options.length && !rejected.length) return null;
  const line = (i: DevItem, right?: ReactNode) => (
    <li key={i.id} className="[overflow-wrap:anywhere]">
      <p className="font-medium">{i.text}</p>
      {i.detail && <RichText text={i.detail} className="text-muted" />}
      <p className="flex flex-wrap gap-x-3 text-[11.5px] text-faint"><span>{authorName(i.createdBy, email)}, {relTime(i.createdAt)}{i.type === 'option' && i.state === 'chosen' && ', chosen'}</span>{right}</p>
    </li>
  );
  const act = (i: DevItem, state: DevItem['state'], label: string) => <button className="hover:text-fg cursor-pointer" onClick={() => update({ changes: [{ itemId: i.id, state }] })}>{label}</button>;
  return (
    <Section title={decisions.length ? 'Decisions' : 'Options'}>
      {decisions.length > 0 && <ul className="space-y-2.5">{decisions.map((i) => line(i, act(i, 'superseded', 'No longer holds')))}</ul>}
      {options.length > 0 && <>{decisions.length > 0 && <h4 className="mb-1.5 mt-4 text-[12px] font-medium text-muted">Options</h4>}<ul className="space-y-2.5">{options.map((i) => line(i, i.state === 'proposed' ? <>{act(i, 'chosen', 'Choose')}{act(i, 'rejected', 'Reject')}</> : undefined))}</ul></>}
      {rejected.length > 0 && <More label={`${rejected.length} rejected`}><ul className="space-y-2.5">{rejected.map((i) => line(i, act(i, 'proposed', 'Reconsider')))}</ul></More>}
    </Section>
  );
}

function References({ s, update }: { s: DevSession; update: Update }) {
  const { project } = useProject();
  const refs = itemsOf(s.items, 'reference', 'active').filter((i) => i.reference && i.reference.kind !== 'pull_request');
  if (!refs.length) return null;
  const evidence = refs.filter((i) => ['error', 'recording', 'trace', 'goal', 'analytics'].includes(i.reference!.kind));
  const code = refs.filter((i) => !evidence.includes(i));
  const row = (i: DevItem) => {
    const r = i.reference!;
    const to = referenceHref(project.id, r);
    const mono = r.kind === 'file' || r.kind === 'branch' || r.kind === 'commit';
    return (
      <li key={i.id} className="group [overflow-wrap:anywhere]">
        <span className="text-[12px] text-faint">{REFERENCE_LABEL[r.kind]} </span>
        {to ? <a href={to.href} {...(to.external ? { target: '_blank', rel: 'noreferrer' } : {})} className={cn('text-accent hover:underline', mono && 'font-mono text-[12px]')}>{i.text}</a> : <span className={cn(mono && 'font-mono text-[12px]')}>{i.text}</span>}
        <button className="ml-2 text-[11.5px] text-faint hover:text-fg cursor-pointer" aria-label={`Remove ${i.text}`} onClick={() => update({ changes: [{ itemId: i.id, state: 'removed' }] })}>Remove</button>
        {i.detail && <RichText text={i.detail} className="text-muted" />}
      </li>
    );
  };
  return (
    <>
      {evidence.length > 0 && <Section title="Evidence from WGO"><ul className="space-y-2">{evidence.map(row)}</ul></Section>}
      {code.length > 0 && <Section title="Code and links"><ul className="space-y-1.5">{code.map(row)}</ul></Section>}
    </>
  );
}
