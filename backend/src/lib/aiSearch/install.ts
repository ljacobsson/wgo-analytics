import type { AiBudgetUnit, AiModelPrices, AiProviderConfig, AiProviderId, AiProviderInput, AiProviderModel, AiProviderTest, AiSearchInstall } from '../../contract';
import { AI_PROVIDERS } from '../../contract';
import { requireAdmin } from '../admins';
import { query } from '../db';
import { apiKey as githubAgentKey, apiKeyHint as githubAgentKeyHint } from '../fixConfig';
import { HttpError } from '../http';
import { aiSearchOn, getSecret, putSecret, setSetting } from '../installSettings';
import { builtinPrices, isProviderId, providerInfo, providerModule, ProviderError } from './providers';
import { redactSecrets } from './redact';

/**
 * AI search for the whole install (admins): the switch, and per provider the API key (Secrets Manager, never returned:
 * only its last 4 characters), the models projects may use with their prices, and the required monthly budget.
 */

export const DEFAULT_ALERT_AT = [0.5, 0.8, 1];
const MAX_MODELS = 10;
const MAX_USD = 1_000_000;
const MAX_TOKENS = 1e12;

export const secretName = (p: AiProviderId) => `ai-search/${p}`;
/** The calendar month (UTC) budgets count in, YYYY-MM. */
export const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);

export interface ProviderRow {
  provider: string;
  enabled: boolean;
  models: Array<{ id: string; prices: AiModelPrices | null }>;
  budget_unit: AiBudgetUnit;
  budget_limit: number;
  month: string | null;
  month_used: number;
  alert_at: number[] | null;
  alerts_sent: number[] | null;
  suspended_at: Date | null;
  suspended_reason: string | null;
  key_hint: string | null;
  key_set_by: string | null;
  key_set_at: Date | null;
  updated_by: string | null;
  updated_at: Date | null;
}

export async function providerRows(): Promise<ProviderRow[]> {
  return query<ProviderRow>('SELECT * FROM ai_search_providers ORDER BY provider');
}

/** A model with the price WGO uses for it: the admin's, else WGO's list. */
export function modelOf(p: AiProviderId, m: { id: string; prices: AiModelPrices | null }): AiProviderModel {
  if (m.prices) return { id: m.id, prices: m.prices, priceSource: 'admin' };
  const b = builtinPrices(p, m.id);
  return { id: m.id, prices: b, priceSource: b ? 'builtin' : null };
}

/** This month's usage: the ledger only counts for the month it was written in. */
export const usedThisMonth = (r: Pick<ProviderRow, 'month' | 'month_used'>, now: number) => (r.month === monthOf(now) ? Number(r.month_used) : 0);

/** A suspension that still holds: a budget suspension ends with its month. */
function suspension(r: ProviderRow, now: number): AiProviderConfig['suspended'] {
  if (!r.suspended_at) return null;
  if (r.suspended_reason === 'budget' && monthOf(r.suspended_at.getTime()) !== monthOf(now)) return null;
  const reason = r.suspended_reason === 'budget' || r.suspended_reason === 'quota' ? r.suspended_reason : 'key_rejected';
  return { at: r.suspended_at.toISOString(), reason };
}

function toConfig(p: AiProviderId, r: ProviderRow | undefined, now: number, reserved = 0): AiProviderConfig {
  const label = providerInfo(p).label;
  const mod = providerModule(p);
  const listPrices = { checkedOn: mod.pricesCheckedOn, models: mod.prices };
  if (!r) {
    return { provider: p, label, configured: false, enabled: false, key: null, models: [], listPrices, budget: null, alertAt: DEFAULT_ALERT_AT, usage: { month: monthOf(now), used: 0, reserved: 0, alerted: [] }, suspended: null, updatedBy: null, updatedAt: null };
  }
  return {
    provider: p, label, configured: true, enabled: r.enabled,
    key: r.key_hint && r.key_set_by && r.key_set_at ? { hint: r.key_hint, setBy: r.key_set_by, setAt: r.key_set_at.toISOString() } : null,
    models: (r.models ?? []).map((m) => modelOf(p, m)),
    listPrices,
    budget: { unit: r.budget_unit, limit: Number(r.budget_limit) },
    alertAt: r.alert_at ?? DEFAULT_ALERT_AT,
    usage: {
      month: monthOf(now), used: usedThisMonth(r, now), reserved: r.month === monthOf(now) ? reserved : 0,
      alerted: r.month === monthOf(now) ? r.alerts_sent ?? [] : [],
    },
    suspended: suspension(r, now),
    updatedBy: r.updated_by, updatedAt: r.updated_at?.toISOString() ?? null,
  };
}

/** Whether a provider can be asked now: configured, on, not suspended. */
export const providerUsable = (r: ProviderRow, now = Date.now()) => r.enabled && !suspension(r, now);

export async function getInstall(email: string, now = Date.now()): Promise<AiSearchInstall> {
  await requireAdmin(email);
  const [enabled, rows, reserved, agentHint] = await Promise.all([aiSearchOn(), providerRows(), reservedNow(), githubAgentKeyHint()]);
  const by = new Map(rows.map((r) => [r.provider, r]));
  return {
    enabled, providers: AI_PROVIDERS.map((p) => toConfig(p.id, by.get(p.id), now, reserved.get(p.id) ?? 0)),
    githubAgentKey: agentHint ? { hint: agentHint } : null,
  };
}

/** What calls in flight hold of each provider's budget: the reservations of active runs' executions. */
async function reservedNow(): Promise<Map<string, number>> {
  const rows = await query<{ provider: string; reserved: number }>(
    `SELECT e.provider, SUM(e.reserved) AS reserved
       FROM ai_search_runs r JOIN ai_search_executions e ON e.project_id = r.project_id AND e.run_id = r.id
      WHERE r.status IN ('queued', 'running') AND e.reserved IS NOT NULL
      GROUP BY e.provider`);
  return new Map(rows.map((r) => [r.provider, Number(r.reserved)]));
}

/** PATCH /api/install/ai-search {enabled} */
export async function setEnabled(email: string, enabled: unknown): Promise<AiSearchInstall> {
  await requireAdmin(email);
  if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false');
  await setSetting('ai_search', { enabled }, email);
  return getInstall(email);
}

function providerOf(p: string): AiProviderId {
  if (!isProviderId(p)) throw new HttpError(404, `WGO doesn’t support ${p.slice(0, 40)} yet`);
  return p;
}

const num = (v: unknown, what: string, max: number): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > max) throw new HttpError(400, `${what} must be a number from 0 to ${max}`);
  return v;
};

function validPrices(v: unknown, model: string): AiModelPrices | null {
  if (v == null) return null;
  if (typeof v !== 'object') throw new HttpError(400, `Prices of ${model} must be an object`);
  const o = v as Record<string, unknown>;
  return {
    inputPerMTok: num(o.inputPerMTok, `${model}: input price per million tokens`, 10_000),
    outputPerMTok: num(o.outputPerMTok, `${model}: output price per million tokens`, 10_000),
    perSearch: o.perSearch === undefined ? 0 : num(o.perSearch, `${model}: price per web search`, 100),
  };
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;

function validModels(v: unknown): Array<{ id: string; prices: AiModelPrices | null }> {
  if (!Array.isArray(v) || !v.length || v.length > MAX_MODELS) throw new HttpError(400, `models must list 1 to ${MAX_MODELS} models`);
  const seen = new Set<string>();
  return v.map((m) => {
    const id = typeof (m as { id?: unknown })?.id === 'string' ? (m as { id: string }).id.trim() : '';
    if (!MODEL_ID.test(id)) throw new HttpError(400, `"${String(id).slice(0, 40)}" isn’t a model id`);
    if (seen.has(id)) throw new HttpError(400, `${id} is listed twice`);
    seen.add(id);
    return { id, prices: validPrices((m as { prices?: unknown }).prices, id) };
  });
}

function validBudget(v: unknown): { unit: AiBudgetUnit; limit: number } {
  const b = (v ?? {}) as { unit?: unknown; limit?: unknown };
  if (typeof v !== 'object' || !v) throw new HttpError(400, 'A monthly budget is required');
  if (b.unit !== 'usd' && b.unit !== 'tokens') throw new HttpError(400, 'budget.unit must be usd or tokens');
  const max = b.unit === 'usd' ? MAX_USD : MAX_TOKENS;
  if (typeof b.limit !== 'number' || !Number.isFinite(b.limit) || b.limit <= 0 || b.limit > max) {
    throw new HttpError(400, `The monthly budget must be more than 0 and at most ${max.toLocaleString('en-US')} ${b.unit === 'usd' ? 'dollars' : 'tokens'}`);
  }
  return { unit: b.unit, limit: b.unit === 'tokens' ? Math.round(b.limit) : Math.round(b.limit * 100) / 100 };
}

function validAlertAt(v: unknown): number[] {
  if (!Array.isArray(v) || v.length > 5 || v.some((x) => typeof x !== 'number' || !Number.isFinite(x) || x <= 0 || x > 1)) {
    throw new HttpError(400, 'alertAt must list up to 5 shares of the budget, each more than 0 and at most 1');
  }
  return [...new Set(v.map((x: number) => Math.round(x * 100) / 100))].sort((a, b) => a - b);
}

function validKey(p: AiProviderId, v: unknown): string {
  const key = typeof v === 'string' ? v.trim() : '';
  if (!providerModule(p).keyPattern.test(key)) throw new HttpError(400, `That doesn’t look like a valid ${providerInfo(p).label} API key (${providerInfo(p).keyPlaceholder})`);
  return key;
}

/** useGithubAgentKey: the GitHub Agent's saved Claude API key, for Anthropic. */
async function sharedKey(p: AiProviderId, body: { apiKey?: unknown; useGithubAgentKey?: unknown }): Promise<string> {
  if (p !== 'anthropic') throw new HttpError(400, 'Only Anthropic can use the GitHub Agent’s key');
  if (body.apiKey !== undefined && body.apiKey !== null && body.apiKey !== '') throw new HttpError(400, 'Send either apiKey or useGithubAgentKey, not both');
  const key = await githubAgentKey(true);
  if (!key) throw new HttpError(400, 'The GitHub Agent has no Claude API key saved');
  return validKey(p, key);
}

/** Ask the provider whether the key works (a free call); the model ids it can use. */
async function checkKey(p: AiProviderId, key: string): Promise<string[]> {
  try {
    return await providerModule(p).listModels(key);
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [key]);
    if (err instanceof ProviderError && err.kind === 'auth') throw new HttpError(400, msg);
    throw new HttpError(502, `${msg}. Try again`);
  }
}

/** PUT /api/install/ai-search/providers/{provider} */
export async function saveProvider(email: string, provider: string, body: Partial<AiProviderInput>, now = Date.now()): Promise<AiSearchInstall> {
  await requireAdmin(email);
  const p = providerOf(provider);
  const [cur] = await query<ProviderRow>('SELECT * FROM ai_search_providers WHERE provider = $1', [p]);

  if (body.useGithubAgentKey !== undefined && typeof body.useGithubAgentKey !== 'boolean') throw new HttpError(400, 'useGithubAgentKey must be true or false');
  const key = body.useGithubAgentKey ? await sharedKey(p, body) : body.apiKey !== undefined ? validKey(p, body.apiKey) : null;
  if (!cur && !key) throw new HttpError(400, `${providerInfo(p).label} needs an API key`);
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false');
  const models = validModels(body.models);
  const budget = validBudget(body.budget);
  const alertAt = body.alertAt !== undefined ? validAlertAt(body.alertAt) : cur?.alert_at ?? DEFAULT_ALERT_AT;
  if (budget.unit === 'usd') {
    const unpriced = models.filter((m) => !modelOf(p, m).prices).map((m) => m.id);
    if (unpriced.length) throw new HttpError(400, `WGO has no price for ${unpriced.join(', ')}. Enter its prices, or count the budget in tokens`);
  }
  if (key) await checkKey(p, key);

  // the ledger counts in the budget's unit: a new unit starts this month's count again
  const month = monthOf(now);
  const unitChanged = !!cur && cur.budget_unit !== budget.unit;
  const used = cur && !unitChanged ? usedThisMonth(cur, now) : 0;
  // a budget suspension lifts when the limit leaves room; a rejected key's with a new key; an account out of credit's
  // when the admin saves (after topping it up)
  let suspendedAt = cur?.suspended_at ?? null, reason = cur?.suspended_reason ?? null;
  if (reason === 'budget' && (budget.limit > used || unitChanged)) suspendedAt = reason = null;
  if (reason === 'key_rejected' && key) suspendedAt = reason = null;
  if (reason === 'quota') suspendedAt = reason = null;

  if (key) await putSecret(secretName(p), key, email, `WGO AI search: ${providerInfo(p).label} API key`);
  await query(
    `INSERT INTO ai_search_providers (provider, enabled, models, budget_unit, budget_limit, month, month_used, alert_at, alerts_sent,
       suspended_at, suspended_reason, key_hint, key_set_by, key_set_at, updated_by, updated_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14, $15, now())
     ON CONFLICT (provider) DO UPDATE SET enabled = EXCLUDED.enabled, models = EXCLUDED.models, budget_unit = EXCLUDED.budget_unit,
       budget_limit = EXCLUDED.budget_limit, alert_at = EXCLUDED.alert_at,
       -- the ledger belongs to the execution pipeline (concurrent reservations); only a new unit starts it again
       month = CASE WHEN $16 THEN EXCLUDED.month ELSE ai_search_providers.month END,
       month_used = CASE WHEN $16 THEN 0 ELSE ai_search_providers.month_used END,
       alerts_sent = CASE WHEN $16 THEN '[]'::jsonb ELSE ai_search_providers.alerts_sent END,
       suspended_at = EXCLUDED.suspended_at, suspended_reason = EXCLUDED.suspended_reason, key_hint = EXCLUDED.key_hint,
       key_set_by = EXCLUDED.key_set_by, key_set_at = EXCLUDED.key_set_at, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
    [
      p, body.enabled ?? cur?.enabled ?? true, JSON.stringify(models), budget.unit, budget.limit, month, 0, JSON.stringify(alertAt),
      '[]', suspendedAt, reason,
      key ? key.slice(-4) : cur!.key_hint, key ? email : cur!.key_set_by, key ? new Date(now) : cur!.key_set_at, email, unitChanged,
    ],
  );
  return getInstall(email, now);
}

/** DELETE /api/install/ai-search/providers/{provider}: the key and settings go; recorded answers stay. */
export async function deleteProvider(email: string, provider: string): Promise<AiSearchInstall> {
  await requireAdmin(email);
  const p = providerOf(provider);
  await putSecret(secretName(p), null, email);
  await query('DELETE FROM ai_search_providers WHERE provider = $1', [p]);
  return getInstall(email);
}

/** POST /api/install/ai-search/providers/{provider}/test {apiKey?, useGithubAgentKey?}: the given key, else the GitHub Agent's, else the saved one. Never throws for a bad key. */
export async function testProvider(email: string, provider: string, body: { apiKey?: unknown; useGithubAgentKey?: unknown }): Promise<AiProviderTest> {
  await requireAdmin(email);
  const p = providerOf(provider);
  const key = body.useGithubAgentKey === true ? await sharedKey(p, body) : body.apiKey !== undefined && body.apiKey !== null && body.apiKey !== '' ? validKey(p, body.apiKey) : await getSecret(secretName(p));
  if (!key) throw new HttpError(400, `No ${providerInfo(p).label} API key is saved`);
  try {
    return { ok: true, models: await providerModule(p).listModels(key) };
  } catch (err) {
    return { ok: false, error: redactSecrets(err instanceof Error ? err.message : String(err), [key]) };
  }
}
