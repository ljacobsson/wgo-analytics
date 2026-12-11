import type { AiProviderId } from '../../contract';
import { execute, query } from '../db';
import { costUsd, tokensOf } from './cost';
import { modelOf, monthOf, type ProviderRow } from './install';
import type { SearchUsage } from './providers';

/**
 * The provider budgets and project caps while questions are asked (the plan, 4.4). Before each call its reservation is
 * added to the provider's ledger (month_used, in the budget's unit) and to the project's (month_spent_usd), each only
 * when it fits; after the call the reservation is settled to what the call actually used. Statements aren't in one
 * transaction (DSQL retries a conflicting statement in lib/db.ts): when the project cap refuses, the provider's
 * reservation is taken back. A crash between the two leaves a reservation counted, never one missing.
 */

/** A call's charge: in the provider budget's unit, and in dollars (null when the model has no price). */
export interface Charge { units: number; usd: number | null }

export const monthStart = (now: number) => new Date(`${monthOf(now)}-01T00:00:00Z`);

/** What `usage` of `model` costs against the provider's budget, or null when a dollar budget can't price it. */
export function chargeOf(r: ProviderRow, model: string, usage: SearchUsage): Charge | null {
  const listed = r.models.find((m) => m.id === model);
  const prices = modelOf(r.provider as AiProviderId, listed ?? { id: model, prices: null }).prices;
  const usd = prices ? costUsd(prices, usage) : null;
  if (r.budget_unit === 'usd') return usd == null ? null : { units: usd, usd };
  return { units: tokensOf(usage), usd };
}

export type Refusal = 'budget' | 'cap' | 'provider_off' | 'project_off';

/** Hold `c` of the provider's budget only (reserve() adds the project cap). */
export async function reserveProvider(provider: string, c: Charge, now: number): Promise<'budget' | 'provider_off' | null> {
  const month = monthOf(now), start = monthStart(now);
  const held = await execute(
    `UPDATE ai_search_providers
        SET month = $2,
            month_used = (CASE WHEN month = $2 THEN month_used ELSE 0 END) + $3,
            alerts_sent = CASE WHEN month = $2 THEN alerts_sent ELSE '[]'::jsonb END,
            suspended_at = NULL, suspended_reason = NULL
      WHERE provider = $1 AND enabled
        AND (suspended_at IS NULL OR (suspended_reason = 'budget' AND suspended_at < $4))
        AND (CASE WHEN month = $2 THEN month_used ELSE 0 END) + $3 <= budget_limit`,
    [provider, month, c.units, start],
  );
  if (!held) {
    const [r] = await query<Pick<ProviderRow, 'enabled' | 'suspended_at' | 'suspended_reason'>>(
      'SELECT enabled, suspended_at, suspended_reason FROM ai_search_providers WHERE provider = $1', [provider]);
    if (!r || !r.enabled || (r.suspended_at && r.suspended_reason !== 'budget')) return 'provider_off';
    await suspendProvider(provider, 'budget');
    return 'budget';
  }
  return null;
}

/**
 * Hold `c` of the provider budget and the project cap for one call. Lifts a budget or cap suspension left from an
 * earlier month. Refused: `budget` (the provider budget can't fit it: the provider is suspended for every project),
 * `cap` (the project's cap: the project is suspended), or the provider or project was turned off meanwhile.
 */
export async function reserve(pid: string, provider: string, c: Charge, now: number): Promise<Refusal | null> {
  const month = monthOf(now), start = monthStart(now);
  const refused = await reserveProvider(provider, c, now);
  if (refused) return refused;
  const capped = await execute(
    `UPDATE ai_search_settings
        SET month = $2,
            month_spent_usd = (CASE WHEN month = $2 THEN month_spent_usd ELSE 0 END) + $3,
            suspended_at = NULL, suspended_reason = NULL
      WHERE project_id = $1 AND enabled
        AND (suspended_at IS NULL OR (suspended_reason = 'cap' AND suspended_at < $4))
        AND (project_cap_usd IS NULL OR (CASE WHEN month = $2 THEN month_spent_usd ELSE 0 END) + $3 <= project_cap_usd)`,
    [pid, month, c.usd ?? 0, start],
  );
  if (capped) return null;
  await settleProvider(provider, month, -c.units);
  const [s] = await query<{ enabled: boolean }>('SELECT enabled FROM ai_search_settings WHERE project_id = $1', [pid]);
  if (!s?.enabled) return 'project_off';
  const n = await execute(
    `UPDATE ai_search_settings SET suspended_at = now(), suspended_reason = 'cap' WHERE project_id = $1 AND suspended_at IS NULL`, [pid]);
  if (n) notify({ event: 'project_cap', project: pid, month });
  return 'cap';
}

/**
 * Hold `usd` of the project's cap for work that isn't asking a provider (suggested questions): only the cap applies,
 * and monitoring needn't be on. False when it would go over the cap (the project isn't suspended for it).
 */
export async function reserveProjectUsd(pid: string, usd: number, now: number): Promise<boolean> {
  const month = monthOf(now);
  return (await execute(
    `UPDATE ai_search_settings
        SET month = $2, month_spent_usd = (CASE WHEN month = $2 THEN month_spent_usd ELSE 0 END) + $3
      WHERE project_id = $1
        AND (project_cap_usd IS NULL OR (CASE WHEN month = $2 THEN month_spent_usd ELSE 0 END) + $3 <= project_cap_usd)`,
    [pid, month, usd],
  )) > 0;
}

/** Add `delta` (negative to release) to the provider's ledger of `month`; a ledger already in a later month is left alone. */
export async function settleProvider(provider: string, month: string, delta: number): Promise<void> {
  if (!delta) return;
  await execute('UPDATE ai_search_providers SET month_used = GREATEST(0, month_used + $3) WHERE provider = $1 AND month = $2', [provider, month, delta]);
}

export async function settleProject(pid: string, month: string, delta: number | null): Promise<void> {
  if (!delta) return;
  await execute('UPDATE ai_search_settings SET month_spent_usd = GREATEST(0, month_spent_usd + $3) WHERE project_id = $1 AND month = $2', [pid, month, delta]);
}

/** Stop asking a provider for every project: 'budget' until next month or a higher limit, 'key_rejected' until a new key, 'quota' until it's saved again. */
export async function suspendProvider(provider: string, reason: 'budget' | 'key_rejected' | 'quota'): Promise<void> {
  const n = await execute(
    `UPDATE ai_search_providers SET suspended_at = now(), suspended_reason = $2
      WHERE provider = $1 AND (suspended_at IS NULL OR suspended_reason = 'budget')`, [provider, reason]);
  if (n) notify({ event: 'provider_suspended', provider, reason });
}

/**
 * Record the alert thresholds this month's usage has passed, each once a month. Two settlements at once can't both
 * record the same threshold: the update only applies to the list it read.
 */
export async function checkAlerts(provider: string, now: number): Promise<number[]> {
  const month = monthOf(now);
  const [r] = await query<Pick<ProviderRow, 'month' | 'month_used' | 'budget_limit' | 'budget_unit' | 'alert_at' | 'alerts_sent'>>(
    'SELECT month, month_used, budget_limit, budget_unit, alert_at, alerts_sent FROM ai_search_providers WHERE provider = $1', [provider]);
  if (!r || r.month !== month || !(Number(r.budget_limit) > 0)) return [];
  const share = Number(r.month_used) / Number(r.budget_limit);
  const sent = r.alerts_sent ?? [];
  const passed = (r.alert_at ?? []).filter((a) => share >= a && !sent.includes(a));
  if (!passed.length) return [];
  const next = [...sent, ...passed].sort((a, b) => a - b);
  const n = await execute(
    `UPDATE ai_search_providers SET alerts_sent = $3::jsonb
      WHERE provider = $1 AND month = $2 AND COALESCE(alerts_sent, '[]'::jsonb) = $4::jsonb`,
    [provider, month, JSON.stringify(next), JSON.stringify(sent)],
  );
  if (!n) return [];
  for (const a of passed) notify({ event: 'budget_alert', provider, month, percent: Math.round(a * 100), used: Number(r.month_used), limit: Number(r.budget_limit), unit: r.budget_unit });
  return passed;
}

/**
 * Budget events are shown in WGO (the Setup tab) and logged, like a cost budget without a destination. Nothing here
 * contains a key: providers are named by id.
 */
function notify(e: Record<string, unknown>): void {
  console.log(JSON.stringify({ msg: 'ai search budget', ...e }));
}
