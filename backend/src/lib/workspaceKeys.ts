import type { AiKeyInfo, AiProviderId } from '../contract';
import { getSecret, putSecret } from './installSettings';

/**
 * A workspace's own AI provider keys (Workspaces mode): one Secrets Manager secret per workspace, ws/<id>, holding
 * {anthropic, openai, gemini} with who saved each and when. Its Claude key runs the GitHub Agent, Site reviews and every
 * other AI feature, and asks Claude for AI search; the others are AI search providers only. The API writes it and reads
 * it for the last 4 characters; the AI features' functions read it. Keys are never returned.
 */

interface Stored { key: string; setBy: string; setAt: string }
type Keys = Partial<Record<AiProviderId, Stored>>;

const secretOf = (wid: string) => `ws/${wid}`;

async function read(wid: string): Promise<Keys> {
  const raw = await getSecret(secretOf(wid));
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Keys;
  } catch {
    return {};
  }
}

export async function workspaceKey(wid: string, provider: AiProviderId): Promise<string | null> {
  return (await read(wid))[provider]?.key ?? null;
}

/** What's saved, without the keys: their last 4 characters. */
export async function workspaceKeyInfo(wid: string): Promise<Partial<Record<AiProviderId, AiKeyInfo>>> {
  const keys = await read(wid);
  const out: Partial<Record<AiProviderId, AiKeyInfo>> = {};
  for (const [p, k] of Object.entries(keys) as Array<[AiProviderId, Stored]>) out[p] = { hint: k.key.slice(-4), setBy: k.setBy, setAt: k.setAt };
  return out;
}

/** Saves (or with null removes) one key; the secret goes when the last key does. */
export async function setWorkspaceKey(wid: string, provider: AiProviderId, key: string | null, by: string): Promise<void> {
  const keys = await read(wid);
  if (key === null) delete keys[provider];
  else keys[provider] = { key, setBy: by, setAt: new Date().toISOString() };
  await putSecret(secretOf(wid), Object.keys(keys).length ? JSON.stringify(keys) : null, by, 'WGO workspace AI keys');
}
