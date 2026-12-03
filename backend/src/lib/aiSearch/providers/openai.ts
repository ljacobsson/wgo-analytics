import type { AiModelPrices } from '../../../contract';
import { redactSecrets } from '../redact';
import { ProviderError } from './types';

/** OpenAI: keys are checked by listing models (free). Asking questions (Responses API with web search) comes later. */

const API = 'https://api.openai.com/v1';
const TIMEOUT_MS = 10_000;

/** User, project and service account keys: sk-…, sk-proj-…, sk-svcacct-… */
export const keyPattern = /^sk-[A-Za-z0-9_-]{16,400}$/;

/**
 * WGO's prices for OpenAI models (US dollars). Empty until they are checked against OpenAI's published prices: until
 * then a dollar budget needs the admin to enter a model's prices, or the budget counts tokens.
 */
export const prices: Record<string, AiModelPrices> = {};

export async function listModels(key: string): Promise<string[]> {
  let res: Response;
  try {
    res = await fetch(`${API}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new ProviderError('unavailable', 'OpenAI didn’t answer');
  }
  if (res.status === 401 || res.status === 403) {
    const detail = await errorText(res, key);
    throw new ProviderError('auth', `OpenAI rejected the key${detail ? `: ${detail}` : ''}`, res.status);
  }
  if (!res.ok) throw new ProviderError(res.status === 429 || res.status >= 500 ? 'unavailable' : 'bad_request', `OpenAI answered ${res.status}: ${await errorText(res, key)}`, res.status);
  const body = (await res.json().catch(() => null)) as { data?: Array<{ id?: unknown }> } | null;
  return (body?.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string').sort();
}

/** The error message of an OpenAI error body, without the key it may quote. */
async function errorText(res: Response, key: string): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: { message?: unknown } } | null;
  const msg = typeof body?.error?.message === 'string' ? body.error.message : '';
  return redactSecrets(msg, [key]);
}
