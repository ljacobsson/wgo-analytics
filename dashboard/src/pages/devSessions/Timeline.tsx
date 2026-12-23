import { useState } from 'react';
import {
  ArrowRight, Bot, CircleHelp, CircleCheck, FileText, FolderInput, GitCommitVertical, GitMerge, GitPullRequest, GitPullRequestClosed, Lightbulb, Link2, ListChecks, Lock, Pencil, Play, Scale, SendHorizontal, Sparkles, Users, type LucideIcon,
} from 'lucide-react';
import type { DevEvent, DevReferenceInput, DevSession, DevSessionStatus, DevSessionUpdateInput } from '../../api/contract';
import { useDevTimeline, useUpdateDevSession } from '../../api/devSessions';
import { cn, fmtDateTime, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { httpUrl } from '../../ui/ExternalUrl';
import { Button, Card, CardHeader, ErrorState, SkeletonRows, useToast } from '../../ui/kit';
import { authorName, Avatar, onBehalf, person, RichText, STATUS } from './shared';

/** A session's conversation and activity, oldest first, with the box to add to it at the end. */
export function Timeline({ s }: { s: DevSession }) {
  const { project } = useProject();
  const t = useDevTimeline(project.id, s.id, s.lastSeq);
  const events = (t.data?.pages ?? []).slice().reverse().flatMap((p) => p.events);
  return (
    <Card>
      <CardHeader title="Conversation and activity" sub="Everything people and assistants added, in order" />
      {t.hasNextPage && <div className="px-4 pb-2"><Button size="sm" variant="ghost" disabled={t.isFetchingNextPage} onClick={() => void t.fetchNextPage()}>Show earlier</Button></div>}
      {t.isPending ? <SkeletonRows n={4} h="h-12" /> : t.isError ? <ErrorState error={t.error} retry={() => t.refetch()} />
        : <ol className="px-4 pb-2">{events.map((e) => <Entry key={e.seq} e={e} />)}</ol>}
      <Composer s={s} />
    </Card>
  );
}

const statusName = (v: string | undefined) => STATUS[v as DevSessionStatus]?.label.toLowerCase() ?? v ?? '';

/** What an entry other than a message says it was: "ChatGPT decided", with its icon. */
function describe(e: DevEvent): { icon: LucideIcon; verb: string; color?: string; quiet?: boolean; headline?: boolean } {
  const d = e.data;
  switch (e.kind) {
    case 'created': return { icon: Sparkles, verb: 'started the session' };
    case 'progress': return { icon: GitCommitVertical, verb: 'reported progress' };
    case 'decision': return { icon: Scale, verb: 'recorded a decision' };
    case 'requirement': return { icon: ListChecks, verb: 'added a requirement' };
    case 'question': return { icon: CircleHelp, verb: 'asked', color: 'text-warn' };
    case 'option': return { icon: Lightbulb, verb: d?.to === 'rejected' ? 'noted a rejected option' : d?.to === 'chosen' ? 'chose an option' : 'suggested an option' };
    case 'reference': return { icon: Link2, verb: 'linked' };
    case 'summary': return { icon: FileText, verb: 'rewrote the summary', quiet: true };
    case 'edited':
      if (d?.field === 'visibility') return { icon: e.text === 'project' ? Users : Lock, verb: e.text === 'project' ? 'shared it with the project' : 'made it private' };
      if (d?.field === 'project') return { icon: FolderInput, verb: `moved it from the Scratchpad to ${e.text}` };
      return { icon: Pencil, verb: `changed the ${d?.field === 'idea' ? 'idea' : 'title'}`, quiet: d?.field === 'idea' };
    case 'status': return { icon: ArrowRight, verb: `moved it from ${statusName(d?.from)} to ${statusName(d?.to)}` };
    case 'dispatch': return { icon: Play, verb: 'sent it to the GitHub Agent', color: 'text-accent' };
    case 'run':
      return d?.prState === 'merged' ? { icon: GitMerge, verb: '', color: 'text-good', headline: true }
        : d?.prState === 'closed' ? { icon: GitPullRequestClosed, verb: '', headline: true }
          : d?.prUrl ? { icon: GitPullRequest, verb: `opened or updated pull request #${d.prNumber}`, color: 'text-accent' }
            : { icon: Bot, verb: d?.runStatus === 'failed' ? 'failed' : d?.runStatus === 'cancelled' ? 'was stopped' : 'finished without a pull request', color: d?.runStatus === 'failed' ? 'text-bad' : undefined };
    case 'item': {
      const what = d?.itemType ?? 'item';
      const verb = d?.from === d?.to ? `reworded a ${what}` : what === 'question' && d?.to === 'answered' ? 'answered a question' : what === 'reference' ? 'removed a link' : `marked ${/^[aeiou]/.test(what) ? 'an' : 'a'} ${what} ${d?.to}`;
      return { icon: d?.to === 'done' || d?.to === 'answered' ? CircleCheck : Pencil, verb, color: d?.to === 'done' || d?.to === 'answered' ? 'text-good' : undefined };
    }
    default: return { icon: Pencil, verb: '' };
  }
}

function When({ at }: { at: string }) {
  return <time dateTime={at} title={fmtDateTime(at)} className="text-[11.5px] text-faint">{relTime(at)}</time>;
}

function Entry({ e }: { e: DevEvent }) {
  const { email } = useProject();
  const [open, setOpen] = useState(false);
  const behalf = onBehalf(e.author, email);
  if (e.kind === 'message') {
    const human = !e.author.agent || e.speaker === 'user';
    const long = e.text.length > 1200;
    return (
      <li className="flex gap-3 py-2.5">
        <Avatar author={e.author} human={human} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 text-[12.5px]">
            <span className="font-medium">{human ? person(e.author.email, email) : e.author.agent}</span>
            {human && e.author.agent ? <span className="text-[11.5px] text-faint">through {e.author.agent}</span> : behalf && <span className="text-[11.5px] text-faint">{behalf}</span>}
            <When at={e.at} />
          </div>
          <div className={cn('mt-1 rounded-xl border px-3 py-2', human ? 'border-accent/30 bg-accent/10' : 'border-line bg-[var(--hl)]')}>
            <RichText text={long && !open ? `${e.text.slice(0, 1000)}…` : e.text} />
            {long && <button className="mt-1 text-[12px] text-accent hover:underline cursor-pointer" onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show all of it'}</button>}
          </div>
        </div>
      </li>
    );
  }
  const x = describe(e);
  const Icon = x.icon;
  const note = e.data?.note;
  const text = e.kind === 'status' || e.data?.field === 'visibility' || e.data?.field === 'project' || (e.kind === 'dispatch' && e.text === 'Dispatched to the GitHub Agent') || (e.kind === 'created') ? '' : e.text;
  const detail = e.kind === 'created' ? '' : e.data?.detail;
  return (
    <li className="flex gap-3 py-1.5">
      <span className="grid w-7 shrink-0 place-items-center self-start pt-0.5"><Icon size={14} className={x.color ?? 'text-faint'} aria-hidden /></span>
      <div className="min-w-0 flex-1 text-[12.5px]">
        <div className="flex flex-wrap items-baseline gap-x-1.5">
          <span className="font-medium">{x.headline ? e.text : authorName(e.author, email)}</span>
          {behalf && !x.headline && <span className="text-[11.5px] text-faint">{behalf}</span>}
          <span className="text-muted">{x.verb}</span>
          <When at={e.at} />
          {x.quiet && <button className="text-[11.5px] text-accent hover:underline cursor-pointer" onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Read it'}</button>}
        </div>
        {text && !x.headline && (!x.quiet || open) && <RichText text={text} className="mt-0.5 text-fg" />}
        {(detail || note) && (!x.quiet || open) && <RichText text={[detail, note].filter(Boolean).join('\n\n')} className="mt-0.5 text-muted" />}
        {e.kind === 'run' && httpUrl(e.data?.prUrl) && <a href={httpUrl(e.data?.prUrl)!} target="_blank" rel="noreferrer" className="text-accent hover:underline">Open on GitHub</a>}
      </div>
    </li>
  );
}

// ---------------------------------------------------------------- adding to it

type Kind = 'message' | 'decision' | 'requirement' | 'question' | 'option' | 'reference';
const KINDS: Record<Kind, { label: string; placeholder: string; detail?: string }> = {
  message: { label: 'Message', placeholder: 'Add a thought, feedback or an instruction for whoever continues' },
  decision: { label: 'Decision', placeholder: 'What was decided', detail: 'Why' },
  requirement: { label: 'Requirement', placeholder: 'What has to be true when it’s done' },
  question: { label: 'Question', placeholder: 'What’s still open', detail: 'What depends on it' },
  option: { label: 'Option', placeholder: 'An approach to consider', detail: 'Its trade-offs' },
  reference: { label: 'Link', placeholder: 'https://… or a file path such as src/app.ts', detail: 'What it shows' },
};

function referenceFrom(ref: string, note: string): DevReferenceInput {
  const url = ref.trim();
  const kind = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(url) ? 'pull_request' : /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+/.test(url) ? 'issue' : /^https?:\/\//.test(url) ? 'url' : 'file';
  return { kind, ref: url, ...(note.trim() ? { note } : {}) };
}

function Composer({ s }: { s: DevSession }) {
  const { project } = useProject();
  const toast = useToast();
  const update = useUpdateDevSession(project.id, s.id);
  const [kind, setKind] = useState<Kind>('message');
  const [text, setText] = useState('');
  const [detail, setDetail] = useState('');
  const k = KINDS[kind];
  const ok = !!text.trim() && !update.isPending;
  const submit = () => {
    const item = [{ text, ...(k.detail && detail.trim() ? { detail } : {}) }];
    const body: DevSessionUpdateInput = kind === 'message' ? { messages: [{ text }] } : kind === 'decision' ? { decisions: item } : kind === 'requirement' ? { requirements: item }
      : kind === 'question' ? { questions: item } : kind === 'option' ? { options: item } : { references: [referenceFrom(text, detail)] };
    update.mutate(body, {
      onSuccess: () => { setText(''); setDetail(''); },
      onError: (e) => toast({ title: 'Could not add it', body: (e as Error).message, tone: 'bad' }),
    });
  };
  const onKeyDown = (e: React.KeyboardEvent) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && ok) submit(); };
  return (
    <div className="space-y-2 border-t border-line p-4">
      <textarea className="field min-h-16" aria-label={k.label} maxLength={kind === 'message' ? 20000 : 4000} value={text} placeholder={k.placeholder} onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} />
      {k.detail && <input className="field" aria-label={k.detail} maxLength={8000} value={detail} placeholder={`${k.detail} (optional)`} onChange={(e) => setDetail(e.target.value)} onKeyDown={onKeyDown} />}
      <div className="flex flex-wrap items-center gap-2">
        <select className="field !h-8 !w-auto !py-0 text-[12.5px]" aria-label="What to add" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
          {(Object.keys(KINDS) as Kind[]).map((x) => <option key={x} value={x}>{KINDS[x].label}</option>)}
        </select>
        <Button size="sm" variant="primary" className="ml-auto" disabled={!ok} onClick={submit}><SendHorizontal size={13} />Add</Button>
      </div>
    </div>
  );
}
