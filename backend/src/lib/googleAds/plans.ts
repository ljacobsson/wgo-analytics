import { randomUUID } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { AdsChange, AdsChangeKind, AdsChangeStatus, AdsMonth, AdsPlan, AdsPlanStatus, FixStep } from '../../contract';
import { execute, query } from '../db';
import { effectiveConfig } from '../fixConfig';
import { HttpError } from '../http';
import { isUuid } from '../projects';
import { budgetMicros, gaqlDate, MICROS, num, toMoney } from './api';
import { forgetAds } from './cache';
import { connectedAccount, getSettings, withAds, type ConnRow } from './connection';
import { dailyTotal, dayIn, monthOf, round2, type Budgeted, type CampaignInfo } from './report';
import { requireFeature } from '../limits';

/**
 * Budget plans (one agent run each, lib/googleAds/run.ts) and their proposed changes, which project owners apply to
 * Google Ads, undo or dismiss. Every apply and undo reads the campaign from Google Ads first: a change made in Google
 * Ads since the plan isn't overwritten, and nothing that raises spend goes past the monthly budget.
 */

// ---------------------------------------------------------------- the budget guard

export interface ProposedChange { kind: AdsChangeKind; target: string; after: number | null }

/** The campaigns once `changes` are applied (budget: the budget's daily amount; pause / enable: the status). */
export function withChanges<T extends Budgeted & { id: string }>(campaigns: T[], changes: ProposedChange[]): T[] {
  return campaigns.map((c) => {
    let out = c;
    for (const ch of changes) {
      if (ch.kind === 'budget' && c.budget && c.budget.id === ch.target && ch.after != null) out = { ...out, budget: { ...c.budget, daily: ch.after } };
      if (ch.kind === 'pause' && c.id === ch.target) out = { ...out, status: 'PAUSED' };
      if (ch.kind === 'enable' && c.id === ch.target) out = { ...out, status: 'ENABLED' };
    }
    return out;
  });
}

export interface Room { monthlyBudget: number; spent: number; daysLeft: number }

/** What the monthly budget leaves per day for the rest of the month (today included). */
export const dailyRoom = (r: Room) => Math.max(0, (r.monthlyBudget - r.spent) / Math.max(1, r.daysLeft));

/**
 * Whether going from `before` to `after` (the enabled campaigns' daily budgets) is allowed: anything that lowers
 * spend is; a raise only while the total stays within the room the monthly budget leaves. Null: allowed; else why not.
 */
export function guard(before: number, after: number, r: Room, currency: string): string | null {
  if (after <= before + 0.005) return null;
  const room = dailyRoom(r);
  if (after <= room + 0.005) return null;
  const m = (n: number) => `${n.toFixed(2)} ${currency}`;
  return `That brings the enabled campaigns' daily budgets to ${m(after)}, but the monthly budget of ${m(r.monthlyBudget)} `
    + `(${m(r.spent)} spent, ${r.daysLeft} day${r.daysLeft === 1 ? '' : 's'} left) leaves ${m(room)} a day. Lower other budgets first, or raise this one less.`;
}

// ---------------------------------------------------------------- rows

interface PlanRow {
  project_id: string; id: string; status: AdsPlanStatus; trigger: 'manual' | 'mcp'; requested_by: string; customer_id: string | null;
  model_id: string; currency: string | null; monthly_budget_micros: string | null; month: AdsMonth | null;
  snapshot: { campaigns: CampaignInfo[] } | null; summary: string | null; error: string | null; steps: FixStep[];
  input_tokens: string; output_tokens: string; cost_usd: number | null; created_at: Date; started_at: Date | null; finished_at: Date | null;
}
export interface ChangeRow {
  project_id: string; id: string; plan_id: string; seq: number; kind: AdsChangeKind; target: string; campaigns: Array<{ id: string; name: string }>;
  before_micros: string | null; after_micros: string | null; reason: string; expected: string | null; status: AdsChangeStatus;
  error: string | null; applied_by: string | null; applied_at: Date | null; undone_at: Date | null;
}

const PLAN_COLS = `project_id, id, status, trigger, requested_by, customer_id, model_id, currency, monthly_budget_micros, month, snapshot, summary, error,
  steps, input_tokens, output_tokens, cost_usd, created_at, started_at, finished_at`;

export const toChange = (r: ChangeRow): AdsChange => ({
  id: r.id, planId: r.plan_id, kind: r.kind, budgetId: r.kind === 'budget' ? r.target : null, campaigns: r.campaigns,
  before: r.before_micros == null ? null : toMoney(r.before_micros), after: r.after_micros == null ? null : toMoney(r.after_micros),
  reason: r.reason, expected: r.expected, status: r.status, error: r.error, appliedBy: r.applied_by,
  appliedAt: r.applied_at?.toISOString() ?? null, undoneAt: r.undone_at?.toISOString() ?? null,
});

export const proposedOf = (r: ChangeRow): ProposedChange => ({ kind: r.kind, target: r.target, after: r.after_micros == null ? null : toMoney(r.after_micros) });

function toPlan(r: PlanRow, changes: ChangeRow[]): AdsPlan {
  const live = changes.filter((c) => c.status !== 'dismissed' && c.status !== 'undone');
  const campaigns = r.snapshot?.campaigns ?? null;
  return {
    id: r.id, status: r.status, trigger: r.trigger, requestedBy: r.requested_by, modelId: r.model_id, currency: r.currency,
    monthlyBudget: r.monthly_budget_micros == null ? null : toMoney(r.monthly_budget_micros), month: r.month,
    dailyAfter: campaigns ? round2(dailyTotal(withChanges(campaigns, live.map(proposedOf)))) : null,
    summary: r.summary, error: r.error, steps: r.steps ?? [], inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens),
    costUsd: r.cost_usd, createdAt: r.created_at.toISOString(), startedAt: r.started_at?.toISOString() ?? null,
    finishedAt: r.finished_at?.toISOString() ?? null, changes: changes.sort((a, b) => a.seq - b.seq).map(toChange),
  };
}

export async function planRow(pid: string, id: string): Promise<PlanRow> {
  if (!isUuid(id)) throw new HttpError(404, 'Plan not found');
  const [r] = await query<PlanRow>(`SELECT ${PLAN_COLS} FROM google_ads_plans WHERE project_id = $1 AND id = $2`, [pid, id]);
  if (!r) throw new HttpError(404, 'Plan not found');
  return r;
}

export const planChanges = (pid: string, planId: string) =>
  query<ChangeRow>('SELECT * FROM google_ads_changes WHERE project_id = $1 AND plan_id = $2', [pid, planId]);

const MAX_PLANS = 30;

/** GET /google-ads/plans */
export async function listPlans(pid: string): Promise<AdsPlan[]> {
  const rows = await query<PlanRow>(`SELECT ${PLAN_COLS} FROM google_ads_plans WHERE project_id = $1 ORDER BY created_at DESC LIMIT ${MAX_PLANS}`, [pid]);
  if (!rows.length) return [];
  const changes = await query<ChangeRow>('SELECT * FROM google_ads_changes WHERE project_id = $1 AND plan_id = ANY($2::uuid[])', [pid, rows.map((r) => r.id)]);
  return rows.map((r) => toPlan(r, changes.filter((c) => c.plan_id === r.id)));
}

/** GET /google-ads/plans/{id} */
export async function getPlan(pid: string, id: string): Promise<AdsPlan> {
  const r = await planRow(pid, id);
  return toPlan(r, await planChanges(pid, id));
}

// ---------------------------------------------------------------- starting and cancelling

let lambda: LambdaClient | undefined;

/** Hand a plan to GoogleAdsFunction (async; locally, without the function, it runs in this process). */
async function dispatch(projectId: string, id: string): Promise<void> {
  const fn = process.env.GOOGLE_ADS_FUNCTION;
  if (!fn) {
    const run = await import('./run');
    void run.runPlan(projectId, id).catch((err) => console.error('google ads plan failed', err));
    return;
  }
  lambda ??= new LambdaClient({});
  await lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ projectId, id })) }));
}

/** A plan that never started or stopped reporting is let go after this long. */
const STALE_MS = 20 * 60_000;

/** POST /google-ads/plans: a running plan is returned instead of starting a second one. */
export async function startPlan(pid: string, email: string, trigger: 'manual' | 'mcp'): Promise<AdsPlan> {
  await requireFeature(pid, 'googleAds');
  const c = await connectedAccount(pid);
  const settings = await getSettings(pid);
  if (settings.monthlyBudget == null) throw new HttpError(409, 'Set a monthly budget first (Google Ads page, Setup): plans stay within it');
  await execute(`UPDATE google_ads_plans SET status = 'failed', error = 'The plan stopped without finishing.', finished_at = now()
                  WHERE project_id = $1 AND status IN ('queued', 'running') AND created_at < $2`, [pid, new Date(Date.now() - STALE_MS)]);
  const [busy] = await query<{ id: string }>(`SELECT id FROM google_ads_plans WHERE project_id = $1 AND status IN ('queued', 'running') LIMIT 1`, [pid]);
  if (busy) return getPlan(pid, busy.id);
  const id = randomUUID();
  const cfg = await effectiveConfig(pid);
  await query(
    `INSERT INTO google_ads_plans (project_id, id, status, trigger, requested_by, customer_id, model_id, currency, monthly_budget_micros)
     VALUES ($1, $2, 'queued', $3, $4, $5, $6, $7, $8)`,
    [pid, id, trigger, email, c.customer_id, cfg.modelId, c.currency, Math.round(settings.monthlyBudget * MICROS)],
  );
  await dispatch(pid, id);
  return getPlan(pid, id);
}

/** POST /google-ads/plans/{id}/cancel: the run notices within seconds (it checks after every tool call). */
export async function cancelPlan(pid: string, id: string): Promise<AdsPlan> {
  await planRow(pid, id);
  await execute(`UPDATE google_ads_plans SET status = 'cancelled', finished_at = now() WHERE project_id = $1 AND id = $2 AND status IN ('queued', 'running')`, [pid, id]);
  return getPlan(pid, id);
}

// ---------------------------------------------------------------- apply, undo, dismiss

interface LiveCampaign { id: string; status: string; budget: { id: string; daily: number; micros: number } | null }
interface Live { campaigns: LiveCampaign[]; spent: number; daysLeft: number }

/** The account as it is now (not cached): campaign statuses and budgets, and this month's spend. */
async function live(c: ConnRow): Promise<Live> {
  const today = dayIn(c.time_zone || 'UTC', Date.now());
  const mo = monthOf(today);
  return withAds(c, async (api, t) => {
    type R = Record<string, Record<string, unknown> | undefined>;
    const [rows, spent] = await Promise.all([
      api.search<R>(t, `SELECT campaign.id, campaign.status, campaign_budget.id, campaign_budget.amount_micros FROM campaign WHERE campaign.status != 'REMOVED'`),
      api.search<R>(t, `SELECT metrics.cost_micros FROM customer WHERE segments.date BETWEEN ${gaqlDate(mo.start)} AND ${gaqlDate(today)}`),
    ]);
    return {
      campaigns: rows.map((r) => ({
        id: String(r.campaign?.id), status: String(r.campaign?.status),
        budget: r.campaignBudget?.id != null && r.campaignBudget.amountMicros != null
          ? { id: String(r.campaignBudget.id), daily: toMoney(r.campaignBudget.amountMicros), micros: num(r.campaignBudget.amountMicros) }
          : null,
      })),
      spent: spent.reduce((a, r) => a + toMoney(r.metrics?.costMicros), 0),
      daysLeft: mo.daysLeft,
    };
  });
}

async function changeRow(pid: string, id: string): Promise<ChangeRow> {
  if (!isUuid(id)) throw new HttpError(404, 'Change not found');
  const [r] = await query<ChangeRow>('SELECT * FROM google_ads_changes WHERE project_id = $1 AND id = $2', [pid, id]);
  if (!r) throw new HttpError(404, 'Change not found');
  return r;
}

const names = (r: ChangeRow) => r.campaigns.map((c) => `“${c.name}”`).join(', ');

/**
 * What applying (or undoing) a change does, checked against the account as it is now. `from`/`to` are the values
 * before and after: micros for a budget, a status for pause / enable.
 */
async function writeChange(pid: string, email: string, r: ChangeRow, direction: 'apply' | 'undo'): Promise<void> {
  const c = await connectedAccount(pid);
  const now = await live(c);
  const settings = await getSettings(pid);
  const currency = c.currency || '';
  const undo = direction === 'undo';

  let change: ProposedChange;
  if (r.kind === 'budget') {
    const from = Number(undo ? r.after_micros : r.before_micros), to = Number(undo ? r.before_micros : r.after_micros);
    const b = now.campaigns.find((x) => x.budget?.id === r.target)?.budget;
    if (!b) throw new HttpError(409, `The budget of ${names(r)} no longer exists in Google Ads`);
    if (b.micros !== from) {
      throw new HttpError(409, `The daily budget of ${names(r)} is ${b.daily.toFixed(2)} ${currency} in Google Ads now, not the ${toMoney(from).toFixed(2)} ${currency} ${undo ? 'WGO set' : 'the plan saw'}: it was changed there since. ${undo ? 'Change it in Google Ads' : 'Make a new plan'}.`);
    }
    change = { kind: 'budget', target: r.target, after: toMoney(to) };
  } else {
    const camp = now.campaigns.find((x) => x.id === r.target);
    if (!camp) throw new HttpError(409, `${names(r)} no longer exists in Google Ads`);
    const pausing = (r.kind === 'pause') !== undo;
    const expect = pausing ? 'ENABLED' : 'PAUSED';
    if (camp.status !== expect) throw new HttpError(409, `${names(r)} is ${camp.status.toLowerCase()} in Google Ads already: it was changed there since.`);
    change = { kind: pausing ? 'pause' : 'enable', target: r.target, after: null };
  }

  // never past the monthly budget (lowering spend always works)
  if (settings.monthlyBudget != null) {
    const before = dailyTotal(now.campaigns), after = dailyTotal(withChanges(now.campaigns, [change]));
    const why = guard(before, after, { monthlyBudget: settings.monthlyBudget, spent: now.spent, daysLeft: now.daysLeft }, currency);
    if (why) throw new HttpError(409, why);
  }

  await withAds(c, (api, t) => (change.kind === 'budget'
    ? api.setBudget(t, r.target, budgetMicros(change.after!))
    : api.setCampaignStatus(t, r.target, change.kind === 'pause' ? 'PAUSED' : 'ENABLED')));
  forgetAds(pid);
  console.log(JSON.stringify({ msg: `google ads change ${direction === 'undo' ? 'undone' : 'applied'}`, project: pid, change: r.id, kind: r.kind, target: r.target, by: email }));
}

/** POST /google-ads/changes/{id}/apply */
export async function applyChange(pid: string, email: string, id: string): Promise<AdsChange> {
  const r = await changeRow(pid, id);
  if (r.status !== 'proposed' && r.status !== 'failed') throw new HttpError(409, `This change is ${r.status} already`);
  const plan = await planRow(pid, r.plan_id);
  const c = await connectedAccount(pid);
  if (plan.customer_id && plan.customer_id !== c.customer_id) throw new HttpError(409, 'This plan is for another Google Ads account than the one connected now');
  try {
    await writeChange(pid, email, r, 'apply');
  } catch (err) {
    // a refusal (409) leaves the change as it was; Google Ads failing it is recorded
    if (!(err instanceof HttpError && err.status === 409)) {
      await execute(`UPDATE google_ads_changes SET status = 'failed', error = $3 WHERE project_id = $1 AND id = $2`, [pid, id, String((err as Error).message).slice(0, 500)]);
    }
    throw err;
  }
  await execute(`UPDATE google_ads_changes SET status = 'applied', error = NULL, applied_by = $3, applied_at = now() WHERE project_id = $1 AND id = $2`, [pid, id, email]);
  return toChange(await changeRow(pid, id));
}

/** POST /google-ads/changes/{id}/undo: puts back what the plan saw. */
export async function undoChange(pid: string, email: string, id: string): Promise<AdsChange> {
  const r = await changeRow(pid, id);
  if (r.status !== 'applied') throw new HttpError(409, 'Only an applied change can be undone');
  await writeChange(pid, email, r, 'undo');
  await execute(`UPDATE google_ads_changes SET status = 'undone', undone_at = now() WHERE project_id = $1 AND id = $2`, [pid, id]);
  return toChange(await changeRow(pid, id));
}

/** POST /google-ads/changes/{id}/dismiss */
export async function dismissChange(pid: string, id: string): Promise<AdsChange> {
  const r = await changeRow(pid, id);
  if (r.status !== 'proposed' && r.status !== 'failed') throw new HttpError(409, `This change is ${r.status} already`);
  await execute(`UPDATE google_ads_changes SET status = 'dismissed' WHERE project_id = $1 AND id = $2`, [pid, id]);
  return toChange(await changeRow(pid, id));
}

// ---------------------------------------------------------------- what the run writes

/** A proposal from the agent: one per target and plan, a later one replaces the earlier. Returns its id. */
export async function saveProposal(pid: string, planId: string, p: {
  seq: number; kind: AdsChangeKind; target: string; campaigns: Array<{ id: string; name: string }>; before: number | null; after: number | null; reason: string; expected: string | null;
}): Promise<string> {
  // one per target; budget and campaign ids are separate id spaces
  const [cur] = await query<{ id: string }>(`SELECT id FROM google_ads_changes WHERE project_id = $1 AND plan_id = $2 AND target = $3 AND (kind = 'budget') = $4`,
    [pid, planId, p.target, p.kind === 'budget']);
  const before = p.before == null ? null : budgetMicros(p.before), after = p.after == null ? null : budgetMicros(p.after);
  if (cur) {
    await execute(`UPDATE google_ads_changes SET kind = $3, campaigns = $4::jsonb, before_micros = $5, after_micros = $6, reason = $7, expected = $8 WHERE project_id = $1 AND id = $2`,
      [pid, cur.id, p.kind, JSON.stringify(p.campaigns), before, after, p.reason, p.expected]);
    return cur.id;
  }
  const id = randomUUID();
  await execute(
    `INSERT INTO google_ads_changes (project_id, id, plan_id, seq, kind, target, campaigns, before_micros, after_micros, reason, expected, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, 'proposed')`,
    [pid, id, planId, p.seq, p.kind, p.target, JSON.stringify(p.campaigns), before, after, p.reason, p.expected],
  );
  return id;
}

export async function withdrawProposal(pid: string, planId: string, target: string, budget: boolean): Promise<boolean> {
  return (await execute(`DELETE FROM google_ads_changes WHERE project_id = $1 AND plan_id = $2 AND target = $3 AND (kind = 'budget') = $4`, [pid, planId, target, budget])) > 0;
}

/** Usage this month across projects, for the GitHub Agent admin page (plans run on its model settings). */
export async function monthUsage(since: Date): Promise<{ plans: number; costUsd: number }> {
  const [r] = await query<{ n: number; cost: number | null }>('SELECT count(*)::int AS n, sum(cost_usd)::float8 AS cost FROM google_ads_plans WHERE created_at >= $1', [since]);
  return { plans: r?.n ?? 0, costUsd: Math.round((r?.cost ?? 0) * 100) / 100 };
}
