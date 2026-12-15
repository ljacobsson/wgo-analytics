import type { AiProviderId, FixEffort, WorkspaceAi } from '../contract';
import { FIX_EFFORTS } from '../contract';
import { checkKey as checkProviderKey, validKey } from './aiSearch/install';
import { isProviderId } from './aiSearch/providers';
import { apiKey, checkKey as checkClaudeKey, saveWorkspaceModel, WORKSPACE_MODELS, workspaceModelRow } from './fixConfig';
import { HttpError } from './http';
import { workspacesOn } from './tenancy';
import { requireWorkspace } from './workspaceAccess';
import { setWorkspaceKey, workspaceKeyInfo } from './workspaceKeys';

/**
 * A workspace's own AI (Workspaces mode): its provider keys and the Claude model its AI features use. Members see
 * what's set; owners and admins change it. Every AI feature of its projects runs on these keys only.
 */

function requireOn(): void {
  if (!workspacesOn()) throw new HttpError(404, 'Not found');
}

const providerOf = (p: string): AiProviderId => {
  if (!isProviderId(p)) throw new HttpError(404, `WGO doesn’t support ${p.slice(0, 40)} yet`);
  return p;
};

export async function getWorkspaceAi(email: string, wid: string): Promise<WorkspaceAi> {
  requireOn();
  await requireWorkspace(email, wid);
  const [keys, r] = await Promise.all([workspaceKeyInfo(wid), workspaceModelRow(wid)]);
  return {
    keys,
    model: {
      modelId: r?.provider === 'anthropic' ? r.model_id : WORKSPACE_MODELS[0].modelId,
      effort: r?.effort ?? 'high',
      updatedBy: r?.updated_by ?? null,
      updatedAt: r?.updated_at.toISOString() ?? null,
    },
    models: WORKSPACE_MODELS,
  };
}

/** PUT …/ai/keys/{provider} {apiKey}: checked with the provider before it's saved. */
export async function saveWorkspaceKey(email: string, wid: string, provider: string, body: { apiKey?: unknown }): Promise<WorkspaceAi> {
  requireOn();
  await requireWorkspace(email, wid, 'admin');
  const p = providerOf(provider);
  const key = validKey(p, body.apiKey);
  if (p === 'anthropic') await checkClaudeKey(key, (await getWorkspaceAi(email, wid)).model.modelId);
  else await checkProviderKey(p, key);
  await setWorkspaceKey(wid, p, key, email);
  return getWorkspaceAi(email, wid);
}

export async function deleteWorkspaceKey(email: string, wid: string, provider: string): Promise<WorkspaceAi> {
  requireOn();
  await requireWorkspace(email, wid, 'admin');
  await setWorkspaceKey(wid, providerOf(provider), null, email);
  return getWorkspaceAi(email, wid);
}

/** PATCH …/ai/model {modelId?, effort?}: a Claude API model (checked with the saved key, when there is one). */
export async function saveModel(email: string, wid: string, body: { modelId?: unknown; effort?: unknown }): Promise<WorkspaceAi> {
  requireOn();
  await requireWorkspace(email, wid, 'admin');
  const cur = (await getWorkspaceAi(email, wid)).model;
  const modelId = body.modelId === undefined ? cur.modelId : typeof body.modelId === 'string' ? body.modelId.trim() : '';
  if (!/^claude-[a-z0-9.-]{3,80}$/.test(modelId)) throw new HttpError(400, 'Use a Claude API model id, e.g. claude-opus-5-5');
  const effort = (body.effort === undefined ? cur.effort : body.effort) as FixEffort;
  if (!FIX_EFFORTS.includes(effort)) throw new HttpError(400, `effort must be one of ${FIX_EFFORTS.join(', ')}`);
  if (modelId !== cur.modelId) {
    const key = await apiKey(true, `ws:${wid}`);
    if (key) await checkClaudeKey(key, modelId);
  }
  await saveWorkspaceModel(wid, modelId, effort, email);
  return getWorkspaceAi(email, wid);
}
