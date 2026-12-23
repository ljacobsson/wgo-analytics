import type {
  DevAuthor, DevContribution, DevEvent, DevEventKind, DevItem, DevItemState, DevItemType, DevPullRequest, DevSession, DevSessionCreateInput, DevSessionDispatchInput, DevSessionDispatchResult,
  DevSessionList, DevSessionStatus, DevSessionSummary, DevSessionTimeline, DevSessionUpdateInput, FixRun, Project,
} from '../api/contract';
import { DEV_ITEM_STATES, SCRATCHPAD } from '../api/contract';
import * as FIX from './fixes';

/**
 * Agent workspace in mock mode: the demo project starts with a few sessions as ChatGPT, Claude Code and the GitHub Agent
 * would have left them. Sending one to the agent plays out like other mock runs (mock/fixes.ts), about 15 seconds.
 */

export class DevMockError extends Error { constructor(public status: number, m: string) { super(m); } }

interface Stored { id: string; shared?: boolean; title: string; idea: string; summary: string | null; summaryBy: DevAuthor | null; summaryAt: string | null; summarySeq: number; status: DevSessionStatus; version: number; createdBy: DevAuthor; createdAt: string; items: DevItem[]; events: DevEvent[]; seenRuns: string[] }
const KEY = 'wgo-mock-dev-sessions';
const save = (pid: string, all: Stored[]) => localStorage.setItem(`${KEY}:${pid}`, JSON.stringify(all));

function load(pid: string, email: string): Stored[] {
  try {
    const v = JSON.parse(localStorage.getItem(`${KEY}:${pid}`) ?? 'null') as Stored[] | null;
    if (v) return v;
  } catch { /* fall through */ }
  const empty = new URLSearchParams(location.search).has('mock_nosessions');
  const all = empty ? [] : pid === 'prj_demo' ? seed(email) : pid === SCRATCHPAD.id ? seedPad(email) : [];
  save(pid, all);
  return all;
}

function push(s: Stored, author: DevAuthor, kind: DevEventKind, text: string, at: string, more: Partial<DevEvent> = {}): DevEvent {
  const e: DevEvent = { seq: s.events.length + 1, kind, text, author, at, ...more };
  s.events.push(e);
  return e;
}
function contribute(s: Stored, author: DevAuthor, c: DevContribution, at: string): void {
  for (const m of c.messages ?? []) push(s, author, 'message', m.text.trim(), at, { speaker: author.agent ? m.speaker ?? 'assistant' : 'user' });
  const item = (type: DevItemType, text: string, detail: string | null | undefined, state: DevItemState | undefined, more: Partial<DevItem> = {}) => {
    const i: DevItem = { id: crypto.randomUUID(), type, text: text.trim(), detail: detail?.trim() || null, state: state ?? DEV_ITEM_STATES[type][0], forAgent: false, reference: null, createdBy: author, createdAt: at, updatedBy: author, updatedAt: at, ...more };
    s.items.push(i);
    push(s, author, type, i.text, at, { itemId: i.id, data: { to: i.state, ...(i.detail ? { detail: i.detail } : {}) } });
  };
  for (const x of c.requirements ?? []) item('requirement', x.text, x.detail, x.state);
  for (const x of c.options ?? []) item('option', x.text, x.detail, x.state);
  for (const x of c.decisions ?? []) item('decision', x.text, x.detail, x.state);
  for (const x of c.questions ?? []) item('question', x.text, x.detail, x.state, { forAgent: x.forAgent ?? false });
  for (const x of c.references ?? []) item('reference', x.title ?? x.ref, x.note, 'active', { reference: { kind: x.kind, ref: x.ref, ...(x.repo ? { repo: x.repo } : {}), ...(x.kind === 'pull_request' ? { prState: 'open' as const } : {}) } });
  for (const x of c.progress ?? []) push(s, author, 'progress', x, at);
}
function summarize(s: Stored, author: DevAuthor, summary: string, at: string): void {
  const e = push(s, author, 'summary', summary, at);
  Object.assign(s, { summary, summaryBy: author, summaryAt: at, summarySeq: e.seq });
}
function move(s: Stored, author: DevAuthor, to: DevSessionStatus, at: string): void {
  if (s.status === to) return;
  push(s, author, 'status', to, at, { data: { from: s.status, to } });
  s.status = to;
}
function create(author: DevAuthor, title: string, idea: string, at: string): Stored {
  const s: Stored = { id: crypto.randomUUID(), title, idea, summary: null, summaryBy: null, summaryAt: null, summarySeq: 0, status: 'idea', version: 1, createdBy: author, createdAt: at, items: [], events: [], seenRuns: [] };
  push(s, author, 'created', title, at, { data: { detail: idea, to: 'idea' } });
  return s;
}

function seed(email: string): Stored[] {
  const ago = (h: number) => new Date(Date.now() - h * 3600e3).toISOString();
  const gpt: DevAuthor = { email, agent: 'ChatGPT' }, claude: DevAuthor = { email, agent: 'Claude Code' }, bot: DevAuthor = { email, agent: 'GitHub Agent' }, sam: DevAuthor = { email: 'sam@acme.dev', agent: null }, me: DevAuthor = { email, agent: null };

  const range = create(gpt, 'Remember the selected date range', 'I noticed that the date picker doesn’t remember the previously selected date range. I think it should.', ago(26));
  contribute(range, gpt, {
    messages: [
      { speaker: 'user', text: 'Every time I open the orders page I have to pick "last 30 days" again. It should remember.' },
      { text: 'Two places it could live: the URL, which makes links shareable, or localStorage, which survives a new tab. They work together: a range in the URL wins, otherwise the last one used.' },
      { speaker: 'user', text: 'Yes, that. And don’t build anything on the server for it.' },
    ],
    requirements: [{ text: 'The picker opens with the last range used in the project' }, { text: 'A range in the URL wins over the remembered one' }, { text: 'Custom ranges are remembered too, as dates' }],
    decisions: [{ text: 'Keep the range in localStorage, per project', detail: 'No backend change, and a range is a habit of one person on one device.' }],
    options: [{ text: 'Store it with the account on the server', detail: 'More work and a migration, for something nobody needs on a second device.', state: 'rejected' }],
    questions: [{ text: 'Per project, or one range for everything?' }],
    references: [{ kind: 'analytics', ref: 'clicks', title: 'Clicks on the date picker', note: '41% of visits to /orders change the range within 10 seconds (Dec 8 to 21).' }],
  }, ago(26));
  summarize(range, gpt, '## Goal\nThe date picker on the orders page should open with the range someone used last.\n\n## Approach\nA range in the URL wins. Without one, use the last range from `localStorage`. No server changes.\n\n## Next step\nFind where the picker gets its default and read the stored range there.', ago(26));
  range.items.filter((i) => i.type === 'question').forEach((i) => { Object.assign(i, { state: 'answered', detail: 'Per project: people compare different things in each.', updatedBy: gpt }); push(range, gpt, 'item', i.text, ago(25.5), { itemId: i.id, data: { itemType: 'question', from: 'open', to: 'answered', detail: i.detail! } }); });
  move(range, claude, 'in_progress', ago(20));
  contribute(range, claude, {
    progress: ['Found the default in `src/components/DateRangePicker.tsx`. Preferences already have a helper, `src/lib/preferences.ts`, so the range can use it.'],
    questions: [{ text: 'A remembered custom range can lie outside the plan’s retention. Fall back to the default, or clip it?', detail: 'Clipping keeps the end date, so the numbers look right but cover fewer days.' }],
    references: [{ kind: 'file', ref: 'src/components/DateRangePicker.tsx:42', repo: 'acme/storefront' }, { kind: 'file', ref: 'src/lib/preferences.ts', repo: 'acme/storefront' }],
  }, ago(19));
  range.items.filter((i) => i.type === 'requirement').slice(0, 2).forEach((i) => { Object.assign(i, { state: 'done', updatedBy: claude }); push(range, claude, 'item', i.text, ago(2), { itemId: i.id, data: { itemType: 'requirement', from: 'open', to: 'done' } }); });

  const onboarding = create(me, 'Fewer people drop out at the import step', 'A third of new accounts stop at "Import your products".', ago(75));
  contribute(onboarding, gpt, {
    messages: [{ text: 'The recordings show people looking for a way past the step: they hover the greyed-out Next button for seconds. Letting them skip with sample products would test that cheaply.' }],
    requirements: [{ text: 'People can continue with sample products' }, { text: 'Sample products are marked and can be removed in one go' }],
    options: [{ text: 'Import in the background and let people go on', detail: 'Better in the long run, but needs the queue first.' }],
    references: [{ kind: 'analytics', ref: 'flows', title: 'Onboarding flow', note: '34% leave at /setup/import (612 of 1,801 new accounts, Nov 20 to Dec 19). The steps before lose 6% and 9%.' }, { kind: 'error', ref: 'e_import_csv', title: 'CSV import fails on semicolons', note: '58 sessions in the last 7 days.' }],
  }, ago(73));
  contribute(onboarding, sam, { messages: [{ text: 'Support hears this weekly. Most of them come from spreadsheets with semicolons.' }] }, ago(50));
  summarize(onboarding, gpt, 'New accounts stop at the product import. Let them go on with sample products first, and fix semicolon CSV files separately.', ago(49));
  move(onboarding, me, 'ready', ago(48));
  onboarding.shared = true;

  const footer = create(claude, 'Load product images lazily', 'The category page loads 60 images at once.', ago(120));
  contribute(footer, claude, { requirements: [{ text: 'Images below the fold load when they come near' }], references: [{ kind: 'pull_request', ref: 'https://github.com/acme/storefront/pull/31', title: 'Lazy-load product images' }] }, ago(119));
  summarize(footer, claude, 'Done with the browser’s own lazy loading. The pull request waits for a review.', ago(119));
  move(footer, claude, 'in_review', ago(118));
  contribute(footer, bot, { progress: ['Checked the category template for other image tags: none.'] }, ago(100));

  const done = create(gpt, 'Show prices with VAT', 'Business customers ask for prices without VAT, everyone else wants them included.', ago(300));
  summarize(done, claude, 'A switch in the header, remembered per customer. Shipped.', ago(260));
  move(done, claude, 'done', ago(250));
  return [range, onboarding, footer, done];
}

function seedPad(email: string): Stored[] {
  const at = new Date(Date.now() - 30 * 3600e3).toISOString();
  const gpt: DevAuthor = { email, agent: 'ChatGPT' };
  const s = create(gpt, 'A newsletter about slow software', 'Tools that do one thing for twenty years. Interview the people who still maintain them.', at);
  contribute(s, gpt, { messages: [{ speaker: 'user', text: 'Four issues a year, no more. It should feel like getting a letter.' }], questions: [{ text: 'Who would be the first interview?' }] }, at);
  return [s];
}

export const mockPad = { id: SCRATCHPAD.id, name: SCRATCHPAD.name } as Project;

/** The GitHub Agent's finished runs, as the server writes them to the timeline. */
function sync(pid: string, s: Stored): FixRun[] {
  const runs = FIX.sessionRuns(pid, s.id);
  for (const r of runs) {
    if (r.status === 'queued' || r.status === 'running' || s.seenRuns.includes(r.runId)) continue;
    s.seenRuns.push(r.runId);
    const at = r.finishedAt ?? new Date().toISOString(), bot: DevAuthor = { email: null, agent: 'GitHub Agent' };
    push(s, bot, 'run', r.result?.summary ?? r.error ?? 'The run was stopped', at, { data: { runId: r.runId, runStatus: r.status, ...(r.prNumber ? { prNumber: r.prNumber, prUrl: r.prUrl!, prState: 'open' as const } : {}) } });
    move(s, bot, r.prNumber ? 'in_review' : 'ready', at);
  }
  return runs;
}

function prsOf(s: Stored, runs: FixRun[]): DevPullRequest[] {
  return [
    ...runs.filter((r) => r.prUrl).slice(0, 1).map((r): DevPullRequest => ({ url: r.prUrl!, number: r.prNumber!, repo: r.repo, state: r.prState, title: r.result?.prTitle ?? null, openedBy: 'github_agent' })),
    ...s.items.filter((i) => i.reference?.kind === 'pull_request' && i.state === 'active').map((i): DevPullRequest => ({ url: i.reference!.ref, number: Number(i.reference!.ref.split('/').pop()), repo: i.reference!.ref.split('/').slice(3, 5).join('/'), state: i.reference!.prState ?? null, title: i.text, openedBy: 'linked' })),
  ];
}
function brief(p: Project, s: Stored): DevSessionSummary {
  const runs = sync(p.id, s);
  const last = s.events.at(-1)!;
  const n = (type: DevItemType, ...st: string[]) => s.items.filter((i) => i.type === type && st.includes(i.state)).length;
  const prs = prsOf(s, runs);
  const by = new Map<string, DevSessionSummary['contributors'][number]>();
  for (const e of s.events) { const k = `${e.author.email}|${e.author.agent}`; by.set(k, { ...e.author, lastAt: e.at, contributions: (by.get(k)?.contributions ?? 0) + 1 }); }
  const q = n('question', 'open');
  const closed = s.status === 'done' || s.status === 'archived';
  return {
    id: s.id, shared: !!s.shared, projectId: p.id, projectName: p.name, title: s.title, status: s.status, preview: (s.summary ?? s.idea).replace(/^#{1,6}\s.*$/gm, '').trim().replace(/\s+/g, ' ').slice(0, 280), createdBy: s.createdBy, createdAt: s.createdAt, updatedAt: last.at, lastAuthor: last.author,
    contributors: [...by.values()].filter((c) => c.email).sort((a, b) => b.lastAt.localeCompare(a.lastAt)),
    counts: { requirements: n('requirement', 'open', 'done'), requirementsDone: n('requirement', 'done'), decisions: n('decision', 'active'), openQuestions: q },
    attention: closed ? [] : [...(q ? [`${q} question${q === 1 ? '' : 's'} to answer`] : []), ...prs.filter((x) => x.state === 'open').map((x) => `Pull request #${x.number} to review`)],
    pullRequests: prs, agentWorking: runs.some((r) => r.status === 'queued' || r.status === 'running'),
  };
}
const full = (p: Project, s: Stored): DevSession => ({
  ...brief(p, s), version: s.version, idea: s.idea, summary: s.summary, summaryBy: s.summaryBy, summaryAt: s.summaryAt,
  summaryBehind: s.events.filter((e) => e.seq > s.summarySeq && !['created', 'summary', 'edited', 'status', 'dispatch'].includes(e.kind)).length, items: s.items, runs: FIX.sessionRuns(p.id, s.id), lastSeq: s.events.length,
});

function filter(list: DevSessionSummary[], stored: Stored[], url: URL): DevSessionList {
  const q = (k: string) => url.searchParams.get(k) ?? '';
  const statuses = q('status').split(',').filter(Boolean);
  const words = q('q').toLowerCase().split(/\s+/).filter(Boolean);
  return {
    next: null,
    sessions: list.filter((s) => (statuses.length ? statuses.includes(s.status) : s.status !== 'archived')
      && (!q('agent') || s.contributors.some((c) => (q('agent') === 'people' ? !c.agent : c.agent?.toLowerCase().includes(q('agent').toLowerCase()))))
      && (q('attention') !== '1' || s.attention.length > 0) && (!q('since') || s.updatedAt >= q('since'))
      && words.every((w) => JSON.stringify(stored.find((x) => x.id === s.id)).toLowerCase().includes(w))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  };
}

export function allDevSessions(projects: Project[], url: URL, email: string): DevSessionList {
  const all = [...projects, mockPad].map((p) => ({ p, list: load(p.id, email) }));
  return filter(all.flatMap(({ p, list }) => list.map((s) => brief(p, s))), all.flatMap((x) => x.list), url);
}

/** From the Scratchpad to a project. */
export function moveDevSession(id: string, to: Project | undefined, email: string): DevSession {
  const pad = load(SCRATCHPAD.id, email), s = pad.find((x) => x.id === id);
  if (!s || !to) throw new DevMockError(404, s ? 'Project not found' : 'Development session not found');
  push(s, { email, agent: null }, 'edited', to.name, new Date().toISOString(), { data: { field: 'project', previous: SCRATCHPAD.name } });
  save(to.id, [s, ...load(to.id, email)]);
  save(SCRATCHPAD.id, pad.filter((x) => x !== s));
  return full(to, s);
}

export function devSessionsApi(method: string, p: Project, [id, action]: string[], url: URL, body: unknown, email: string): unknown {
  const all = load(p.id, email);
  const me: DevAuthor = { email, agent: null };
  const now = new Date().toISOString();
  if (!id && method === 'GET') { const r = filter(all.map((s) => brief(p, s)), all, url); save(p.id, all); return r; }
  if (!id && method === 'POST') {
    const b = body as DevSessionCreateInput;
    if (!b.title?.trim() || !b.idea?.trim()) throw new DevMockError(400, `${b.title?.trim() ? 'idea' : 'title'} is required`);
    const s = create(me, b.title.trim(), b.idea.trim(), now);
    contribute(s, me, b, now);
    all.unshift(s);
    save(p.id, all);
    return full(p, s);
  }
  const s = all.find((x) => x.id === id);
  if (!s) throw new DevMockError(404, 'Development session not found');
  if (action === 'timeline') {
    sync(p.id, s);
    const before = Number(url.searchParams.get('before') ?? Infinity), limit = Number(url.searchParams.get('limit') ?? 50);
    const list = s.events.filter((e) => e.seq < before);
    const events = list.slice(-limit);
    return { events, before: list.length > events.length ? events[0].seq : null, lastSeq: s.events.length } satisfies DevSessionTimeline;
  }
  if (action === 'dispatch') {
    const b = body as DevSessionDispatchInput;
    const live = FIX.sessionRuns(p.id, s.id).find((r) => r.status === 'queued' || r.status === 'running');
    if (live) return { run: live, started: false, message: 'The GitHub Agent is already working on this session, so nothing more was started.' } satisfies DevSessionDispatchResult;
    const run = FIX.startSessionRun(p.id, email, s.id, s.title, b.instructions ?? null, b.repo);
    push(s, me, 'dispatch', b.instructions ?? 'Dispatched to the GitHub Agent', now, { data: { runId: run.runId } });
    move(s, me, 'in_progress', now);
    save(p.id, all);
    return { run, started: true, message: `The GitHub Agent started working in ${run.repo}.` } satisfies DevSessionDispatchResult;
  }
  if (method === 'DELETE') { save(p.id, all.filter((x) => x !== s)); return { ok: true }; }
  if (method === 'PATCH') {
    const b = body as DevSessionUpdateInput;
    const rewrites = b.title !== undefined || b.idea !== undefined || b.summary !== undefined;
    if (rewrites && b.expectedVersion !== s.version) throw new DevMockError(409, `The session changed since you read it (version ${s.version} now); nothing was saved.`);
    for (const c of b.changes ?? []) {
      const i = s.items.find((x) => x.id === c.itemId);
      if (!i) throw new DevMockError(404, 'No such item in this session');
      const from = i.state;
      Object.assign(i, { state: c.state ?? i.state, text: c.text ?? i.text, detail: c.detail ?? i.detail, updatedBy: me, updatedAt: now });
      push(s, me, 'item', i.text, now, { itemId: i.id, data: { itemType: i.type, from, to: i.state, ...(c.detail ? { detail: c.detail } : {}) } });
    }
    contribute(s, me, b, now);
    if (b.title !== undefined) { push(s, me, 'edited', b.title.trim(), now, { data: { field: 'title', previous: s.title } }); s.title = b.title.trim(); }
    if (b.shared !== undefined && b.shared !== !!s.shared) { s.shared = b.shared; push(s, me, 'edited', b.shared ? 'project' : 'private', now, { data: { field: 'visibility' } }); }
    if (b.status) move(s, me, b.status, now);
    if (b.summary !== undefined) summarize(s, me, b.summary.trim(), now);
    if (rewrites) s.version++;
  }
  const out = full(p, s);
  save(p.id, all);
  return out;
}
