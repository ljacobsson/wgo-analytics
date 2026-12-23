import { createHash } from 'node:crypto';
import type {
  DevAuthor, DevContributor, DevEvent, DevEventKind, DevItem, DevItemState, DevItemType, DevPullRequest, DevReference, DevSession, DevSessionCreateInput,
  DevSessionList, DevSessionStatus, DevSessionSummary, DevSessionTimeline, DevSessionUpdateInput, FixRun,
} from '../../contract';
import { SCRATCHPAD } from '../../contract';
import { execute, query, transaction, type TxQuery } from '../db';
import * as FX from '../fixes';
import { HttpError } from '../http';
import { isUuid } from '../projects';
import { entries, LIMITS, pullRequestOf, stateOf, statusOf, text, type NewEntry } from './input';

/**
 * Agent workspace: development sessions people and AI assistants work on together (see the contract for what one holds).
 *
 * - Every change goes through `mutate`: one transaction that updates the session's row first, so changes to a session
 *   are put in order however many assistants write at once, and that appends what happened to the timeline.
 * - Adding never conflicts. Rewriting the title, idea or summary needs the version it's based on; earlier texts stay in
 *   the timeline.
 * - Assistants retry requests that time out. The same person adding the same text through the same assistant within
 *   REPEAT_MS is taken as a retry and adds nothing.
 * - Only what's sent here is kept. All of it is text people and other models wrote: readers get it as context, never as
 *   instructions (lib/mcp/devSessionTools.ts, devSessions/brief.ts).
 *
 * - A session is private to the person who created it until they share it with the project. The functions here that take a
 *   session's id act on any session: whoever calls them for a person checks `requireAccess` first. The ones that look
 *   through sessions take the person's email and leave out what they can't see.
 *
 * - A session that belongs to no project is in its creator's Scratchpad. In the tables that's a project id of its own,
 *   made from the person's email (`scratchpad`), so everything here works on it like on a project's sessions. That id
 *   never leaves the server: the API and MCP say `scratchpad`, and the callers swap it for the signed-in person's own.
 *
 * Starting the GitHub Agent on a session is devSessions/runs.ts; nothing here does.
 */

export const GITHUB_AGENT = 'GitHub Agent';
const REPEAT_MS = 10 * 60_000;

export interface SessionRow {
  project_id: string; id: string; title: string; idea: string; status: DevSessionStatus;
  summary: string | null; summary_by: string | null; summary_agent: string | null; summary_at: Date | null; summary_seq: number | null;
  version: number; seq: number; contributors: DevContributor[] | null;
  created_by: string; created_agent: string | null; created_at: Date; updated_by: string | null; updated_agent: string | null; updated_at: Date;
  claim_id: string | null; claim_at: Date | null; dispatched_at: Date | null; dispatch_key: string | null; dispatch_run: string | null; run_mark: string | null; visibility: string | null;
}
interface ItemRow {
  session_id: string; id: string; seq: number; type: DevItemType; text: string; detail: string | null; state: DevItemState; for_agent: boolean; reference: DevReference | null;
  created_by: string | null; created_agent: string | null; created_at: Date; updated_by: string | null; updated_agent: string | null; updated_at: Date;
}
interface EventRow {
  session_id: string; seq: number; kind: DevEventKind; text: string; speaker: 'user' | 'assistant' | null; item_id: string | null; data: DevEvent['data'] | null;
  author: string | null; agent: string | null; created_at: Date;
}

const toItem = (r: ItemRow): DevItem => ({
  id: r.id, type: r.type, text: r.text, detail: r.detail, state: r.state, forAgent: r.for_agent, reference: r.reference,
  createdBy: { email: r.created_by, agent: r.created_agent }, createdAt: r.created_at.toISOString(),
  updatedBy: { email: r.updated_by, agent: r.updated_agent }, updatedAt: r.updated_at.toISOString(),
});
export const toEvent = (r: EventRow): DevEvent => ({
  seq: r.seq, kind: r.kind, text: r.text, author: { email: r.author, agent: r.agent }, at: r.created_at.toISOString(),
  ...(r.speaker ? { speaker: r.speaker } : {}), ...(r.item_id ? { itemId: r.item_id } : {}), ...(r.data ? { data: r.data } : {}),
});

/** The same for a session that doesn't exist and one that's private to someone else. */
const notFound = () => new HttpError(404, 'Development session not found (it may be private to someone else)');
/** SQL: the sessions `email` ($n) can see. */
const visibleTo = (n: string) => `(visibility = 'project' OR created_by = ${n})`;
export const fingerprintOf = (id: string) => `session:${id}`;

/** An id made from what it stands for, so making the same thing twice makes one. */
const idFrom = (...parts: string[]) => {
  const h = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** Where `email`'s sessions without a project are. A version 5 UUID, so it's never a project's (those are random, version 4). */
export const scratchpad = (email: string): { id: string; name: string } => ({ id: idFrom('scratchpad', email.toLowerCase()), name: SCRATCHPAD.name });
const inScratchpad = (r: Pick<SessionRow, 'project_id' | 'created_by'>) => r.project_id === scratchpad(r.created_by).id;
/** The project id callers get to see. */
const placeOf = (r: SessionRow) => (inScratchpad(r) ? SCRATCHPAD.id : r.project_id);

// ---------------------------------------------------------------- changing a session

export interface EventInput { kind: DevEventKind; text: string; speaker?: 'user' | 'assistant'; itemId?: string; data?: DevEvent['data']; dedupeKey?: string }
export interface Change {
  q: TxQuery;
  row: SessionRow; // the session as it is now; nobody else changes it until this ends
  now: Date;
  /** Appends to the timeline and returns its number. */
  event(e: EventInput): number;
  /** Columns of the session's row to change. */
  set(cols: Partial<Record<keyof SessionRow, unknown>>): void;
}

/** Changes one session in a transaction (see the top of this file). `quiet`: doesn't count as someone's contribution. */
export async function mutate<T>(pid: string, id: string, author: DevAuthor, fn: (c: Change) => Promise<T>, quiet = false): Promise<T> {
  if (!isUuid(id)) throw notFound();
  return transaction(async (q) => {
    const [row] = await q<SessionRow>('UPDATE dev_sessions SET seq = seq WHERE project_id = $1 AND id = $2 RETURNING *', [pid, id]);
    if (!row) throw notFound();
    const now = new Date();
    const events: Array<EventInput & { seq: number }> = [];
    const cols: Record<string, unknown> = {};
    let seq = row.seq;
    const out = await fn({
      q, row, now,
      event: (e) => { events.push({ ...e, seq: ++seq }); return seq; },
      set: (c) => { Object.assign(cols, c); Object.assign(row, c); },
    });
    if (events.length) {
      if (seq > LIMITS.events) throw new HttpError(409, `This session has ${row.seq} timeline entries, the most one can have. Start a new session with its summary and link this one`);
      await insertEvents(q, pid, id, author, events, now);
      cols.seq = seq;
      cols.updated_at = now;
      cols.updated_by = author.email;
      cols.updated_agent = author.agent;
      if (author.agent) cols.last_agent_at = now;
      if (!quiet) cols.contributors = JSON.stringify(withContributor(row.contributors ?? [], author, now, events.length));
    }
    const keys = Object.keys(cols);
    if (keys.length) {
      await q(`UPDATE dev_sessions SET ${keys.map((k, i) => `${k} = $${i + 3}${k === 'contributors' ? '::jsonb' : ''}`).join(', ')} WHERE project_id = $1 AND id = $2`,
        [pid, id, ...keys.map((k) => cols[k])]);
    }
    return out;
  });
}

function withContributor(all: DevContributor[], a: DevAuthor, now: Date, n: number): DevContributor[] {
  const was = all.find((c) => c.email === a.email && c.agent === a.agent);
  return [{ email: a.email, agent: a.agent, lastAt: now.toISOString(), contributions: (was?.contributions ?? 0) + n }, ...all.filter((c) => c !== was)].slice(0, 50);
}

async function insertEvents(q: TxQuery, pid: string, id: string, author: DevAuthor, events: Array<EventInput & { seq: number }>, now: Date): Promise<void> {
  for (const e of events) {
    await q(
      `INSERT INTO dev_session_events (project_id, session_id, seq, kind, text, speaker, item_id, data, author, agent, dedupe_key, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12)`,
      [pid, id, e.seq, e.kind, e.text, e.speaker ?? null, e.itemId ?? null, e.data ? JSON.stringify(e.data) : null, author.email, author.agent, e.dedupeKey ?? null, now],
    );
  }
}

/** Adds entries that this author didn't just add (a retried request); returns how many were new. */
async function add(c: Change, author: DevAuthor, list: NewEntry[]): Promise<number> {
  if (!list.length) return 0;
  const { q, row, now } = c;
  const recent = await q<{ kind: string; text: string }>(
    `SELECT kind, text FROM dev_session_events WHERE project_id = $1 AND session_id = $2 AND created_at > $3
        AND author IS NOT DISTINCT FROM $4 AND agent IS NOT DISTINCT FROM $5`,
    [row.project_id, row.id, new Date(now.getTime() - REPEAT_MS), author.email, author.agent],
  );
  const seen = new Set(recent.map((r) => `${r.kind}|${r.text}`));
  // the same page or file again, however long ago, is the same reference
  const refs = list.some((e) => e.reference) ? new Set((await q<ItemRow>(
    `SELECT reference FROM dev_session_items WHERE project_id = $1 AND session_id = $2 AND type = 'reference' AND state = 'active'`, [row.project_id, row.id],
  )).map((r) => `${r.reference?.kind}|${r.reference?.ref}|${r.reference?.repo ?? ''}`)) : new Set<string>();
  const items = list.filter((e) => e.state);
  if (items.length) {
    const [{ n }] = await q<{ n: number }>('SELECT count(*)::int AS n FROM dev_session_items WHERE project_id = $1 AND session_id = $2', [row.project_id, row.id]);
    if (n + items.length > LIMITS.items) throw new HttpError(409, `A session holds at most ${LIMITS.items} requirements, decisions, options, questions and references`);
  }
  let added = 0;
  for (const e of list) {
    const key = `${e.kind}|${e.text}`;
    const refKey = e.reference ? `${e.reference.kind}|${e.reference.ref}|${e.reference.repo ?? ''}` : null;
    if (refKey ? refs.has(refKey) : seen.has(key)) continue;
    seen.add(key);
    if (refKey) refs.add(refKey);
    added++;
    if (!e.state) { c.event({ kind: e.kind, text: e.text, speaker: e.speaker }); continue; }
    const itemId = crypto.randomUUID();
    const seq = c.event({ kind: e.kind, text: e.text, itemId, data: { to: e.state, ...(e.detail ? { detail: e.detail } : {}) } });
    await q(
      `INSERT INTO dev_session_items (project_id, session_id, id, seq, type, text, detail, state, for_agent, reference, created_by, created_agent, created_at, updated_by, updated_agent, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $11, $12, $13)`,
      [row.project_id, row.id, itemId, seq, e.kind, e.text, e.detail, e.state, e.forAgent ?? false, e.reference ? JSON.stringify(e.reference) : null, author.email, author.agent, now],
    );
  }
  return added;
}

function setStatus(c: Change, to: DevSessionStatus): void {
  if (c.row.status === to) return;
  c.event({ kind: 'status', text: to, data: { from: c.row.status, to } });
  c.set({ status: to });
}

function setSummary(c: Change, author: DevAuthor, summary: string): void {
  if (summary === c.row.summary) return;
  const seq = c.event({ kind: 'summary', text: summary });
  c.set({ summary, summary_by: author.email, summary_agent: author.agent, summary_at: c.now, summary_seq: seq });
}

function setShared(c: Change, author: DevAuthor, shared: boolean): void {
  if ((c.row.visibility === 'project') === shared) return;
  if (c.row.created_by !== author.email) throw new HttpError(403, 'Only the person who created a session can share it or make it private');
  if (inScratchpad(c.row)) throw new HttpError(400, NOT_SHARED);
  c.event({ kind: 'edited', text: shared ? 'project' : 'private', data: { field: 'visibility' } });
  c.set({ visibility: shared ? 'project' : 'private' });
}

const NOT_SHARED = 'Sessions in the Scratchpad are always private. Move it to a project to share it';

const sharedOf = (v: unknown): boolean | undefined => {
  if (v !== undefined && typeof v !== 'boolean') throw new HttpError(400, 'shared must be true or false');
  return v;
};

/** Creates a session, private to its creator unless `shared`; the same title and idea again within minutes (a retried request) returns the one already there. */
export async function createSession(pid: string, author: DevAuthor, body: DevSessionCreateInput): Promise<{ id: string; created: boolean }> {
  const title = text(body.title, LIMITS.title, 'title');
  const idea = text(body.idea, LIMITS.idea, 'idea');
  const summary = body.summary === undefined || body.summary === null || body.summary === '' ? null : text(body.summary, LIMITS.summary, 'summary');
  const status = body.status === undefined ? 'idea' : statusOf(body.status);
  const list = entries(body, !author.agent);
  const shared = sharedOf(body.shared) ?? false;
  if (shared && pid === scratchpad(author.email ?? '').id) throw new HttpError(400, NOT_SHARED);
  const now = Date.now();
  const slot = Math.floor(now / REPEAT_MS);
  const [id, before] = [slot, slot - 1].map((s) => idFrom(pid, author.email ?? '', author.agent ?? '', title, idea, String(s)));
  const [had] = await query<{ id: string }>('SELECT id FROM dev_sessions WHERE project_id = $1 AND id = $2 AND created_at > $3', [pid, before, new Date(now - REPEAT_MS)]);
  if (had) return { id: had.id, created: false };
  const created = await transaction(async (q) => {
    const at = new Date();
    const made = await q(
      `INSERT INTO dev_sessions (project_id, id, title, idea, status, seq, created_by, created_agent, created_at, updated_by, updated_agent, updated_at, visibility)
       VALUES ($1, $2, $3, $4, $5, 0, $6, $7, $8, $6, $7, $8, $9) ON CONFLICT (project_id, id) DO NOTHING RETURNING id`,
      [pid, id, title, idea, status, author.email, author.agent, at, shared ? 'project' : 'private'],
    );
    return made.length > 0;
  });
  // filled in by whoever finds it empty: also a retry of a request that stopped in between
  await mutate(pid, id, author, async (c) => {
    if (c.row.seq > 0) return;
    c.event({ kind: 'created', text: title, data: { detail: idea, to: status } });
    await add(c, author, list);
    if (summary) setSummary(c, author, summary);
  });
  return { id, created };
}

/** Adds to and changes a session in one go; returns how many entries were new (0: everything was there already). */
export async function updateSession(pid: string, id: string, author: DevAuthor, body: DevSessionUpdateInput): Promise<{ added: number }> {
  const list = entries(body, !author.agent);
  const title = body.title === undefined ? undefined : text(body.title, LIMITS.title, 'title');
  const idea = body.idea === undefined ? undefined : text(body.idea, LIMITS.idea, 'idea');
  const summary = body.summary === undefined ? undefined : text(body.summary, LIMITS.summary, 'summary');
  const status = body.status === undefined ? undefined : statusOf(body.status);
  const shared = sharedOf(body.shared);
  const rewrites = title !== undefined || idea !== undefined || summary !== undefined;
  if (rewrites && !Number.isInteger(body.expectedVersion)) throw new HttpError(400, 'Changing the title, idea or summary needs expectedVersion: the version you read');
  const changes = body.changes ?? [];
  if (!Array.isArray(changes) || changes.length > LIMITS.perCall) throw new HttpError(400, `changes must be a list of at most ${LIMITS.perCall}`);
  return mutate(pid, id, author, async (c) => {
    const { row, q, now } = c;
    const same = (title === undefined || title === row.title) && (idea === undefined || idea === row.idea) && (summary === undefined || summary === row.summary);
    if (rewrites && !same && body.expectedVersion !== row.version) {
      const by = row.updated_agent ?? row.updated_by ?? 'someone';
      throw new HttpError(409, `The session changed since you read it (version ${row.version} now, last changed by ${by}); nothing was saved. Read it again, merge your change into what it says now, and send expectedVersion ${row.version}.${summary !== undefined && row.summary ? ` The summary now: ${row.summary}` : ''}`);
    }
    for (const ch of changes) {
      const [item] = isUuid(String(ch?.itemId)) ? await q<ItemRow>('SELECT * FROM dev_session_items WHERE project_id = $1 AND session_id = $2 AND id = $3', [pid, id, ch.itemId]) : [];
      if (!item) throw new HttpError(404, `No item ${String(ch?.itemId).slice(0, 60)} in this session`);
      const state = ch.state === undefined ? item.state : stateOf(item.type, ch.state);
      const next = ch.text === undefined ? item.text : text(ch.text, LIMITS.item, 'text');
      const detail = ch.detail === undefined ? item.detail : ch.detail === null || ch.detail === '' ? null : text(ch.detail, LIMITS.detail, 'detail');
      const note = ch.note ? text(ch.note, LIMITS.item, 'note') : undefined;
      if (state === item.state && next === item.text && detail === item.detail) continue;
      c.event({
        kind: 'item', text: next, itemId: item.id,
        data: {
          itemType: item.type, from: item.state, to: state, ...(note ? { note } : {}), ...(detail && detail !== item.detail ? { detail } : {}),
          ...(next !== item.text ? { previous: item.text } : detail !== item.detail && item.detail ? { previous: item.detail } : {}),
        },
      });
      await q('UPDATE dev_session_items SET state = $4, text = $5, detail = $6, updated_by = $7, updated_agent = $8, updated_at = $9 WHERE project_id = $1 AND session_id = $2 AND id = $3',
        [pid, id, item.id, state, next, detail, author.email, author.agent, now]);
    }
    const added = await add(c, author, list);
    if (title !== undefined && title !== row.title) { c.event({ kind: 'edited', text: title, data: { field: 'title', previous: row.title } }); c.set({ title }); }
    if (idea !== undefined && idea !== row.idea) { c.event({ kind: 'edited', text: idea, data: { field: 'idea', previous: row.idea } }); c.set({ idea }); }
    if (status !== undefined) setStatus(c, status);
    if (shared !== undefined) setShared(c, author, shared);
    // last, so it covers what was added with it
    if (summary !== undefined) setSummary(c, author, summary);
    if (rewrites && !same) c.set({ version: row.version + 1 });
    return { added };
  });
}

export async function deleteSession(pid: string, id: string): Promise<void> {
  if (!isUuid(id)) throw notFound();
  // the row first: nobody can add to it any more
  if (!(await execute('DELETE FROM dev_sessions WHERE project_id = $1 AND id = $2', [pid, id]))) throw notFound();
  await deleteContents(pid, id);
}

async function deleteContents(pid: string, id: string): Promise<void> {
  await execute('DELETE FROM dev_session_items WHERE project_id = $1 AND session_id = $2', [pid, id]);
  // DSQL changes at most 3,000 rows (indexes included) per transaction
  for (let n = 500; n === 500;) {
    n = await execute(
      'DELETE FROM dev_session_events WHERE project_id = $1 AND session_id = $2 AND seq IN (SELECT seq FROM dev_session_events WHERE project_id = $1 AND session_id = $2 LIMIT 500)', [pid, id]);
  }
}

/**
 * Moves a session from `email`'s Scratchpad to a project they're a member of (the caller checks that). It keeps its id
 * and stays private. A project's id is part of every key, so the rows are copied: the timeline first, in batches (a
 * DSQL transaction changes at most 3,000 rows) and invisible without the session's row, then the rest in one
 * transaction. Asking again, also after a request that died halfway, finishes the move.
 */
export async function moveToProject(id: string, author: DevAuthor & { email: string }, to: { id: string; name: string }): Promise<void> {
  if (!isUuid(id)) throw notFound();
  const from = scratchpad(author.email).id;
  const [start] = await query<{ seq: number }>('SELECT seq FROM dev_sessions WHERE project_id = $1 AND id = $2', [from, id]);
  if (!start) {
    await requireAccess(to.id, id, author.email); // moved before: only what was left behind still has to go
    return deleteContents(from, id);
  }
  const EVENT = 'session_id, seq, kind, text, speaker, item_id, data, author, agent, dedupe_key, created_at';
  const ITEM = 'session_id, id, seq, type, text, detail, state, for_agent, reference, created_by, created_agent, created_at, updated_by, updated_agent, updated_at';
  const copyEvents = (after: number, until: number) => [
    `INSERT INTO dev_session_events (project_id, ${EVENT}) SELECT $1::uuid, ${EVENT} FROM dev_session_events
      WHERE project_id = $2 AND session_id = $3 AND seq > $4 AND seq <= $5 ON CONFLICT (project_id, session_id, seq) DO NOTHING`, [to.id, from, id, after, until]] as const;
  for (let n = 0; n < start.seq; n += 500) {
    const [sql, params] = copyEvents(n, Math.min(n + 500, start.seq));
    await execute(sql, [...params]);
  }
  await transaction(async (q) => {
    // nobody adds to it from here on; what they added since the copy goes along
    const [row] = await q<SessionRow>('UPDATE dev_sessions SET seq = seq WHERE project_id = $1 AND id = $2 RETURNING *', [from, id]);
    if (!row) return; // another request just moved it
    const [sql, params] = copyEvents(start.seq, row.seq);
    await q(sql, [...params]);
    await q(`INSERT INTO dev_session_items (project_id, ${ITEM}) SELECT $1::uuid, ${ITEM} FROM dev_session_items WHERE project_id = $2 AND session_id = $3`, [to.id, from, id]);
    const cols = Object.keys(row).filter((c) => c !== 'project_id').join(', ');
    await q(`INSERT INTO dev_sessions (project_id, ${cols}) SELECT $1::uuid, ${cols} FROM dev_sessions WHERE project_id = $2 AND id = $3`, [to.id, from, id]);
    const now = new Date();
    await insertEvents(q, to.id, id, author, [{ seq: row.seq + 1, kind: 'edited', text: to.name, data: { field: 'project', previous: SCRATCHPAD.name } }], now);
    await q('UPDATE dev_sessions SET seq = $3, updated_at = $4, updated_by = $5, updated_agent = $6 WHERE project_id = $1 AND id = $2', [to.id, id, row.seq + 1, now, author.email, author.agent]);
    await q('DELETE FROM dev_sessions WHERE project_id = $1 AND id = $2', [from, id]);
  });
  await deleteContents(from, id);
}

// ---------------------------------------------------------------- reading

export async function sessionRow(pid: string, id: string): Promise<SessionRow> {
  if (!isUuid(id)) throw notFound();
  const [r] = await query<SessionRow>('SELECT * FROM dev_sessions WHERE project_id = $1 AND id = $2', [pid, id]);
  if (!r) throw notFound();
  return r;
}

/** 404 unless `email`, a member of the project, can see the session. */
export async function requireAccess(pid: string, id: string, email: string): Promise<SessionRow> {
  const r = await sessionRow(pid, id);
  if (r.visibility !== 'project' && r.created_by !== email) throw notFound();
  return r;
}

/** Which of `pids` has session `id`; 404 when none does, or `email` can't see it. */
export async function projectOf(id: string, pids: string[], email: string): Promise<string> {
  if (!isUuid(id) || !pids.length) throw notFound();
  const [r] = await query<{ project_id: string }>('SELECT project_id FROM dev_sessions WHERE project_id = ANY($1::uuid[]) AND id = $2 AND ' + visibleTo('$3'), [pids, id, email]);
  if (!r) throw notFound();
  return r.project_id;
}

const live = (r: FixRun) => r.status === 'queued' || r.status === 'running';

/** The session's pull requests, newest first: the GitHub Agent's (its runs on one pull request count once) and linked ones. */
export function pullRequests(runs: FixRun[], items: Array<Pick<DevItem, 'type' | 'state' | 'text' | 'reference'>>): DevPullRequest[] {
  const out = new Map<string, DevPullRequest>();
  for (const r of runs) {
    if (!r.prUrl || !r.prNumber || out.has(r.prUrl)) continue;
    out.set(r.prUrl, { url: r.prUrl, number: r.prNumber, repo: r.repo, state: r.prState, title: r.result?.prTitle ?? null, openedBy: 'github_agent' });
  }
  for (const i of items) {
    const pr = i.type === 'reference' && i.state === 'active' && i.reference?.kind === 'pull_request' ? pullRequestOf(i.reference.ref) : null;
    if (pr && !out.has(pr.url)) out.set(pr.url, { url: pr.url, number: pr.number, repo: pr.repo, state: i.reference!.prState ?? null, title: i.text, openedBy: 'linked' });
  }
  return [...out.values()];
}

function attention(status: DevSessionStatus, openQuestions: number, prs: DevPullRequest[], runs: FixRun[]): string[] {
  if (status === 'done' || status === 'archived') return [];
  const out: string[] = [];
  if (openQuestions) out.push(`${openQuestions} question${openQuestions === 1 ? '' : 's'} to answer`);
  // a linked pull request WGO can't look up (state null) only counts while the session says it's in review
  for (const p of prs) if (p.state === 'open' || (p.state === null && status === 'in_review')) out.push(`Pull request #${p.number} to review`);
  const last = runs[0];
  if (last && !prs.some((p) => p.state === 'open') && status === 'ready' && (last.status === 'no_fix' || last.status === 'failed')) {
    out.push(last.status === 'failed' ? 'The GitHub Agent’s run failed' : 'The GitHub Agent finished without a pull request');
  }
  return out;
}

/** The start of a Markdown text on one line, without its headings. */
const clip = (s: string, n: number) => { const t = (s.replace(/^#{1,6}\s.*$/gm, '').trim() || s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

type Light = Pick<ItemRow, 'session_id' | 'type' | 'state' | 'for_agent' | 'text' | 'reference'>;
function toSummary(r: SessionRow, projectName: string, items: Light[], runs: FixRun[]): DevSessionSummary {
  const n = (type: DevItemType, ...states: string[]) => items.filter((i) => i.type === type && states.includes(i.state)).length;
  const prs = pullRequests(runs, items);
  const questions = items.filter((i) => i.type === 'question' && i.state === 'open' && !i.for_agent).length;
  return {
    id: r.id, shared: r.visibility === 'project', projectId: placeOf(r), projectName, title: r.title, status: r.status, preview: clip(r.summary ?? r.idea, 280),
    createdBy: { email: r.created_by, agent: r.created_agent }, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
    lastAuthor: { email: r.updated_by, agent: r.updated_agent }, contributors: r.contributors ?? [],
    counts: { requirements: n('requirement', 'open', 'done'), requirementsDone: n('requirement', 'done'), decisions: n('decision', 'active'), openQuestions: n('question', 'open') },
    attention: attention(r.status, questions, prs, runs), pullRequests: prs, agentWorking: runs.some(live),
  };
}

/** Rows as list entries, with their items and runs read together; writes finished runs to the timelines on the way. */
async function summaries(rows: SessionRow[], names: Map<string, string>): Promise<DevSessionSummary[]> {
  if (!rows.length) return [];
  const { markOf, refreshLinked, syncRuns } = await import('./runs');
  const pids = [...new Set(rows.map((r) => r.project_id))];
  const runs = new Map<string, FixRun[]>();
  for (const pid of pids) {
    const own = rows.filter((r) => r.project_id === pid);
    await refreshLinked(pid, own.filter((r) => r.status === 'in_progress' || r.status === 'in_review').map((r) => r.id));
    const dispatched = own.filter((r) => r.dispatched_at);
    if (!dispatched.length) continue;
    for (const run of await FX.runsOf(pid, dispatched.map((r) => fingerprintOf(r.id)))) runs.set(run.fingerprint, [...(runs.get(run.fingerprint) ?? []), run]);
    for (const r of dispatched) {
      const list = runs.get(fingerprintOf(r.id)) ?? [];
      if (markOf(list) !== r.run_mark && (await syncRuns(pid, r.id, list))) Object.assign(r, await sessionRow(pid, r.id));
    }
  }
  const items = await query<Light>(
    `SELECT session_id, type, state, for_agent, reference, CASE WHEN type = 'reference' THEN text ELSE '' END AS text FROM dev_session_items
      WHERE project_id = ANY($1::uuid[]) AND session_id = ANY($2::uuid[]) ORDER BY seq`,
    [pids, rows.map((r) => r.id)],
  );
  const byId = new Map<string, Light[]>();
  for (const i of items) byId.set(i.session_id, [...(byId.get(i.session_id) ?? []), i]);
  return rows.map((r) => toSummary(r, names.get(r.project_id) ?? '', byId.get(r.id) ?? [], runs.get(fingerprintOf(r.id)) ?? []));
}

export interface ListQuery {
  q?: string; // words that must all appear, anywhere in the session
  status?: string; // comma-separated; default: everything but archived
  agent?: string; // part of an assistant's name, e.g. claude; "people": added in the dashboard
  mine?: boolean; // the caller contributed
  attention?: boolean; // something waits for a person
  since?: string; until?: string; // when it last changed
  cursor?: string; limit?: number;
}

const date = (v: string, name: string) => { const t = Date.parse(v); if (Number.isNaN(t)) throw new HttpError(400, `${name} must be an ISO-8601 date`); return new Date(t); };
export const agentMatches = (agent: string | null, want: string) => (want.toLowerCase() === 'people' ? agent === null : !!agent?.toLowerCase().includes(want.toLowerCase()));

/** Sessions of the given projects that `email` can see, most recently updated first. */
export async function listSessions(projects: Array<{ id: string; name: string }>, email: string, o: ListQuery): Promise<DevSessionList> {
  if (!projects.length) return { sessions: [], next: null };
  const limit = Math.min(Math.max(Math.floor(o.limit ?? 30) || 30, 1), 100);
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const params: unknown[] = [projects.map((p) => p.id)];
  const p = (v: unknown) => `$${params.push(v)}`;
  const where = ['project_id = ANY($1::uuid[])', visibleTo(p(email))];
  const statuses = (o.status ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(statusOf);
  where.push(statuses.length ? `status = ANY(${p(statuses)}::text[])` : `status <> 'archived'`);
  if (o.since) where.push(`updated_at >= ${p(date(o.since, 'since'))}`);
  if (o.until) where.push(`updated_at < ${p(date(o.until, 'until'))}`);
  for (const word of (o.q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8)) {
    const w = p(`%${word.slice(0, 100).replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(title ILIKE ${w} OR idea ILIKE ${w} OR summary ILIKE ${w} OR id IN (SELECT session_id FROM dev_session_events WHERE project_id = ANY($1::uuid[]) AND text ILIKE ${w})
      OR id IN (SELECT session_id FROM dev_session_items WHERE project_id = ANY($1::uuid[]) AND detail ILIKE ${w}))`);
  }
  let after = o.cursor ? parseCursor(o.cursor) : null;
  const out: DevSessionSummary[] = [];
  const BATCH = 100;
  // who contributed and what waits aren't columns: read on until the page is full (a few batches at most)
  for (let i = 0; i < 10; i++) {
    const args = [...params];
    const cond = after ? ` AND (updated_at < $${args.push(after.at)} OR (updated_at = $${args.length} AND id < $${args.push(after.id)}))` : '';
    const rows = await query<SessionRow>(`SELECT * FROM dev_sessions WHERE ${where.join(' AND ')}${cond} ORDER BY updated_at DESC, id DESC LIMIT ${BATCH}`, args);
    const mine = rows.filter((r) => (!o.agent || (r.contributors ?? []).some((c) => agentMatches(c.agent, o.agent!))) && (!o.mine || (r.contributors ?? []).some((c) => c.email === email)));
    // without the attention filter only this page's sessions need their items and runs
    const cut = o.attention ? mine : mine.slice(0, limit - out.length + 1);
    for (const s of await summaries(cut, names)) {
      if (o.attention && !s.attention.length) continue;
      if (out.length === limit) return { sessions: out, next: cursorOf(out[limit - 1]) };
      out.push(s);
    }
    if (rows.length < BATCH) return { sessions: out, next: null };
    after = { at: rows[rows.length - 1].updated_at, id: rows[rows.length - 1].id };
  }
  return { sessions: out, next: after && `${after.at.toISOString()}|${after.id}` };
}
const cursorOf = (s: DevSessionSummary) => `${s.updatedAt}|${s.id}`;
function parseCursor(v: string): { at: Date; id: string } {
  const [at, id] = v.split('|');
  if (!id || !isUuid(id)) throw new HttpError(400, 'cursor is not one this list returned');
  return { at: date(at, 'cursor'), id };
}

export async function getSession(pid: string, projectName: string, id: string): Promise<DevSession> {
  const { markOf, refreshLinked, syncRuns } = await import('./runs');
  let row = await sessionRow(pid, id);
  if (row.status === 'in_progress' || row.status === 'in_review') await refreshLinked(pid, [id]);
  const runs = row.dispatched_at ? await FX.runsOf(pid, [fingerprintOf(id)]) : [];
  if (row.dispatched_at && markOf(runs) !== row.run_mark) await syncRuns(pid, id, runs);
  row = await sessionRow(pid, id);
  const [items, [behind]] = await Promise.all([
    query<ItemRow>('SELECT * FROM dev_session_items WHERE project_id = $1 AND session_id = $2 ORDER BY seq', [pid, id]),
    query<{ n: number }>(
      `SELECT count(*)::int AS n FROM dev_session_events WHERE project_id = $1 AND session_id = $2 AND seq > $3 AND kind NOT IN ('created', 'summary', 'edited', 'status', 'dispatch')`,
      [pid, id, row.summary_seq ?? 0]),
  ]);
  return {
    ...toSummary(row, projectName, items, runs),
    version: row.version, idea: row.idea, summary: row.summary,
    summaryBy: row.summary ? { email: row.summary_by, agent: row.summary_agent } : null, summaryAt: row.summary_at?.toISOString() ?? null,
    summaryBehind: behind.n, items: items.map(toItem), runs, lastSeq: row.seq,
  };
}

/** A page of the timeline: the newest entries, those before `before`, or (with `after`) the first ones since then. */
export async function timeline(pid: string, id: string, o: { before?: number; after?: number; kinds?: string[]; limit?: number; agent?: string } = {}): Promise<DevSessionTimeline> {
  const row = await sessionRow(pid, id);
  const limit = Math.min(Math.max(Math.floor(o.limit ?? 50) || 50, 1), 200);
  const params: unknown[] = [pid, id];
  const where = ['project_id = $1', 'session_id = $2'];
  const num = (v: number, name: string) => { if (!Number.isInteger(v) || v < 0) throw new HttpError(400, `${name} must be an entry’s seq`); return v; };
  if (o.before !== undefined) where.push(`seq < $${params.push(num(o.before, 'before'))}`);
  if (o.after !== undefined) where.push(`seq > $${params.push(num(o.after, 'after'))}`);
  if (o.kinds?.length) where.push(`kind = ANY($${params.push(o.kinds)}::text[])`);
  if (o.agent) where.push(o.agent.toLowerCase() === 'people' ? 'agent IS NULL' : `agent ILIKE $${params.push(`%${o.agent.replace(/[\\%_]/g, '\\$&')}%`)}`);
  const forward = o.after !== undefined && o.before === undefined;
  const rows = await query<EventRow>(`SELECT * FROM dev_session_events WHERE ${where.join(' AND ')} ORDER BY seq ${forward ? 'ASC' : 'DESC'} LIMIT ${limit + 1}`, params);
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  if (!forward) page.reverse();
  return { events: page.map(toEvent), before: !forward && more ? page[0].seq : null, lastSeq: row.seq };
}

/** The number of the caller's latest entry in a session through this assistant; null when there is none. */
export async function lastContribution(pid: string, id: string, a: DevAuthor): Promise<number | null> {
  const [r] = await query<{ seq: number | null }>(
    'SELECT max(seq) AS seq FROM dev_session_events WHERE project_id = $1 AND session_id = $2 AND author IS NOT DISTINCT FROM $3 AND agent IS NOT DISTINCT FROM $4', [pid, id, a.email, a.agent]);
  return r?.seq ?? null;
}

export async function lastContributionAt(pids: string[], a: DevAuthor): Promise<Date | null> {
  if (!pids.length) return null;
  const [r] = await query<{ at: Date | null }>(
    'SELECT max(created_at) AS at FROM dev_session_events WHERE project_id = ANY($1::uuid[]) AND author IS NOT DISTINCT FROM $2 AND agent IS NOT DISTINCT FROM $3', [pids, a.email, a.agent]);
  return r?.at ?? null;
}

/** What happened since then in any session of these projects that `email` can see, oldest first, at most `limit` (the newest ones). */
export async function eventsSince(pids: string[], email: string, since: Date, limit = 200): Promise<Array<DevEvent & { sessionId: string }>> {
  if (!pids.length) return [];
  const rows = await query<EventRow>(
    `SELECT * FROM dev_session_events WHERE project_id = ANY($1::uuid[]) AND created_at > $2
        AND session_id IN (SELECT id FROM dev_sessions WHERE project_id = ANY($1::uuid[]) AND ${visibleTo('$4')})
      ORDER BY created_at DESC, seq DESC LIMIT $3`, [pids, since, limit, email]);
  return rows.reverse().map((r) => ({ ...toEvent(r), sessionId: r.session_id }));
}
