import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { ErasureCounts, ErasureMode, ErasureRequest, ErasureStatus } from '../contract';
import { execute, insertRows, query } from './db';
import { HttpError } from './http';
import { getSecret, putSecret } from './installSettings';
import { duckQuery, inList, rawRelation } from './store/duck';
import { location, type StoredFile } from './store/files';
import { rewriteFiles, writtenAt } from './store/maintain';
import { dayOfKey, dayPrefix, projectPrefix, type RawTable } from './store/tables';

/**
 * GDPR requests: delete or de-identify one person's data. A request is queued here and carried out by the maintenance
 * job (runErasures), which resumes where it stopped, like the rest of maintenance.
 *
 * The subject is a user id (what identify() was given) or the anonymous id of a visitor who never identified. A user's
 * data is every event carrying their id, plus the anonymous events of the browsers (anon ids, A) they own: identities
 * keeps the first user seen on an anon id, so an anon id another user claimed first isn't theirs. Sessions (S) only
 * count as theirs when nobody else's events are in them; a session shared with someone else (S_shared, e.g. a logout
 * and another login mid-session) keeps the other person's rows. Only its recording goes, because it shows both.
 *
 *  delete      drops the person's rows.
 *  deidentify  keeps them with every id replaced by a pseudonym (`anon_` + keyed hash, one key per request, dropped
 *              when it's done) and no location or identify() traits. Totals stay the same. Pseudonymised data, not
 *              anonymous: URLs, titles and custom props stay as captured.
 * Recordings and survey responses are deleted in both modes.
 *
 * Raw tables are Parquet files that are never changed in place: files holding matching rows are rewritten to new keys
 * (store/maintain.ts rewriteFiles). The job runs inside the maintenance function, so it never races compaction or
 * retention; ingest only adds files, and files written after the request was filed are checked again before it's done.
 */

const STALL_LIMIT = 5;
const FILE_TABLES: RawTable[] = ['events', 'visitor_days', 'replays', 'llm_calls'];
const BATCH = 500;
const MAX_ID = 256;

interface Pending { table: RawTable; key: string; n: number }

interface Progress {
  /** files: the tables day by day; late: files written since the request; db: PostgreSQL rows */
  phase: 'files' | 'late' | 'db';
  table: RawTable;
  /** last day of `table` done */
  day: string | null;
  /** the day `pending` belongs to (files phase) */
  scanning: string | null;
  /** matching files still to rewrite; null = not looked for yet */
  pending: Pending[] | null;
  /** files this request wrote: they need no second look */
  written: string[];
}

interface Row {
  project_id: string;
  id: string;
  mode: ErasureMode;
  user_id: string | null;
  anon_id: string | null;
  subject_hash: string;
  requested_by: string;
  status: ErasureStatus;
  secret: string | null;
  anon_ids: string[] | null;
  session_ids: string[] | null;
  shared_session_ids: string[] | null;
  progress: Progress | null;
  stalled_runs: number;
  counts: ErasureCounts | null;
  error: string | null;
  created_at: Date;
  completed_at: Date | null;
}

const NO_COUNTS: ErasureCounts = { events: 0, visitorDays: 0, replayChunks: 0, recordings: 0, surveyResponses: 0, identities: 0, files: 0, llmCalls: 0 };
const COUNT_OF: Record<string, keyof ErasureCounts> = { events: 'events', visitor_days: 'visitorDays', replays: 'replayChunks', llm_calls: 'llmCalls' };

const toRequest = (r: Row): ErasureRequest => ({
  id: r.id,
  mode: r.mode,
  status: r.status,
  userId: r.status === 'done' ? null : r.user_id,
  anonId: r.status === 'done' ? null : r.anon_id,
  subjectHash: r.subject_hash,
  requestedBy: r.requested_by,
  createdAt: r.created_at.toISOString(),
  completedAt: r.completed_at?.toISOString() ?? null,
  error: r.error,
  counts: r.counts,
});

const COLS = 'project_id, id, mode, user_id, anon_id, subject_hash, requested_by, status, counts, error, created_at, completed_at';

// ---------------------------------------------------------------- subject hash

let hmacKey: Promise<string> | null = null;

/**
 * The install's key for subject hashes. Deployed it's a generated secret (<stack>/erasure-key, template.yaml); locally
 * ERASURE_KEY, or one made up once and kept in install_settings.
 */
function subjectKey(): Promise<string> {
  if (process.env.ERASURE_KEY) return Promise.resolve(process.env.ERASURE_KEY);
  hmacKey ??= (async () => {
    const v = await getSecret('erasure-key');
    if (v) return v;
    if (process.env.SECRET_PREFIX) throw new Error('secret erasure-key is missing');
    await putSecret('erasure-key', randomBytes(32).toString('hex'), 'system');
    return (await getSecret('erasure-key'))!;
  })().catch((err) => {
    hmacKey = null;
    throw err;
  });
  return hmacKey;
}

export async function subjectHash(pid: string, kind: 'user' | 'anon', value: string): Promise<string> {
  return createHmac('sha256', await subjectKey()).update(`${pid}|${kind}|${value}`).digest('hex');
}

/** The pseudonym of an id in de-identify mode; DuckDB's PSEUDO_SQL computes the same. */
export const pseudonym = (secret: string, v: string) => 'anon_' + createHash('sha256').update(secret + v).digest('hex').slice(0, 24);

// ---------------------------------------------------------------- requests

function parseInput(body: unknown): { kind: 'user' | 'anon'; value: string; mode: ErasureMode } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (b.mode !== 'delete' && b.mode !== 'deidentify') throw new HttpError(400, "mode is required: 'delete' or 'deidentify'");
  const user = b.userId, anon = b.anonId;
  if ((user === undefined || user === null || user === '') === (anon === undefined || anon === null || anon === '')) {
    throw new HttpError(400, 'Give exactly one of userId and anonId');
  }
  const kind = user !== undefined && user !== null && user !== '' ? 'user' : 'anon';
  const value = kind === 'user' ? user : anon;
  if (typeof value !== 'string' || value.length > MAX_ID) throw new HttpError(400, `${kind === 'user' ? 'userId' : 'anonId'} must be a string of at most ${MAX_ID} characters`);
  return { kind, value, mode: b.mode };
}

/**
 * File a request. The same subject again returns the open (pending or failed) request, set to pending; a delete turns
 * an open de-identify into a delete (rows it already rewrote are found through their pseudonyms). A delete after a
 * completed de-identify is refused: the person's rows no longer carry their id.
 */
export async function createErasure(pid: string, body: unknown, requestedBy: string): Promise<ErasureRequest> {
  const { kind, value, mode } = parseInput(body);
  const hash = await subjectHash(pid, kind, value);
  const existing = await query<Row>(
    `SELECT ${COLS} FROM erasure_requests WHERE project_id = $1 AND subject_hash = $2 ORDER BY created_at DESC`, [pid, hash]);
  const deidentified = existing.find((r) => r.status === 'done' && r.mode === 'deidentify');
  if (mode === 'delete' && deidentified) {
    throw new HttpError(409, `This ${kind === 'user' ? 'user' : 'visitor'} was de-identified on ${deidentified.completed_at!.toISOString().slice(0, 10)}. `
      + "Their events no longer carry the id, so they can't be found and deleted.");
  }
  if (kind === 'anon') {
    const [pair] = await query<{ user_id: string }>('SELECT user_id FROM identities WHERE project_id = $1 AND anon_id = $2', [pid, value]);
    if (pair) throw new HttpError(409, 'This anonymous id identified as a user. File the request with their user id: that covers their anonymous ids too.');
  }
  const open = existing.find((r) => r.status !== 'done');
  if (open) {
    const next: ErasureMode = open.mode === 'delete' || mode === 'delete' ? 'delete' : 'deidentify';
    const switching = next !== open.mode;
    const [r] = await query<Row>(
      `UPDATE erasure_requests SET status = 'pending', error = NULL, stalled_runs = 0, mode = $3,
         progress = CASE WHEN $4 THEN NULL ELSE progress END, counts = CASE WHEN $4 THEN NULL ELSE counts END
       WHERE project_id = $1 AND id = $2 RETURNING ${COLS}`,
      [pid, open.id, next, switching],
    );
    return toRequest(r);
  }
  const [r] = await query<Row>(
    `INSERT INTO erasure_requests (project_id, id, mode, user_id, anon_id, subject_hash, requested_by, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending') RETURNING ${COLS}`,
    [pid, randomUUID(), mode, kind === 'user' ? value : null, kind === 'anon' ? value : null, hash, requestedBy],
  );
  return toRequest(r);
}

export async function listErasures(pid: string): Promise<ErasureRequest[]> {
  const rows = await query<Row>(`SELECT ${COLS} FROM erasure_requests WHERE project_id = $1 ORDER BY created_at DESC LIMIT 200`, [pid]);
  return rows.map(toRequest);
}

export async function getErasure(pid: string, id: string): Promise<ErasureRequest> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError(404, 'Request not found');
  const [r] = await query<Row>(`SELECT ${COLS} FROM erasure_requests WHERE project_id = $1 AND id = $2`, [pid, id]);
  if (!r) throw new HttpError(404, 'Request not found');
  return toRequest(r);
}

// ---------------------------------------------------------------- the job

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const litList = (vals: string[]) => (vals.length ? `(${vals.map(lit).join(', ')})` : '(NULL)');

/** Stops the request for this run: a request filed meanwhile changed its mode (or it was failed elsewhere). */
class Changed extends Error {}

interface Job {
  r: Row;
  p: Progress;
  counts: ErasureCounts;
  /** something was saved this run */
  progressed: boolean;
  lastError: string | null;
}

/**
 * The ids each column is matched against. A delete also matches the pseudonyms of a de-identify that ran first (same
 * request, same secret); a de-identify matches raw ids only, so it never pseudonymises a pseudonym.
 */
function idSets(r: Row) {
  const secret = r.secret!;
  const withPseudo = (vals: string[]) => (r.mode === 'delete' ? [...vals, ...vals.map((v) => pseudonym(secret, v))] : vals);
  const own = r.session_ids ?? [];
  return {
    users: r.user_id ? withPseudo([r.user_id]) : [],
    anons: withPseudo(r.anon_ids ?? []),
    sessions: withPseudo(own),
    /** recordings: every session the person was in (they're deleted, never pseudonymised) */
    allSessions: [...own, ...(r.shared_session_ids ?? [])],
  };
}

/** The person's rows in a raw table, as a predicate over its columns (values inlined; COPY takes no list params). */
function matchSql(table: RawTable, r: Row): string {
  const s = idSets(r);
  const users = litList(s.users), anons = litList(s.anons);
  switch (table) {
    case 'events':
      return `coalesce(user_id IN ${users} OR (user_id IS NULL AND (anon_id IN ${anons} OR session_id IN ${litList(s.sessions)})), false)`;
    case 'visitor_days':
      return `coalesce(person IN ${users} OR user_id IN ${users} OR (user_id IS NULL AND anon_id IN ${anons}), false)`;
    case 'replays':
      return `coalesce(anon_id IN ${litList(r.anon_ids ?? [])} OR session_id IN ${litList(s.allSessions)}, false)`;
    // LLM calls know only the backend's user id (enduser.id / user.id), no anonymous or session id
    case 'llm_calls':
      return `coalesce(user_id IN ${users}, false)`;
    default:
      throw new Error(`no erasure for ${table}`);
  }
}

/** What a rewritten file keeps of the relation `rel` of its rows. */
function transformSql(table: RawTable, r: Row): (rel: string) => string {
  const m = matchSql(table, r);
  if (r.mode === 'delete' || table === 'replays') return (rel) => `SELECT * FROM (${rel}) WHERE NOT ${m}`;
  const P = (c: string) => `CASE WHEN __m THEN 'anon_' || left(sha256(${lit(r.secret!)} || ${c}), 24) ELSE ${c} END AS ${c}`;
  const none = (c: string) => `CASE WHEN __m THEN NULL ELSE ${c} END AS ${c}`;
  const replace = table === 'events'
    ? [P('user_id'), P('anon_id'), P('session_id'), none('city'), none('region'), none('lat'), none('lon'),
        `CASE WHEN __m AND type = 'identify' THEN NULL ELSE props END AS props`]
    : table === 'llm_calls' ? [P('user_id')]
    : [P('person'), P('anon_id'), P('user_id')];
  return (rel) => `SELECT * REPLACE (${replace.join(', ')}) FROM (SELECT *, ${m} AS __m FROM (${rel}))`;
}

/** Files of `files` that hold rows of the person, with how many. */
async function matchingFiles(table: RawTable, files: StoredFile[], r: Row): Promise<Pending[]> {
  if (!files.length) return [];
  const loc = location();
  const byUrl = new Map(files.map((f) => [loc.url(f.key), f.key]));
  const rows = await duckQuery<{ filename: string; n: number }>(
    `SELECT filename, count(*)::INTEGER AS n
     FROM read_parquet([${[...byUrl.keys()].map(lit).join(', ')}], filename = true, union_by_name = true)
     WHERE ${matchSql(table, r)} GROUP BY filename ORDER BY filename`,
  );
  return rows.map((x) => {
    const key = byUrl.get(x.filename) ?? files.find((f) => x.filename.endsWith(f.key))?.key;
    if (!key) throw new Error(`unknown file ${x.filename}`);
    return { table, key, n: x.n };
  });
}

/** Save progress; fails with Changed when the request's mode or status changed underneath. */
async function save(job: Job, extra: { sql: string; params: unknown[] } = { sql: '', params: [] }): Promise<void> {
  const params: unknown[] = [job.r.project_id, job.r.id, job.r.mode, JSON.stringify(job.p), JSON.stringify(job.counts)];
  const sql = extra.sql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + params.length}`);
  const n = await execute(
    `UPDATE erasure_requests SET progress = $4::jsonb, counts = $5::jsonb, stalled_runs = 0${sql}
     WHERE project_id = $1 AND id = $2 AND mode = $3 AND status = 'pending'`,
    [...params, ...extra.params],
  );
  if (!n) throw new Changed();
  job.progressed = true;
}

/** Find the person's anon ids and sessions (once: rewritten files no longer carry the subject). */
async function resolve(job: Job): Promise<void> {
  const { r } = job;
  const pid = r.project_id, U = r.user_id;
  const events = await location().list(projectPrefix('events', pid));
  let A: string[];
  if (U) {
    const cand = new Set<string>();
    const days = await location().list(projectPrefix('visitor_days', pid));
    for (const x of await duckQuery<{ anon_id: string }>(
      `SELECT DISTINCT anon_id FROM (${rawRelation('events', events)}) WHERE user_id = $1 AND anon_id IS NOT NULL
       UNION SELECT DISTINCT anon_id FROM (${rawRelation('visitor_days', days)}) WHERE user_id = $1 AND anon_id IS NOT NULL`, [U])) cand.add(x.anon_id);
    for (const x of await query<{ anon_id: string }>('SELECT anon_id FROM identities WHERE project_id = $1 AND user_id = $2', [pid, U])) cand.add(x.anon_id);
    // first user seen on an anon id owns it (lib/identities.ts): another user's browser isn't this person's
    const claimed = await query<{ anon_id: string; user_id: string }>(
      'SELECT anon_id, user_id FROM identities WHERE project_id = $1 AND anon_id = ANY($2::text[])', [pid, [...cand]]);
    const others = new Set(claimed.filter((c) => c.user_id !== U).map((c) => c.anon_id));
    A = [...cand].filter((a) => !others.has(a)).sort();
  } else {
    A = [r.anon_id!];
  }
  const params: unknown[] = [];
  const anons = inList(params, A);
  const user = U ? `$${params.push(U)}` : null;
  const seed = `${user ? `user_id = ${user} OR ` : ''}(user_id IS NULL AND anon_id IN ${anons})`;
  const own = `${user ? `user_id = ${user} OR ` : ''}(user_id IS NULL AND (anon_id IS NULL OR anon_id IN ${anons}))`;
  const sessions = await duckQuery<{ session_id: string; own: boolean }>(
    `WITH e AS (SELECT user_id, anon_id, session_id FROM (${rawRelation('events', events)}) WHERE session_id IS NOT NULL)
     SELECT session_id, bool_and(coalesce(${own}, false)) AS own FROM e
     WHERE session_id IN (SELECT session_id FROM e WHERE coalesce(${seed}, false)) GROUP BY session_id ORDER BY session_id`,
    params,
  );
  r.anon_ids = A;
  r.session_ids = sessions.filter((s) => s.own).map((s) => s.session_id);
  r.shared_session_ids = sessions.filter((s) => !s.own).map((s) => s.session_id);
  r.secret ??= randomBytes(32).toString('hex');
  await save(job, {
    sql: ', anon_ids = $1::jsonb, session_ids = $2::jsonb, shared_session_ids = $3::jsonb, secret = $4, started_at = coalesce(started_at, now())',
    params: [JSON.stringify(r.anon_ids), JSON.stringify(r.session_ids), JSON.stringify(r.shared_session_ids), r.secret],
  });
}

/** Days with files, per table, listed once per run. */
async function daysOf(table: RawTable, pid: string, cache: Map<RawTable, Map<string, StoredFile[]>>): Promise<Map<string, StoredFile[]>> {
  let days = cache.get(table);
  if (!days) {
    days = new Map();
    for (const f of await location().list(projectPrefix(table, pid))) {
      const d = dayOfKey(f.key);
      if (d) days.set(d, [...(days.get(d) ?? []), f]);
    }
    cache.set(table, days);
  }
  return days;
}

/** Whether every pending file still exists (compaction between runs may have merged some away). */
async function pendingExists(pid: string, pending: Pending[]): Promise<boolean> {
  const prefixes = new Set(pending.map((x) => dayPrefix(x.table, pid, dayOfKey(x.key)!)));
  const present = new Set<string>();
  for (const prefix of prefixes) for (const f of await location().list(prefix)) present.add(f.key);
  return pending.every((x) => present.has(x.key));
}

/**
 * Rewrite the pending files one at a time, saving after each. 'blocked': only files that failed this run are left
 * (the request makes way for the next one); 'deadline': out of time.
 */
async function rewritePending(job: Job, deadline: number, failed: Set<string>): Promise<'done' | 'blocked' | 'deadline'> {
  const { r, p } = job;
  for (;;) {
    const next = p.pending!.find((x) => !failed.has(x.key));
    if (!next) return p.pending!.length === 0 ? 'done' : 'blocked';
    if (Date.now() > deadline) return 'deadline';
    try {
      const res = await rewriteFiles(next.table, r.project_id, dayOfKey(next.key)!, [{ key: next.key, size: 0 }], transformSql(next.table, r));
      if (res.key) p.written.push(res.key);
      job.counts[COUNT_OF[next.table]] = (job.counts[COUNT_OF[next.table]] ?? 0) + next.n; // llmCalls: absent in jobs filed before it
      job.counts.files++;
      p.pending = p.pending!.filter((x) => x.key !== next.key);
      await save(job);
    } catch (err) {
      if (err instanceof Changed) throw err;
      failed.add(next.key);
      job.lastError = `rewriting ${next.key}: ${String((err as Error)?.message ?? err).slice(0, 300)}`;
      console.error(JSON.stringify({ msg: 'erasure file failed', request: r.id, project: r.project_id, key: next.key, error: job.lastError }));
    }
  }
}

/** Delete rows matched by `where` (over `cols`), BATCH at a time (DSQL caps the rows one transaction changes). */
async function deleteBatched(table: string, key: string, where: string, params: unknown[]): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await execute(
      `DELETE FROM ${table} WHERE project_id = $1 AND (${key}) IN (SELECT ${key} FROM ${table} WHERE project_id = $1 AND (${where}) LIMIT ${BATCH})`,
      params,
    );
    total += n;
    if (n < BATCH) return total;
  }
}

/** Recordings, survey responses and identity pairs (idempotent, so a resumed run simply does it again). */
async function databaseRows(job: Job): Promise<void> {
  const { r } = job;
  const pid = r.project_id;
  const s = idSets(r);
  job.counts.recordings += await deleteBatched('recordings', 'session_id', 'session_id = ANY($2::text[]) OR anon_id = ANY($3::text[])',
    [pid, s.allSessions, r.anon_ids ?? []]);
  job.counts.surveyResponses += await deleteBatched('survey_responses', 'survey_id, id',
    'user_id = ANY($2::text[]) OR (user_id IS NULL AND (anon_id = ANY($3::text[]) OR session_id = ANY($4::text[])))',
    [pid, s.users, s.anons, s.sessions]);
  if (r.mode === 'delete') {
    job.counts.identities += await deleteBatched('identities', 'anon_id', 'user_id = ANY($2::text[]) OR anon_id = ANY($3::text[])', [pid, s.users, s.anons]);
  } else {
    // keep who the person's browsers were, under pseudonyms: their anonymous events still resolve to one person
    const pairs = await query<{ anon_id: string; user_id: string }>(
      'SELECT anon_id, user_id FROM identities WHERE project_id = $1 AND (user_id = ANY($2::text[]) OR anon_id = ANY($3::text[]))', [pid, s.users, s.anons]);
    const mine = pairs.filter((x) => x.user_id === r.user_id);
    await insertRows('identities', ['project_id', 'anon_id', 'user_id'], mine.map((x) => [pid, pseudonym(r.secret!, x.anon_id), pseudonym(r.secret!, x.user_id)]));
    job.counts.identities += await deleteBatched('identities', 'anon_id', 'anon_id = ANY($2::text[])', [pid, pairs.map((x) => x.anon_id)]);
  }
}

type Outcome = 'done' | 'failed' | 'stopped' | 'skipped';

async function runOne(r: Row, deadline: number): Promise<Outcome> {
  const job: Job = {
    r,
    p: r.progress ?? { phase: 'files', table: FILE_TABLES[0], day: null, scanning: null, pending: null, written: [] },
    counts: { ...NO_COUNTS, ...r.counts },
    progressed: false,
    lastError: null,
  };
  const { p } = job;
  const failed = new Set<string>();
  const lists = new Map<RawTable, Map<string, StoredFile[]>>();
  let checked = false;
  try {
    if (!r.anon_ids || !r.secret) await resolve(job);

    while (p.phase === 'files') {
      if (Date.now() > deadline) return 'stopped';
      if (p.pending && !checked && !(await pendingExists(r.project_id, p.pending))) p.pending = null;
      checked = true;
      if (!p.pending) {
        const days = await daysOf(p.table, r.project_id, lists);
        const next = [...days.keys()].sort().find((d) => p.day === null || d > p.day);
        if (!next) {
          const i = FILE_TABLES.indexOf(p.table);
          if (i < FILE_TABLES.length - 1) Object.assign(p, { table: FILE_TABLES[i + 1], day: null, scanning: null });
          else Object.assign(p, { phase: 'late', day: null, scanning: null });
          await save(job);
          continue;
        }
        p.scanning = next;
        p.pending = await matchingFiles(p.table, days.get(next)!, r);
        await save(job);
      }
      const files = await rewritePending(job, deadline, failed);
      if (files !== 'done') return finishRun(job, files === 'deadline' ? 'stopped' : 'skipped');
      Object.assign(p, { day: p.scanning, scanning: null, pending: null });
      await save(job);
    }

    // files written since the request was filed: late batches, other days, compaction of files not yet handled
    while (p.phase === 'late') {
      if (Date.now() > deadline) return 'stopped';
      if (p.pending && !checked && !(await pendingExists(r.project_id, p.pending))) p.pending = null;
      checked = true;
      if (!p.pending) {
        const written = new Set(p.written);
        const since = r.created_at.getTime();
        p.pending = [];
        for (const table of FILE_TABLES) {
          const files = (await location().list(projectPrefix(table, r.project_id))).filter((f) => !written.has(f.key) && (writtenAt(f.key) ?? 0) >= since);
          p.pending.push(...(await matchingFiles(table, files, r)));
        }
        await save(job);
      }
      const files = await rewritePending(job, deadline, failed);
      if (files !== 'done') return finishRun(job, files === 'deadline' ? 'stopped' : 'skipped');
      Object.assign(p, { phase: 'db', pending: null });
      await save(job);
    }

    if (Date.now() > deadline) return 'stopped';
    await databaseRows(job);
    const n = await execute(
      `UPDATE erasure_requests SET status = 'done', completed_at = now(), counts = $4::jsonb, error = NULL, stalled_runs = 0,
         user_id = NULL, anon_id = NULL, secret = NULL, anon_ids = NULL, session_ids = NULL, shared_session_ids = NULL, progress = NULL
       WHERE project_id = $1 AND id = $2 AND mode = $3 AND status = 'pending'`,
      [r.project_id, r.id, r.mode, JSON.stringify(job.counts)],
    );
    if (!n) return 'skipped';
    console.log(JSON.stringify({ msg: 'erasure done', request: r.id, project: r.project_id, mode: r.mode, counts: job.counts }));
    return 'done';
  } catch (err) {
    if (err instanceof Changed) return 'skipped';
    job.lastError = String((err as Error)?.message ?? err).slice(0, 500);
    console.error(JSON.stringify({ msg: 'erasure failed', request: r.id, project: r.project_id, error: job.lastError }));
    return finishRun(job, 'skipped');
  }
}

/**
 * End this run of a request. A run that saved nothing because of errors counts as stalled; STALL_LIMIT of those in a
 * row fail the request (re-filing it resumes where it stopped). Stalled requests make way for the next one.
 */
async function finishRun(job: Job, outcome: Outcome): Promise<Outcome> {
  if (job.progressed || !job.lastError) return outcome;
  const stalled = job.r.stalled_runs + 1;
  const fail = stalled >= STALL_LIMIT;
  await execute(
    `UPDATE erasure_requests SET stalled_runs = $3, status = CASE WHEN $4 THEN 'failed' ELSE status END, error = CASE WHEN $4 THEN $5 ELSE error END
     WHERE project_id = $1 AND id = $2 AND status = 'pending'`,
    [job.r.project_id, job.r.id, stalled, fail, job.lastError],
  );
  return fail ? 'failed' : 'skipped';
}

/** Carry out pending requests, oldest first, until the deadline. */
export async function runErasures(deadline: number): Promise<{ done: boolean; completed: number; failed: number }> {
  const pending = await query<Row>(`SELECT * FROM erasure_requests WHERE status = 'pending' ORDER BY created_at LIMIT 50`);
  let completed = 0, failed = 0;
  for (const r of pending) {
    if (Date.now() > deadline) return { done: false, completed, failed };
    const outcome = await runOne(r, deadline);
    if (outcome === 'done') completed++;
    if (outcome === 'failed') failed++;
    if (outcome === 'stopped') return { done: false, completed, failed };
  }
  return { done: true, completed, failed };
}
