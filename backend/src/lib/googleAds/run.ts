import { AfterToolCallEvent, Agent, NullConversationManager, type Model } from '@strands-agents/sdk';
import type { FixStep } from '../../contract';
import { execute, query } from '../db';
import { effectiveConfig, type EffectiveConfig } from '../fixConfig';
import { estimateCost, makeModel, type Usage } from '../fixAgent/agent';
import { HttpError } from '../http';
import { connectedAccount, getSettings } from './connection';
import { saveProposal, withdrawProposal } from './plans';
import { firstMessage, SYSTEM_PROMPT } from './prompt';
import { loadReport } from './report';
import { campaignTable, planTools, stepSummary } from './tools';

/**
 * What GoogleAdsFunction runs (handlers/googleads.ts), one plan per invocation: read the last 30 days of the
 * account and WGO's attribution, then let the agent propose changes. Bounded like site reviews: model turns and
 * tokens, wall-clock time and cancellation from the dashboard (checked after every tool call).
 */

const DEADLINE_MS = 10 * 60_000;
const FLUSH_MS = 4000;
const MAX_STEPS = 100;

const env = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Seam for tests. */
export interface Deps { model: (cfg: EffectiveConfig) => Model | Promise<Model> }
const DEFAULT_DEPS: Deps = { model: makeModel };

async function status(pid: string, id: string): Promise<string | null> {
  return (await query<{ status: string }>('SELECT status FROM google_ads_plans WHERE project_id = $1 AND id = $2', [pid, id]))[0]?.status ?? null;
}

/** Final update; never overwrites a plan the dashboard cancelled. */
async function finish(pid: string, id: string, fields: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(fields);
  const set = keys.map((k, i) => `${k} = $${i + 3}${k === 'steps' ? '::jsonb' : ''}`).join(', ');
  await execute(`UPDATE google_ads_plans SET ${set}, finished_at = now() WHERE project_id = $1 AND id = $2 AND status = 'running'`,
    [pid, id, ...keys.map((k) => (k === 'steps' ? JSON.stringify(fields[k]) : fields[k]))]);
}

export async function runPlan(pid: string, id: string, deps: Deps = DEFAULT_DEPS): Promise<void> {
  const started = await execute(`UPDATE google_ads_plans SET status = 'running', started_at = now() WHERE project_id = $1 AND id = $2 AND status = 'queued'`, [pid, id]);
  if (!started) return;
  const t0 = Date.now();
  const cfg = await effectiveConfig(pid);
  const steps: FixStep[] = [];
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 };
  const cancel = new AbortController();
  const step = (tool: string, summary: string, error = false) => {
    if (steps.length < MAX_STEPS) steps.push({ ts: new Date().toISOString(), tool, summary: summary.slice(0, 200), ...(error ? { error } : {}) });
  };
  const tokens = () => ({ input_tokens: usage.inputTokens + (usage.cacheReadInputTokens ?? 0) + (usage.cacheWriteInputTokens ?? 0), output_tokens: usage.outputTokens });
  let flushed = 0;
  const flush = async (force = false) => {
    if (!force && Date.now() - flushed < FLUSH_MS) return;
    flushed = Date.now();
    const t = tokens();
    await execute('UPDATE google_ads_plans SET steps = $3::jsonb, input_tokens = $4, output_tokens = $5 WHERE project_id = $1 AND id = $2',
      [pid, id, JSON.stringify(steps), t.input_tokens, t.output_tokens]);
    if ((await status(pid, id)) === 'cancelled') cancel.abort();
  };
  const addUsage = (u?: Partial<Usage>) => {
    if (!u) return;
    usage.inputTokens += u.inputTokens ?? 0;
    usage.outputTokens += u.outputTokens ?? 0;
    usage.cacheReadInputTokens! += u.cacheReadInputTokens ?? 0;
    usage.cacheWriteInputTokens! += u.cacheWriteInputTokens ?? 0;
  };
  const costFields = () => ({ ...tokens(), cost_usd: estimateCost(cfg.modelId, usage) });

  try {
    if (cfg.modelId) await execute('UPDATE google_ads_plans SET model_id = $3 WHERE project_id = $1 AND id = $2', [pid, id, cfg.modelId]);
    const c = await connectedAccount(pid);
    const settings = await getSettings(pid);
    if (settings.monthlyBudget == null) throw new HttpError(409, 'No monthly budget is set: set one on the Setup tab');

    // 1. the data: the last 30 days, fresh enough (Google Ads' numbers are cached for 10 minutes)
    step('read', `the last 30 days of ${c.account_name ?? c.customer_id}`);
    await flush(true);
    const { report, data } = await loadReport(pid, {});
    const month = { ...report.month, budget: settings.monthlyBudget };
    await execute('UPDATE google_ads_plans SET month = $3::jsonb, snapshot = $4::jsonb, currency = $5 WHERE project_id = $1 AND id = $2',
      [pid, id, JSON.stringify(month), JSON.stringify({ campaigns: data.campaigns }), report.currency]);
    step('read', `${data.campaigns.length} campaigns, ${report.attribution.matched} of ${report.attribution.adVisits} ad visits matched`);
    if (!data.campaigns.length) throw new HttpError(422, 'The Google Ads account has no campaigns to plan for');

    // 2. the agent
    let summary: string | null = null;
    const agent = new Agent({
      model: await deps.model(cfg),
      systemPrompt: SYSTEM_PROMPT,
      tools: planTools({
        currency: report.currency, campaigns: data.campaigns, report, days: data.days,
        room: { monthlyBudget: settings.monthlyBudget, spent: month.spent, daysLeft: month.daysLeft },
        save: (p) => saveProposal(pid, id, p),
        withdraw: (target, budget) => withdrawProposal(pid, id, target, budget),
        finish: (text) => { summary = text; },
      }),
      conversationManager: new NullConversationManager(),
      printer: false,
      name: 'wgo-google-ads',
    });
    agent.addHook(AfterToolCallEvent, async (e) => {
      step(e.toolUse.name, stepSummary(e.toolUse.name, e.toolUse.input), e.result.status === 'error');
      await flush();
    });
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(Math.max(60_000, t0 + DEADLINE_MS - Date.now()))]);
    const limits = { turns: env('GOOGLE_ADS_MAX_TURNS', 30), totalTokens: env('GOOGLE_ADS_MAX_TOTAL_TOKENS', 1_500_000) };
    const brief = firstMessage({
      account: `${c.account_name ?? ''} (${c.customer_id})`.trim(), currency: report.currency, report, month,
      instructions: settings.instructions, campaigns: campaignTable(report, data.campaigns),
    });
    const first = await agent.invoke(brief, { limits, cancelSignal: signal });
    addUsage(first.metrics?.accumulatedUsage);
    if (!summary && !signal.aborted && first.stopReason !== 'cancelled') {
      const again = await agent.invoke('Stop now: propose anything you are sure of that you haven’t proposed yet, then call finish.', { limits: { turns: 4 }, cancelSignal: signal });
      addUsage(again.metrics?.accumulatedUsage);
    }
    if (cancel.signal.aborted || (await status(pid, id)) === 'cancelled') {
      const f = costFields();
      await execute('UPDATE google_ads_plans SET steps = $3::jsonb, input_tokens = $4, output_tokens = $5, cost_usd = $6 WHERE project_id = $1 AND id = $2',
        [pid, id, JSON.stringify(steps), f.input_tokens, f.output_tokens, f.cost_usd]);
      return;
    }
    // proposals are stored as they're made, so a plan that ran out of time still keeps them
    const fallback = signal.aborted ? 'The plan ran out of time before the agent wrote its overview. The changes it proposed are kept.' : 'The agent stopped without an overview. The changes it proposed are kept.';
    await finish(pid, id, { status: 'done', summary: summary ?? fallback, steps, ...costFields() });
  } catch (err) {
    console.error(JSON.stringify({ msg: 'google ads plan failed', plan: id, error: String(err), stack: (err as Error)?.stack }));
    const message = err instanceof HttpError ? err.message : `The plan failed: ${String((err as Error)?.message ?? err).slice(0, 300)}`;
    await finish(pid, id, { status: 'failed', error: message, steps, ...costFields() }).catch(() => {});
  }
}
