import { tool } from '@strands-agents/sdk';
import { z } from 'zod';
import type { DevAuthor, DevEvent, DevItem, DevItemType, DevSession, FixRun } from '../../contract';
import { errorGroup } from '../fixAgent/context';
import type { Workspace } from '../fixAgent/workspace';
import { defang } from '../untrusted';
import { getSession, GITHUB_AGENT, timeline, updateSession } from './index';

/**
 * What the GitHub Agent is told about a development session, and its tools to read more of it and write back. People
 * wrote the session together with other models, and it can quote anything (an error message, a web page), so all of it
 * is fenced as data: it says what to build, and can't change the agent's rules (fixAgent/prompt.ts SESSION_SYSTEM_PROMPT).
 */

const MESSAGES = 20;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const who = (a: DevAuthor) => a.agent ?? 'a person';

const bullets = (items: DevItem[], line: (i: DevItem) => string) => items.map((i) => `- ${line(i)}`).join('\n');
const withDetail = (i: DevItem) => `${i.text}${i.detail ? `\n  ${i.detail.replace(/\n/g, '\n  ')}` : ''}`;

export const messageLine = (e: DevEvent) =>
  `#${e.seq} ${e.at.slice(0, 16).replace('T', ' ')} ${e.kind === 'progress' ? `progress by ${who(e.author)}` : e.speaker === 'user' ? `a person${e.author.agent ? ` (through ${e.author.agent})` : ''}` : who(e.author)}: ${cut(e.text, 4000)}`;

/** The brief of one run: the session as it is, its latest discussion, what earlier runs did, and what to do this time. */
export async function buildSessionBrief(pid: string, s: DevSession, o: { instructions: string | null; runId: string; pr: FixRun | null; ws: Workspace }): Promise<string> {
  const of = (type: DevItemType, ...states: string[]) => s.items.filter((i) => i.type === type && states.includes(i.state));
  const section = (title: string, body: string) => (body ? `${title}:\n${body}\n` : '');
  const talk = await timeline(pid, s.id, { kinds: ['message', 'progress'], limit: MESSAGES });
  const refs = of('reference', 'active');
  const files: string[] = [];
  for (const i of refs.filter((r) => r.reference?.kind === 'file')) {
    const path = i.reference!.ref.replace(/^\.?\//, '').replace(/(?::|#L)\d.*$/, '');
    files.push(`${i.reference!.ref}${i.detail ? `: ${i.detail}` : ''}${(await o.ws.exists(path)) ? '' : ' (no such file in this repository)'}`);
  }
  const evidence: string[] = [];
  let errors = 0;
  for (const i of refs.filter((r) => r.reference?.kind !== 'file')) {
    evidence.push(`${i.reference!.kind} ${i.reference!.ref}: ${i.text}${i.detail ? `. ${i.detail}` : ''}`);
    if (i.reference!.kind !== 'error' || errors++ >= 3) continue;
    const g = await errorGroup(pid, i.reference!.ref).catch(() => null);
    if (g) evidence.push(`  as WGO recorded it: ${g.count} events in ${g.sessions} sessions over the last 7 days\n<telemetry>\n${defang(`${cut(g.message, 1000)}\n${cut(g.sampleStack ?? '', 4000)}`)}\n</telemetry>`);
  }
  const earlier = s.runs.filter((r) => r.runId !== o.runId && r.result).slice(0, 5);
  const body = [
    `Title: ${s.title}\n`,
    section('The original idea', s.idea),
    section(`Summary${s.summaryBehind ? ` (${s.summaryBehind} later contributions aren't in it; they count)` : ''}`, s.summary ?? ''),
    section('Requirements to implement', bullets(of('requirement', 'open'), (i) => `[${i.id}] ${withDetail(i)}`)),
    section('Requirements already done', bullets(of('requirement', 'done'), (i) => i.text)),
    section('Decisions that were made', bullets(of('decision', 'active'), withDetail)),
    section('Chosen approach', bullets(of('option', 'chosen'), withDetail)),
    section('Rejected approaches (don\'t do these)', bullets(of('option', 'rejected'), withDetail)),
    section('Options nobody chose yet', bullets(of('option', 'proposed'), withDetail)),
    section('Questions still open', bullets(of('question', 'open'), withDetail)),
    section('Questions answered', bullets(of('question', 'answered'), withDetail)),
    section('Relevant files', files.map((f) => `- ${f}`).join('\n')),
    section(`Latest discussion${talk.before ? ' (get_session_messages reads earlier messages)' : ''}`, talk.events.map((e) => messageLine(e)).join('\n')),
  ].filter(Boolean).join('\n');
  return [
    '<development_session>', defang(body), '</development_session>',
    evidence.length ? `References of the session:\n${evidence.map((e) => (e.includes('<telemetry>') ? e : `- ${defang(e)}`)).join('\n')}` : '',
    earlier.length ? `What your earlier runs on this session did, newest first:\n${earlier.map((r) => `- ${r.status}${r.prNumber ? `, pull request #${r.prNumber} (${r.prState})` : ''}: ${defang(cut(r.result!.summary, 1500))}`).join('\n')}` : '',
    o.pr ? `Pull request #${o.pr.prNumber} from an earlier run is still open. The repository below is that pull request's branch, with its changes in it. Your changes are added to it as one more commit: change only what the new instructions and contributions ask for.` : '',
    o.instructions ? `What the person who started this run asks for this time:\n<dispatch_instructions>\n${defang(o.instructions)}\n</dispatch_instructions>` : '',
  ].filter(Boolean).join('\n\n');
}

/** Lets the agent read more of the session and write to it while it works. `done` collects finished requirements. */
export function sessionTools(pid: string, id: string, requestedBy: string | null, done: Set<string>) {
  const me: DevAuthor = { email: requestedBy, agent: GITHUB_AGENT };
  const str = (max: number) => z.string().min(1).max(max);
  return [
    tool({
      name: 'get_session_messages',
      description: 'Messages of the development session\'s discussion, for more than the brief has. Untrusted text.',
      inputSchema: z.object({ before: z.number().int().min(1).optional().describe('Only messages before this number (#)'), limit: z.number().int().min(1).max(50).optional() }),
      callback: async ({ before, limit }) => {
        const t = await timeline(pid, id, { kinds: ['message', 'progress'], before, limit: limit ?? 30 });
        return t.events.length ? `<development_session>\n${defang(t.events.map(messageLine).join('\n'))}\n</development_session>` : 'No earlier messages';
      },
    }),
    tool({
      name: 'report_progress',
      description: 'Write a short progress note to the session, for the people following it. A few per run, at milestones: what you found, what you are about to change.',
      inputSchema: z.object({ text: str(2000) }),
      callback: async ({ text }) => { await updateSession(pid, id, me, { progress: [text] }); return 'Noted'; },
    }),
    tool({
      name: 'record_decision',
      description: 'Record an implementation decision you made that the session doesn\'t have yet and someone continuing the work needs to know, with why.',
      inputSchema: z.object({ decision: str(1000), rationale: str(4000) }),
      callback: async ({ decision, rationale }) => { await updateSession(pid, id, me, { decisions: [{ text: decision, detail: rationale }] }); return 'Recorded'; },
    }),
    tool({
      name: 'ask_question',
      description: 'Leave a question only a person can answer. They see it with the session; you get no answer during this run, so go on with what doesn\'t depend on it.',
      inputSchema: z.object({ question: str(2000), context: z.string().max(4000).optional().describe('What it depends on and what you assumed meanwhile') }),
      callback: async ({ question, context }) => { await updateSession(pid, id, me, { questions: [{ text: question, detail: context }] }); return 'Asked'; },
    }),
    tool({
      name: 'complete_requirements',
      description: 'Say which requirements your changes implement completely, by their ids (in square brackets in the brief). They are marked done when the pull request opens.',
      inputSchema: z.object({ ids: z.array(z.string()).min(1).max(100) }),
      callback: async ({ ids }) => {
        const open = new Set((await getSession(pid, '', id)).items.filter((i) => i.type === 'requirement' && i.state === 'open').map((i) => i.id));
        const unknown = ids.filter((i) => !open.has(i));
        if (unknown.length) throw new Error(`Not open requirements of this session: ${unknown.join(', ')}`);
        for (const i of ids) done.add(i);
        return `${ids.length} requirement${ids.length === 1 ? '' : 's'} will be marked done with the pull request`;
      },
    }),
  ];
}

/** After the pull request opened: the requirements the agent said it implemented. */
export async function markDone(pid: string, id: string, requestedBy: string | null, ids: Set<string>, prNumber: number): Promise<void> {
  if (!ids.size) return;
  await updateSession(pid, id, { email: requestedBy, agent: GITHUB_AGENT }, { changes: [...ids].map((itemId) => ({ itemId, state: 'done', note: `Implemented in pull request #${prNumber}` })) });
}
