import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { FLAG_FIELD_PREFIXES, FLAG_FIELDS } from '../contract';
import type {
  Flag, FlagAttribute, FlagChange, FlagChangeType, FlagCondition, FlagEditorLink, FlagGoals, FlagInput, FlagKind, FlagOp,
  FlagRule, FlagStatus, FlagVariant,
} from '../contract';
import { query } from './db';
import { HttpError } from './http';
import { getSecret, putSecret } from './installSettings';
import { getProject, isUuid, projectIdForWriteKey } from './projects';

/**
 * Feature flags and experiments (A/B tests): built in the dashboard, applied by the browser SDK (sdk/src/flags) to
 * the project's site with no code. A flag or experiment is a set of variants, each a list of page changes (hide an
 * element, change its text...), and rules on the visitor (URL, device, JWT claims, request headers...) that decide
 * which variant a visitor gets. The SDK learns that a project has some from GET /replay/config (`ff`), loads
 * wgo-flags.js, which fetches them from GET /flags/config, and sends `feature_flag` / `experiment_exposure` custom
 * events when a visitor was exposed: lib/flagStats.ts computes usage and results from those.
 *
 * The visual editor (sdk/src/editor, wgo-editor.js) runs on the site itself: the dashboard mints a token for one
 * flag (editorLink), the site opens with it in the URL's hash, and the editor reads and saves the flag's changes
 * through /editor/* with that token.
 */

export const MAX_FLAGS = 200;
export const MAX_VARIANTS = 5;
export const MAX_CHANGES = 50;
export const MAX_RULES = 20;
export const MAX_CONDITIONS = 20;
export const MAX_VALUES = 1000;
const EDITOR_TTL_MS = 60 * 60_000;
const EDITOR_SECRET = 'flag-editor-key';

const KINDS: FlagKind[] = ['flag', 'experiment'];
const STATUSES: FlagStatus[] = ['draft', 'active', 'paused', 'completed'];
export const FLAG_OPS: FlagOp[] = [
  'eq', 'neq', 'contains', 'not_contains', 'starts_with', 'ends_with', 'gt', 'gte', 'lt', 'lte', 'set', 'not_set',
  'in', 'not_in', 'regex', 'semver_gt', 'semver_gte', 'semver_lt', 'semver_lte',
];
export const CHANGE_TYPES: FlagChangeType[] = ['hide', 'show', 'text', 'html', 'attr', 'style', 'class', 'css', 'redirect'];
const FIELDS = new Set<string>(FLAG_FIELDS);
/** fields whose exact-match values are hashed in the public config */
const PRIVATE_PREFIXES = ['jwt.', 'header.', 'cookie.', 'storage.'];
const HASHED_OPS = new Set<FlagOp>(['eq', 'neq', 'in', 'not_in']);

// ---------------------------------------------------------------- validation

const bad = (msg: string): never => { throw new HttpError(400, msg); };
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const list = (v: unknown, what: string): unknown[] => (v == null ? [] : Array.isArray(v) ? v : bad(`${what} must be a list`));

function optStr(v: unknown, max: number, what: string): string | undefined {
  if (v == null) return undefined;
  if (typeof v !== 'string' && typeof v !== 'number') return bad(`${what} must be text`);
  const s = String(v).trim();
  if (s.length > max) bad(`${what} can be at most ${max} characters`);
  return s || undefined;
}
const reqStr = (v: unknown, max: number, what: string): string => optStr(v, max, what) ?? bad(`${what} is required`);

export const isPrivateField = (field: string) => PRIVATE_PREFIXES.some((p) => field.startsWith(p));

/** A targeting field: one of FLAG_FIELDS, or <prefix><name> (jwt.email, header.x-tenant, query.ref). */
export function validField(field: string): boolean {
  if (FIELDS.has(field)) return true;
  const p = FLAG_FIELD_PREFIXES.find((x) => field.startsWith(x));
  return !!p && field.length > p.length && field.length <= 200 && !/\s/.test(field);
}

export function parseConditions(v: unknown, what = 'Conditions'): FlagCondition[] {
  const raw = list(v, what);
  if (raw.length > MAX_CONDITIONS) bad(`${what} can have at most ${MAX_CONDITIONS} conditions`);
  return raw.map((x, i) => {
    const c = obj(x);
    const n = `${what}, condition ${i + 1}`;
    const field = reqStr(c.field, 200, `${n}'s field`);
    if (!validField(field)) bad(`${n}: unknown field ${field}. Use one of ${FLAG_FIELDS.join(', ')}, or ${FLAG_FIELD_PREFIXES.map((p) => p + '<name>').join(', ')}`);
    const op = c.op as FlagOp;
    if (!FLAG_OPS.includes(op)) bad(`${n}: unknown op ${String(c.op)}`);
    const out: FlagCondition = { field, op };
    if (op === 'in' || op === 'not_in') {
      const values = [...new Set(list(c.values, `${n}'s values`).map((s, j) => reqStr(s, 500, `${n}, value ${j + 1}`)))];
      if (!values.length) bad(`${n} needs at least one value`);
      if (values.length > MAX_VALUES) bad(`${n} can have at most ${MAX_VALUES} values`);
      out.values = values;
    } else if (op !== 'set' && op !== 'not_set') {
      const value = optStr(c.value, 500, `${n}'s value`) ?? bad(`${n} needs a value`);
      if (op === 'regex') {
        try { new RegExp(value, 'i'); } catch { bad(`${n}: invalid regular expression`); }
      }
      out.value = value;
    }
    return out;
  });
}

const percent = (v: unknown, what: string, dflt: number): number => {
  if (v == null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) bad(`${what} must be between 0 and 100`);
  return Math.round(n * 100) / 100;
};

export function parsePages(v: unknown, what = 'Pages'): string[] {
  const raw = list(v, what);
  if (raw.length > 20) bad(`${what} can have at most 20 paths`);
  return [...new Set(raw.map((p, i) => {
    const s = reqStr(p, 200, `${what}, path ${i + 1}`);
    return s.startsWith('/') || s.startsWith('*') ? s : bad(`${what}, path ${i + 1} must start with / (e.g. /pricing or /docs/*)`);
  }))];
}

const UNSAFE_URL = /^\s*(javascript|vbscript|data):/i;

export function parseChange(v: unknown, i: number, ids: Set<string>): FlagChange {
  const c = obj(v);
  const n = `Change ${i + 1}`;
  const type = c.type as FlagChangeType;
  if (!CHANGE_TYPES.includes(type)) bad(`${n} has an unknown type: ${String(c.type)}`);
  let id = typeof c.id === 'string' ? c.id.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || ids.has(id)) id = randomUUID().slice(0, 8);
  ids.add(id);
  const out: FlagChange = { id, type };
  if (type !== 'css' && type !== 'redirect') out.selector = reqStr(c.selector, 1000, `${n}'s CSS selector`);
  const value = optStr(c.value, type === 'html' || type === 'css' ? 20_000 : 2000, `${n}'s value`);
  switch (type) {
    case 'text': out.value = value ?? ''; break;
    case 'html':
      out.value = value ?? '';
      if (c.position === 'before' || c.position === 'after' || c.position === 'prepend' || c.position === 'append') out.position = c.position;
      break;
    case 'attr': {
      const name = reqStr(c.name, 60, `${n}'s attribute`).toLowerCase();
      if (!/^[a-z_:][a-z0-9_:.-]*$/.test(name)) bad(`${n}: invalid attribute name`);
      if (name.startsWith('on') || name === 'srcdoc') bad(`${n}: event handler attributes can't be set`);
      if (value && UNSAFE_URL.test(value)) bad(`${n}: javascript: and data: URLs aren't allowed`);
      out.name = name;
      out.value = value ?? '';
      break;
    }
    case 'style': out.value = value ?? bad(`${n} needs CSS declarations, e.g. color: red`); break;
    case 'class':
      out.value = value ?? bad(`${n} needs class names`);
      if (c.remove === true) out.remove = true;
      break;
    case 'css': out.value = value ?? bad(`${n} needs a style sheet`); break;
    case 'redirect': {
      const url = value ?? bad(`${n} needs the URL to redirect to`);
      if (UNSAFE_URL.test(url)) bad(`${n}: javascript: and data: URLs aren't allowed`);
      if (!/^(https?:\/\/|\/)/i.test(url)) bad(`${n}: the URL must start with / or https://`);
      out.value = url;
      break;
    }
  }
  const pages = parsePages(c.pages, `${n}'s pages`);
  if (pages.length) out.pages = pages;
  return out;
}

export function parseChanges(v: unknown): FlagChange[] {
  const raw = list(v, 'changes');
  if (raw.length > MAX_CHANGES) bad(`A variant can have at most ${MAX_CHANGES} changes`);
  const ids = new Set<string>();
  return raw.map((c, i) => parseChange(c, i, ids));
}

export function parseVariants(kind: FlagKind, v: unknown): FlagVariant[] {
  const raw = list(v, 'variants').map(obj);
  if (kind === 'flag') {
    // always off, then on; missing ones are empty
    const of = (k: string) => raw.find((x) => x.key === k);
    return (['off', 'on'] as const).map((key) => ({ key, weight: 0, changes: parseChanges(of(key)?.changes) }));
  }
  if (raw.length < 2) bad('An experiment needs at least 2 variants');
  if (raw.length > MAX_VARIANTS) bad(`An experiment can have at most ${MAX_VARIANTS} variants`);
  const keys = new Set<string>();
  const out = raw.map((x, i) => {
    const key = reqStr(x.key, 40, `Variant ${i + 1}'s key`).toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(key)) bad(`Variant ${i + 1}'s key may only use a-z, 0-9, _ and -`);
    if (keys.has(key)) bad(`Two variants have the key ${key}`);
    keys.add(key);
    const variant: FlagVariant = { key, weight: percent(x.weight, `Variant ${key}'s weight`, 0), changes: parseChanges(x.changes) };
    const name = optStr(x.name, 80, `Variant ${key}'s name`);
    if (name) variant.name = name;
    return variant;
  });
  const sum = out.reduce((a, b) => a + b.weight, 0);
  if (Math.abs(sum - 100) > 0.01) bad(`The variants' weights must add up to 100 (they add up to ${Math.round(sum * 100) / 100})`);
  return out;
}

export function parseRules(kind: FlagKind, v: unknown, variants: FlagVariant[]): FlagRule[] {
  const raw = list(v, 'rules');
  if (raw.length > MAX_RULES) bad(`At most ${MAX_RULES} rules`);
  return raw.map((x, i) => {
    const r = obj(x);
    const rule: FlagRule = { conditions: parseConditions(r.conditions, `Rule ${i + 1}`), rollout: percent(r.rollout, `Rule ${i + 1}'s rollout`, 100) };
    if (kind === 'experiment') {
      const variant = reqStr(r.variant, 40, `Rule ${i + 1}'s variant`).toLowerCase();
      if (!variants.some((x) => x.key === variant)) bad(`Rule ${i + 1} pins an unknown variant: ${variant}`);
      rule.variant = variant;
    }
    return rule;
  });
}

function parseGoals(v: unknown): FlagGoals {
  const g = obj(v);
  const id = (x: unknown, what: string) => {
    const s = optStr(x, 64, what);
    return s && !isUuid(s) ? bad(`${what} must be a goal id`) : s ?? null;
  };
  const secondary = [...new Set(list(g.secondary, 'Secondary goals').map((x, i) => id(x, `Secondary goal ${i + 1}`)!).filter(Boolean))];
  if (secondary.length > 5) bad('At most 5 secondary goals');
  const out: FlagGoals = { primary: id(g.primary, 'The primary goal'), secondary };
  const val = obj(g.value);
  if (val.goal) {
    const field = reqStr(val.field, 120, 'The value field');
    if (!/^props\.[^.\s]/.test(field)) bad('The value field must look like props.<path>, e.g. props.total');
    out.value = { goal: id(val.goal, 'The value goal')!, field };
  }
  return out;
}

const flagKey = (v: unknown) => {
  const k = reqStr(v, 60, 'The key').toLowerCase();
  return /^[a-z0-9_-]+$/.test(k) ? k : bad('The key may only use a-z, 0-9, _ and -');
};
const kindOf = (v: unknown): FlagKind => (KINDS.includes(v as FlagKind) ? v as FlagKind : bad("kind must be 'flag' or 'experiment'"));
function statusOf(kind: FlagKind, v: unknown): FlagStatus {
  const s = STATUSES.includes(v as FlagStatus) ? v as FlagStatus : bad(`Unknown status: ${String(v)}`);
  if (kind === 'flag' && s === 'completed') bad("A flag can't be completed: pause it or delete it");
  return s;
}

/** A whole, valid FlagInput from a create body, or from the stored flag with an update's fields over it. */
export function parseInput(b: Record<string, unknown>, cur?: FlagInput): FlagInput {
  const kind = cur?.kind ?? kindOf(b.kind ?? 'flag');
  const has = (k: string) => b[k] !== undefined;
  const variants = has('variants') ? parseVariants(kind, b.variants) : cur?.variants ?? parseVariants(kind, kind === 'flag' ? [] : [{ key: 'control', weight: 50 }, { key: 'b', weight: 50 }]);
  const input: FlagInput = {
    kind,
    key: has('key') || !cur ? flagKey(b.key) : cur.key,
    name: has('name') || !cur ? reqStr(b.name, 120, 'The name') : cur.name,
    status: has('status') ? statusOf(kind, b.status) : cur?.status ?? 'draft',
    pages: has('pages') ? parsePages(b.pages) : cur?.pages ?? [],
    variants,
    rules: has('rules') || has('variants') ? parseRules(kind, has('rules') ? b.rules : cur?.rules, variants) : cur?.rules ?? [],
    audience: has('audience')
      ? { conditions: parseConditions(obj(b.audience).conditions, 'Audience'), traffic: percent(obj(b.audience).traffic, 'Traffic', 100) }
      : cur?.audience ?? { conditions: [], traffic: 100 },
    unit: has('unit') ? (b.unit === 'user' ? 'user' : b.unit === 'visitor' ? 'visitor' : bad("unit must be 'visitor' or 'user'")) : cur?.unit ?? 'visitor',
    goals: has('goals') ? parseGoals(b.goals) : cur?.goals ?? { primary: null, secondary: [] },
  };
  const description = has('description') ? optStr(b.description, 1000, 'The description') : cur?.description;
  if (description) input.description = description;
  const winner = has('winner') ? optStr(b.winner, 40, 'The winner') ?? null : cur?.winner ?? null;
  if (winner && !variants.some((v) => v.key === winner)) bad(`Unknown winner variant: ${winner}`);
  if (kind === 'experiment') input.winner = winner;
  return input;
}

// ---------------------------------------------------------------- storage

interface FlagRow {
  project_id: string; id: string; key: string; kind: FlagKind; name: string; description: string | null; status: FlagStatus;
  pages: unknown; variants: unknown; rules: unknown; audience: unknown; unit: 'visitor' | 'user'; goals: unknown; winner: string | null;
  salt: string; started_at: Date | null; ended_at: Date | null; created_by: string; updated_by: string; created_at: Date; updated_at: Date;
}
/** jsonb comes back parsed from PostgreSQL, but as text from some drivers / DSQL paths */
const j = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;
const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export function toFlag(r: FlagRow): Flag {
  const f: Flag = {
    id: r.id, key: r.key, kind: r.kind, name: r.name, status: r.status, pages: j(r.pages), variants: j(r.variants), rules: j(r.rules),
    audience: j(r.audience), unit: r.unit, goals: j(r.goals),
    createdBy: r.created_by, updatedBy: r.updated_by, createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!,
    startedAt: iso(r.started_at), endedAt: iso(r.ended_at),
  };
  if (r.description) f.description = r.description;
  if (r.kind === 'experiment') f.winner = r.winner;
  return f;
}

export async function listFlags(pid: string, kind?: string): Promise<Flag[]> {
  const k = kind === 'flag' || kind === 'experiment' ? kind : undefined;
  const rows = await query<FlagRow>(
    `SELECT * FROM flags WHERE project_id = $1${k ? ' AND kind = $3' : ''} ORDER BY created_at DESC, id LIMIT $2`,
    k ? [pid, MAX_FLAGS, k] : [pid, MAX_FLAGS],
  );
  return rows.map(toFlag);
}

async function row(pid: string, id: string): Promise<FlagRow> {
  if (!isUuid(id)) throw new HttpError(404, 'Flag not found');
  const [r] = await query<FlagRow>('SELECT * FROM flags WHERE project_id = $1 AND id = $2', [pid, id]);
  if (!r) throw new HttpError(404, 'Flag not found');
  return r;
}

export const getFlag = async (pid: string, id: string): Promise<Flag> => toFlag(await row(pid, id));

async function keyTaken(pid: string, key: string, except?: string): Promise<boolean> {
  const rows = await query<{ id: string }>('SELECT id FROM flags WHERE project_id = $1 AND key = $2', [pid, key]);
  return rows.some((r) => r.id !== except);
}

/** started_at is set the first time it goes active, ended_at when an experiment completes. */
function times(status: FlagStatus, cur: { started_at: Date | null; ended_at: Date | null } | undefined, now: Date) {
  return {
    started: cur?.started_at ?? (status === 'active' || status === 'completed' ? now : null),
    ended: status === 'completed' ? cur?.ended_at ?? now : null,
  };
}

export async function createFlag(pid: string, email: string, body: unknown): Promise<Flag> {
  const f = parseInput(obj(body));
  const [{ n }] = await query<{ n: number }>('SELECT count(*)::int AS n FROM flags WHERE project_id = $1', [pid]);
  if (n >= MAX_FLAGS) throw new HttpError(400, `A project can have at most ${MAX_FLAGS} flags and experiments`);
  if (await keyTaken(pid, f.key)) bad(`The key ${f.key} is already used in this project`);
  const id = randomUUID();
  const t = times(f.status, undefined, new Date());
  await query(
    `INSERT INTO flags (project_id, id, key, kind, name, description, status, pages, variants, rules, audience, unit, goals, winner,
                        salt, started_at, ended_at, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb, $12, $13::jsonb, $14, $15, $16, $17, $18, $18)`,
    [pid, id, f.key, f.kind, f.name, f.description ?? null, f.status, JSON.stringify(f.pages), JSON.stringify(f.variants),
      JSON.stringify(f.rules), JSON.stringify(f.audience), f.unit, JSON.stringify(f.goals), f.winner ?? null,
      randomBytes(12).toString('base64url'), t.started, t.ended, email],
  );
  forget(pid);
  return getFlag(pid, id);
}

async function save(pid: string, cur: FlagRow, f: FlagInput, email: string): Promise<Flag> {
  if (f.key !== cur.key && (await keyTaken(pid, f.key, cur.id))) bad(`The key ${f.key} is already used in this project`);
  const t = times(f.status, cur, new Date());
  await query(
    `UPDATE flags SET key = $3, name = $4, description = $5, status = $6, pages = $7::jsonb, variants = $8::jsonb, rules = $9::jsonb,
            audience = $10::jsonb, unit = $11, goals = $12::jsonb, winner = $13, started_at = $14, ended_at = $15, updated_by = $16,
            updated_at = now()
      WHERE project_id = $1 AND id = $2`,
    [pid, cur.id, f.key, f.name, f.description ?? null, f.status, JSON.stringify(f.pages), JSON.stringify(f.variants),
      JSON.stringify(f.rules), JSON.stringify(f.audience), f.unit, JSON.stringify(f.goals), f.winner ?? null, t.started, t.ended, email],
  );
  forget(pid);
  return getFlag(pid, cur.id);
}

export async function updateFlag(pid: string, id: string, email: string, body: unknown): Promise<Flag> {
  const cur = await row(pid, id);
  const b = obj(body);
  if (b.kind !== undefined && b.kind !== cur.kind) bad("A flag's kind can't change");
  return save(pid, cur, parseInput(b, toFlag(cur)), email);
}

export async function deleteFlag(pid: string, id: string): Promise<void> {
  await row(pid, id);
  await query('DELETE FROM flags WHERE project_id = $1 AND id = $2', [pid, id]);
  forget(pid);
}

/** POST /flags/{id}/ship {variant}: the experiment is completed and serves that variant to its whole audience. */
export async function shipExperiment(pid: string, id: string, email: string, body: unknown): Promise<Flag> {
  const cur = await row(pid, id);
  if (cur.kind !== 'experiment') bad('Only experiments have a winner to ship');
  const variant = reqStr(obj(body).variant, 40, 'The variant');
  return save(pid, cur, parseInput({ status: 'completed', winner: variant }, toFlag(cur)), email);
}

export async function listAttributes(pid: string): Promise<FlagAttribute[]> {
  const rows = await query<{ name: string; last_seen: Date }>(
    'SELECT name, last_seen FROM flag_attributes WHERE project_id = $1 ORDER BY name LIMIT 500', [pid],
  );
  return rows.map((r) => ({ name: r.name, lastSeen: iso(r.last_seen)! }));
}

// ---------------------------------------------------------------- the SDK's config

/** Wire shapes of GET /flags/config (sdk/src/types.ts PublicFlag): short keys, every page view loads them. */
export interface PublicCondition { f: string; o: FlagOp; v?: string; vs?: string[]; h?: 1 }
export interface PublicFlag {
  id: string;
  key: string;
  x?: 1; // an experiment
  s: string; // salt of hashed values
  pg: string[];
  u?: 'u'; // bucketed by user id
  v: Array<{ k: string; w: number; c: FlagChange[] }>;
  r: Array<{ c: PublicCondition[]; p: number; v?: string }>;
  a?: { c: PublicCondition[]; p: number };
  win?: string; // completed experiment: serve this variant, no exposures
}

/** sha256(salt \n lower(trim(value))), hex: the browser computes the same (sdk/src/flags/sha256.ts). */
export const hashValue = (salt: string, value: string) => createHash('sha256').update(`${salt}\n${value.trim().toLowerCase()}`).digest('hex');

export function publicCondition(c: FlagCondition, salt: string): PublicCondition {
  const out: PublicCondition = { f: c.field, o: c.op };
  const hashed = isPrivateField(c.field) && HASHED_OPS.has(c.op);
  if (hashed) out.h = 1;
  if (c.value !== undefined) out.v = hashed ? hashValue(salt, c.value) : c.value;
  if (c.values) out.vs = hashed ? c.values.map((v) => hashValue(salt, v)) : c.values;
  return out;
}

export function toPublic(f: Flag, salt: string): PublicFlag {
  const conds = (cs: FlagCondition[]) => cs.map((c) => publicCondition(c, salt));
  const out: PublicFlag = {
    id: f.id, key: f.key, s: salt, pg: f.pages,
    v: f.variants.map((v) => ({ k: v.key, w: v.weight, c: v.changes })),
    r: f.rules.map((r) => ({ c: conds(r.conditions), p: r.rollout, ...(r.variant ? { v: r.variant } : {}) })),
  };
  if (f.unit === 'user') out.u = 'u';
  if (f.kind === 'experiment') {
    out.x = 1;
    out.a = { c: conds(f.audience.conditions), p: f.audience.traffic };
    if (f.status === 'completed' && f.winner) out.win = f.winner;
  }
  return out;
}

const activeCache = new Map<string, { list: PublicFlag[]; exp: number }>();
const forget = (pid: string) => activeCache.delete(pid);

/** What the site applies: active flags and experiments, and completed experiments with a winner. Cached briefly per container. */
export async function activeFlags(pid: string): Promise<PublicFlag[]> {
  const hit = activeCache.get(pid);
  if (hit && hit.exp > Date.now()) return hit.list;
  const rows = await query<FlagRow>(
    `SELECT * FROM flags WHERE project_id = $1 AND (status = 'active' OR (status = 'completed' AND winner IS NOT NULL)) ORDER BY created_at, id`,
    [pid],
  );
  const out = rows.map((r) => toPublic(toFlag(r), r.salt));
  activeCache.set(pid, { list: out, exp: Date.now() + 30_000 });
  if (activeCache.size > 5000) activeCache.delete(activeCache.keys().next().value!);
  return out;
}

/** GET /flags/config?k=: the write key's project's flags (none while collection is paused), and the visitor's country. */
export async function publicFlags(writeKey: string | undefined, country: string | undefined): Promise<{ f: PublicFlag[]; c?: string }> {
  const c = country && /^[A-Z]{2}$/.test(country) ? { c: country } : {};
  const pid = await projectIdForWriteKey(writeKey);
  if (!pid) return { f: [], ...c };
  const { collectionPaused } = await import('./budgets');
  if (await collectionPaused(pid)) return { f: [], ...c };
  return { f: await activeFlags(pid), ...c };
}

// ---------------------------------------------------------------- the visual editor

let editorKey: Promise<string> | null = null;
function signingKey(): Promise<string> {
  if (process.env.FLAG_EDITOR_KEY) return Promise.resolve(process.env.FLAG_EDITOR_KEY);
  editorKey ??= (async () => {
    const v = await getSecret(EDITOR_SECRET);
    if (v) return v;
    // deployed: the stack creates it (template.yaml FlagEditorKeySecret); local development keeps one in the settings
    if (process.env.SECRET_PREFIX) throw new Error('secret flag-editor-key is missing');
    await putSecret(EDITOR_SECRET, randomBytes(32).toString('base64url'), 'wgo', 'WGO: signs the visual editor links of feature flags');
    return (await getSecret(EDITOR_SECRET))!;
  })().catch((err) => {
    editorKey = null;
    throw err;
  });
  return editorKey;
}
const mac = (key: string, data: string) => createHmac('sha256', key).update(data).digest('base64url');

interface EditorClaims { p: string; f: string; e: string; x: number }

export async function editorToken(pid: string, id: string, email: string, now = Date.now()): Promise<{ token: string; expiresAt: string }> {
  const x = now + EDITOR_TTL_MS;
  const data = Buffer.from(JSON.stringify({ p: pid, f: id, e: email, x } satisfies EditorClaims)).toString('base64url');
  return { token: `${data}.${mac(await signingKey(), data)}`, expiresAt: new Date(x).toISOString() };
}

export async function verifyEditorToken(token: unknown, now = Date.now()): Promise<EditorClaims> {
  const t = typeof token === 'string' ? token : '';
  const [data, sig] = t.split('.');
  const expired = () => new HttpError(401, 'This editor link has expired. Open the editor again from WGO');
  if (!data || !sig) throw expired();
  const want = Buffer.from(mac(await signingKey(), data));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw expired();
  let c: EditorClaims;
  try { c = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')); } catch { throw expired(); }
  if (!c || typeof c.x !== 'number' || c.x < now || !isUuid(c.p) || !isUuid(c.f) || typeof c.e !== 'string') throw expired();
  // the member may have left the project since (getProject also knows Workspaces mode's access)
  await getProject(c.e, c.p).catch(() => { throw new HttpError(403, 'You are no longer a member of this project'); });
  return c;
}

/** The page the editor opens on, with the token in the hash (never sent to servers), after any hash route there. */
export function editorUrl(base: string, token: string): string {
  const u = new URL(base);
  if (!/^https?:$/.test(u.protocol)) bad('The editor opens http(s) pages only');
  const h = u.hash.replace(/^#/, '');
  u.hash = h ? `${h}${h.includes('?') ? '&' : '?'}wgo-editor=${token}` : `wgo-editor=${token}`;
  return u.toString();
}

/** POST /flags/{id}/editor {url?}: a link that opens the visual editor on the site (the project's site by default). */
export async function editorLink(pid: string, id: string, email: string, body: unknown): Promise<FlagEditorLink> {
  await row(pid, id);
  let base = optStr(obj(body).url, 2000, 'The URL');
  if (!base) {
    const { getSite } = await import('./sites');
    base = (await getSite(pid)).origin ?? bad('WGO has not seen this project\'s site yet: enter the URL of a page on it');
  }
  if (!/^https?:\/\//i.test(base)) base = `https://${base}`;
  try { new URL(base); } catch { bad('Invalid URL'); }
  const t = await editorToken(pid, id, email);
  return { url: editorUrl(base, t.token), ...t };
}

/** GET /editor/flag?t=: the flag the token is for, whatever its status (the editor previews drafts). */
export async function editorGet(token: unknown): Promise<{ flag: Flag; salt: string; preview: PublicFlag }> {
  const c = await verifyEditorToken(token);
  const r = await row(c.p, c.f);
  const flag = toFlag(r);
  return { flag, salt: r.salt, preview: toPublic(flag, r.salt) };
}

/** PUT /editor/flag?t= {variants: [{key, changes}], pages?}: saves the changes made in the editor. */
export async function editorSave(token: unknown, body: unknown): Promise<{ flag: Flag; preview: PublicFlag }> {
  const c = await verifyEditorToken(token);
  const cur = await row(c.p, c.f);
  const b = obj(body);
  const flag = toFlag(cur);
  const given = list(b.variants, 'variants').map(obj);
  const variants = flag.variants.map((v) => {
    const g = given.find((x) => x.key === v.key);
    return g ? { ...v, changes: g.changes } : v;
  });
  const saved = await save(c.p, cur, parseInput({ variants, ...(b.pages !== undefined ? { pages: b.pages } : {}) }, flag), c.e);
  return { flag: saved, preview: toPublic(saved, cur.salt) };
}

/** POST /editor/attributes?t= {names}: attribute names the editor saw on the site (never values). */
export async function editorAttributes(token: unknown, body: unknown): Promise<{ ok: true }> {
  const c = await verifyEditorToken(token);
  const names = [...new Set(list(obj(body).names, 'names').filter((n): n is string => typeof n === 'string' && validField(n) && !FIELDS.has(n)))].slice(0, 200);
  const now = new Date();
  for (let i = 0; i < names.length; i += 50) {
    const part = names.slice(i, i + 50);
    const values = part.map((_, k) => `($1, $${k + 3}, $2)`).join(', ');
    await query(
      `INSERT INTO flag_attributes (project_id, name, last_seen) VALUES ${values}
       ON CONFLICT (project_id, name) DO UPDATE SET last_seen = excluded.last_seen`,
      [c.p, now, ...part],
    );
  }
  return { ok: true };
}
