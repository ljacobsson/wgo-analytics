import type { DevContribution, DevItemInput, DevItemState, DevItemType, DevReference, DevReferenceInput, DevSessionStatus } from '../../contract';
import { DEV_ITEM_STATES, DEV_REFERENCE_KINDS, DEV_SESSION_STATUSES } from '../../contract';
import { REPO_RE } from '../github';
import { HttpError } from '../http';

/** Checks what people and assistants send to development sessions (REST and MCP), and gives it one shape. */

export const LIMITS = { title: 200, idea: 20_000, summary: 20_000, message: 20_000, item: 4_000, detail: 8_000, perCall: 100, items: 500, events: 5_000, instructions: 8_000 };

const bad = (m: string) => new HttpError(400, m);

/** Trimmed text of 1 to `max` characters. PostgreSQL can't store NUL characters, so they go. */
export function text(v: unknown, max: number, name: string): string {
  const s = typeof v === 'string' ? v.replace(/\0/g, '').trim() : '';
  if (!s) throw bad(`${name} is required`);
  if (s.length > max) throw bad(`${name} is ${s.length} characters; the most is ${max}. Shorten it, or split it over several messages`);
  return s;
}
const optional = (v: unknown, max: number, name: string) => (v === undefined || v === null || (typeof v === 'string' && !v.trim()) ? null : text(v, max, name));

export function statusOf(v: unknown): DevSessionStatus {
  if (!DEV_SESSION_STATUSES.includes(v as DevSessionStatus)) throw bad(`status must be one of ${DEV_SESSION_STATUSES.join(', ')}`);
  return v as DevSessionStatus;
}

export function stateOf(type: DevItemType, v: unknown): DevItemState {
  const states: readonly string[] = DEV_ITEM_STATES[type];
  if (!states.includes(v as string)) throw bad(`A ${type}'s state must be one of ${states.join(', ')}`);
  return v as DevItemState;
}

const httpUrl = (v: string): URL | null => {
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u : null;
  } catch { return null; }
};

/** owner/name and number of a github.com pull request URL. */
export function pullRequestOf(url: string): { repo: string; number: number; url: string } | null {
  const m = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d{1,9})(?:[/?#].*)?$/.exec(url);
  return m && REPO_RE.test(m[1]) ? { repo: m[1], number: Number(m[2]), url: `https://github.com/${m[1]}/pull/${m[2]}` } : null;
}

export function reference(v: DevReferenceInput): { text: string; detail: string | null; reference: DevReference } {
  if (!v || typeof v !== 'object' || !DEV_REFERENCE_KINDS.includes(v.kind)) throw bad(`A reference's kind must be one of ${DEV_REFERENCE_KINDS.join(', ')}`);
  let ref = text(v.ref, 1000, 'A reference’s ref');
  const repo = optional(v.repo, 140, 'repo');
  if (repo && !REPO_RE.test(repo)) throw bad('repo must be owner/name');
  let title = optional(v.title, LIMITS.item, 'A reference’s title');
  if (v.kind === 'repository' && !REPO_RE.test(ref)) throw bad('A repository reference is owner/name');
  if ((v.kind === 'url' || v.kind === 'issue') && !httpUrl(ref)) throw bad(`A ${v.kind} reference needs an http(s) URL`);
  if (v.kind === 'pull_request') {
    const pr = pullRequestOf(ref);
    if (!pr) throw bad('A pull_request reference needs its URL, https://github.com/owner/name/pull/123');
    ref = pr.url;
    title ??= `Pull request #${pr.number} in ${pr.repo}`;
    return { text: title, detail: optional(v.note, LIMITS.detail, 'note'), reference: { kind: v.kind, ref, repo: pr.repo } };
  }
  return { text: title ?? ref, detail: optional(v.note, LIMITS.detail, 'note'), reference: { kind: v.kind, ref, ...(repo ? { repo } : {}) } };
}

export interface NewEntry {
  kind: DevItemType | 'message' | 'progress';
  text: string;
  detail: string | null;
  state?: DevItemState; // items only
  forAgent?: boolean;
  reference?: DevReference;
  speaker?: 'user' | 'assistant';
}

const list = <T>(v: T[] | undefined, name: string): T[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw bad(`${name} must be a list`);
  return v;
};

/** A contribution as the entries it adds, in timeline order. `human`: from the dashboard, where the person is speaking. */
export function entries(c: DevContribution, human: boolean): NewEntry[] {
  const items = (type: DevItemType, v: DevItemInput[] | undefined, name: string): NewEntry[] => list(v, name).map((i) => ({
    kind: type, text: text(i?.text, LIMITS.item, `The text of a ${type}`), detail: optional(i.detail, LIMITS.detail, 'detail'),
    state: i.state === undefined ? DEV_ITEM_STATES[type][0] : stateOf(type, i.state), forAgent: type === 'question' && i.forAgent === true,
  }));
  const out: NewEntry[] = [
    ...list(c.messages, 'messages').map((m): NewEntry => {
      if (m?.speaker !== undefined && m.speaker !== 'user' && m.speaker !== 'assistant') throw bad('speaker must be user or assistant');
      return { kind: 'message', text: text(m?.text, LIMITS.message, 'A message’s text'), detail: null, speaker: human ? 'user' : m.speaker ?? 'assistant' };
    }),
    ...items('requirement', c.requirements, 'requirements'),
    ...items('option', c.options, 'options'),
    ...items('decision', c.decisions, 'decisions'),
    ...items('question', c.questions, 'questions'),
    ...list(c.references, 'references').map((r): NewEntry => ({ kind: 'reference', state: 'active', ...reference(r) })),
    ...list(c.progress, 'progress').map((p): NewEntry => ({ kind: 'progress', text: text(p, LIMITS.message, 'A progress note'), detail: null })),
  ];
  if (out.length > LIMITS.perCall) throw bad(`At most ${LIMITS.perCall} entries at a time`);
  return out;
}
