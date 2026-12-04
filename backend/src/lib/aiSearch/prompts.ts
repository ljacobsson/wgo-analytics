import { randomUUID } from 'node:crypto';
import type { AiPrompt, AiPromptInput } from '../../contract';
import { query } from '../db';
import { HttpError } from '../http';
import { isUuid } from '../projects';
import { country, language } from './settings';

/**
 * The questions a project asks the providers (ai_search_prompts). Owners write them; they're sent to the providers as
 * they are, so the dashboard asks for no personal data in them. Deleting one only marks it, so its answers keep their
 * question.
 */

export const MAX_PROMPTS = 50;
const MAX_TEXT = 500, MAX_TOPIC = 80;

export interface PromptRow {
  project_id: string; id: string; text: string; topic: string | null; language: string | null; market: string | null;
  enabled: boolean; source: 'manual' | 'suggested'; rationale: string | null; deleted_at: Date | null;
  created_by: string | null; created_at: Date; updated_at: Date;
}

const toPrompt = (r: PromptRow): AiPrompt => ({
  id: r.id, text: r.text, topic: r.topic, language: r.language, market: r.market, enabled: r.enabled, source: r.source, rationale: r.rationale,
  createdBy: r.created_by, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});

/** The project's prompts that aren't deleted, oldest first. */
export async function promptRows(pid: string): Promise<PromptRow[]> {
  return query<PromptRow>('SELECT * FROM ai_search_prompts WHERE project_id = $1 AND deleted_at IS NULL ORDER BY created_at, id', [pid]);
}

async function promptRow(pid: string, id: string): Promise<PromptRow> {
  const [r] = isUuid(id) ? await query<PromptRow>('SELECT * FROM ai_search_prompts WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL', [pid, id]) : [];
  if (!r) throw new HttpError(404, 'Question not found');
  return r;
}

export const listPrompts = async (pid: string): Promise<AiPrompt[]> => (await promptRows(pid)).map(toPrompt);

function optional<T>(v: unknown, parse: (x: unknown) => T): T | null {
  return v === null || v === undefined || v === '' ? null : parse(v);
}

function textOf(v: unknown): string {
  if (typeof v !== 'string') throw new HttpError(400, 'text must be the question, as text');
  const t = v.trim().replace(/\s+/g, ' ');
  if (!t) throw new HttpError(400, 'Write the question');
  if (t.length > MAX_TEXT) throw new HttpError(400, `A question can be at most ${MAX_TEXT} characters`);
  return t;
}

function topicOf(v: unknown): string {
  if (typeof v !== 'string') throw new HttpError(400, 'topic must be text');
  const t = v.trim();
  if (t.length > MAX_TOPIC) throw new HttpError(400, `A topic can be at most ${MAX_TOPIC} characters`);
  return t;
}

/** POST …/ai-search/prompts (owners); a suggested question (suggest.ts) keeps why it was suggested. */
export async function createPrompt(pid: string, email: string, body: Partial<AiPromptInput>, suggested: { rationale: string } | null = null): Promise<AiPrompt> {
  if (typeof body !== 'object' || !body) throw new HttpError(400, 'Send the question as JSON: {text, topic?, language?, market?}');
  const text = textOf(body.text);
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false');
  const rows = await promptRows(pid);
  if (rows.length >= MAX_PROMPTS) throw new HttpError(409, `A project can ask at most ${MAX_PROMPTS} questions; delete one first`);
  if (rows.some((r) => r.text.toLowerCase() === text.toLowerCase())) throw new HttpError(409, 'The project already asks that question');
  const [r] = await query<PromptRow>(
    `INSERT INTO ai_search_prompts (project_id, id, text, topic, language, market, enabled, source, rationale, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [pid, randomUUID(), text, optional(body.topic, topicOf) || null, optional(body.language, language), optional(body.market, country), body.enabled ?? true,
      suggested ? 'suggested' : 'manual', suggested?.rationale.slice(0, 1000) ?? null, email],
  );
  return toPrompt(r);
}

/** PATCH …/ai-search/prompts/{id} (owners) */
export async function updatePrompt(pid: string, id: string, body: Partial<AiPromptInput>): Promise<AiPrompt> {
  if (typeof body !== 'object' || !body) throw new HttpError(400, 'Send the changes as JSON');
  const cur = await promptRow(pid, id);
  const text = body.text !== undefined ? textOf(body.text) : cur.text;
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false');
  if (text.toLowerCase() !== cur.text.toLowerCase() && (await promptRows(pid)).some((r) => r.id !== id && r.text.toLowerCase() === text.toLowerCase())) {
    throw new HttpError(409, 'The project already asks that question');
  }
  const [r] = await query<PromptRow>(
    `UPDATE ai_search_prompts SET text = $3, topic = $4, language = $5, market = $6, enabled = $7, updated_at = now()
      WHERE project_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING *`,
    [pid, id, text,
      body.topic !== undefined ? optional(body.topic, topicOf) || null : cur.topic,
      body.language !== undefined ? optional(body.language, language) : cur.language,
      body.market !== undefined ? optional(body.market, country) : cur.market,
      body.enabled ?? cur.enabled],
  );
  if (!r) throw new HttpError(404, 'Question not found');
  return toPrompt(r);
}

/** DELETE …/ai-search/prompts/{id} (owners): it isn't asked again; its answers stay. */
export async function deletePrompt(pid: string, id: string): Promise<void> {
  await promptRow(pid, id);
  await query('UPDATE ai_search_prompts SET deleted_at = now(), enabled = false, updated_at = now() WHERE project_id = $1 AND id = $2', [pid, id]);
}
