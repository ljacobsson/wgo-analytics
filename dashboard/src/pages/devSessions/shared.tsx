import { Bot, CircleCheck, CircleDashed, CircleDot, Archive, GitPullRequest, Lightbulb, type LucideIcon } from 'lucide-react';
import type { DevAuthor, DevContributor, DevItem, DevReference, DevSessionStatus } from '../../api/contract';
import { SCRATCHPAD } from '../../api/contract';
import { cn } from '../../lib/format';
import { PAGES } from '../../lib/project';
import { httpUrl } from '../../ui/ExternalUrl';
import { Markdown } from '../siteReview/shared';

export const STATUS: Record<DevSessionStatus, { label: string; hint: string; icon: LucideIcon; color: string }> = {
  idea: { label: 'Idea', hint: 'Still being discussed', icon: Lightbulb, color: 'text-faint' },
  ready: { label: 'Ready', hint: 'Clear enough to implement', icon: CircleDashed, color: 'text-muted' },
  in_progress: { label: 'In progress', hint: 'Being implemented', icon: CircleDot, color: 'text-accent' },
  in_review: { label: 'In review', hint: 'A pull request waits for review', icon: GitPullRequest, color: 'text-accent' },
  done: { label: 'Done', hint: 'Finished', icon: CircleCheck, color: 'text-good' },
  archived: { label: 'Archived', hint: 'Put away', icon: Archive, color: 'text-faint' },
};

/** `pid`: a project's, or the Scratchpad's. */
export const sessionPath = (pid: string, id?: string) => `${pid === SCRATCHPAD.id ? '/scratchpad' : `/p/${pid}/agent-workspace`}${id ? `/${id}` : ''}`;
export const sessionHref = (pid: string, id?: string) => `#${sessionPath(pid, id)}`;

const person = (email: string | null, me: string) => (email === me ? 'You' : email ?? 'Someone');
/** "ChatGPT", or the person when they wrote it here themselves. */
export const authorName = (a: DevAuthor, me: string) => a.agent ?? person(a.email, me);
/** Whose assistant it was, when it wasn't yours. */
export const onBehalf = (a: DevAuthor, me: string) => (a.agent && a.email && a.email !== me ? `for ${a.email}` : null);
export { person };

export function contributorNames(list: DevContributor[], me: string): string {
  const names = [...new Set(list.map((c) => authorName(c, me)))].map((n, i) => (n === 'You' && i > 0 ? 'you' : n));
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? '';
}

/** People are round with their initial, assistants square with a bot: told apart at a glance, also without colour. */
export function Avatar({ author, human }: { author: DevAuthor; human: boolean }) {
  return human
    ? <span aria-hidden className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-accent text-[12px] font-semibold text-white">{(author.email ?? '?').slice(0, 1).toUpperCase()}</span>
    : <span aria-hidden className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-line bg-[var(--raised)] text-muted"><Bot size={15} /></span>;
}

/** Markdown as assistants write it: headings, numbered lists and code blocks too, on top of the shared small subset. */
export function RichText({ text, className }: { text: string; className?: string }) {
  const parts = text.split(/^```[^\n]*\n([\s\S]*?)^```[ \t]*$/m);
  return (
    <div className={cn('min-w-0 space-y-2 [overflow-wrap:anywhere]', className)}>
      {parts.map((p, i) => i % 2
        ? <pre key={i} className="overflow-x-auto rounded-lg border border-line bg-[var(--hl)] p-2.5 font-mono text-[11.5px] leading-relaxed">{p.replace(/\n$/, '')}</pre>
        : p.trim() && <Markdown key={i} className="!text-[13px] !text-inherit" text={p.replace(/^#{1,6}\s+(.+?)\s*#*$/gm, (_, h: string) => `\n**${h.replace(/\*\*/g, '')}**\n`).replace(/^(\s*\d+[.)]\s)/gm, '\n$1')} />)}
    </div>
  );
}

const PAGE_IDS = new Set(PAGES.map((p) => p.id));
/** Where a reference leads: a page of this dashboard, GitHub or the web; null when it can't be opened. */
export function referenceHref(pid: string, r: DevReference): { href: string; external: boolean } | null {
  const own = (path: string) => (pid === SCRATCHPAD.id ? null : { href: `#/p/${pid}/${path}`, external: false });
  const github = (path: string) => (r.repo ? { href: `https://github.com/${r.repo}/${path}`, external: true } : null);
  const enc = (s: string) => s.split('/').map(encodeURIComponent).join('/');
  switch (r.kind) {
    case 'error': return own(`errors?fp=${encodeURIComponent(r.ref)}`);
    case 'recording': return own(`recordings/${encodeURIComponent(r.ref)}`);
    case 'trace': return own(`traces/${encodeURIComponent(r.ref)}`);
    case 'goal': return own(`goals/${encodeURIComponent(r.ref)}`);
    case 'analytics': return PAGE_IDS.has(r.ref) ? own(r.ref) : null;
    case 'repository': return { href: `https://github.com/${enc(r.ref)}`, external: true };
    case 'branch': return github(`tree/${enc(r.ref)}`);
    case 'commit': return github(`commit/${encodeURIComponent(r.ref)}`);
    case 'file': {
      const [, path, line] = /^\.?\/?(.*?)(?:(?::|#L)(\d+).*)?$/.exec(r.ref) ?? [];
      return path ? github(`blob/HEAD/${enc(path)}${line ? `#L${line}` : ''}`) : null;
    }
    default: { const href = httpUrl(r.ref); return href ? { href, external: true } : null; }
  }
}
export const REFERENCE_LABEL: Record<DevReference['kind'], string> = {
  file: 'File', repository: 'Repository', branch: 'Branch', commit: 'Commit', pull_request: 'Pull request', issue: 'Issue', error: 'Error', recording: 'Recording',
  trace: 'Trace', goal: 'Goal', analytics: 'Analytics', url: 'Link',
};

export const itemsOf = (items: DevItem[], type: DevItem['type'], ...states: string[]) => items.filter((i) => i.type === type && (!states.length || states.includes(i.state)));
