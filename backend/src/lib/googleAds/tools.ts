import { tool } from '@strands-agents/sdk';
import { z } from 'zod';
import type { AdsCampaign, AdsReport } from '../../contract';
import { dailyRoom, guard, withChanges, type ProposedChange, type Room } from './plans';
import { dailyTotal, money, type CampaignDay, type CampaignInfo } from './report';

/**
 * The plan agent's tools. They read the snapshot taken at the start of the run and write proposals to the plan;
 * nothing here changes Google Ads (owners apply proposals from the dashboard). The monthly budget is checked here,
 * on every proposal, not left to the prompt.
 */

export interface PlanToolDeps {
  currency: string;
  campaigns: CampaignInfo[]; // budgets and statuses when the plan started
  report: AdsReport;
  days: CampaignDay[];
  room: Room;
  save: (p: { seq: number; kind: 'budget' | 'pause' | 'enable'; target: string; campaigns: Array<{ id: string; name: string }>; before: number | null; after: number | null; reason: string; expected: string | null }) => Promise<string>;
  withdraw: (target: string, budget: boolean) => Promise<boolean>;
  finish: (summary: string) => void;
}

const pct = (n: number | null) => (n == null ? '–' : `${Math.round(n * 100)}%`);

/** One line per campaign: what the agent plans from (also the brief's table). */
export function campaignTable(report: AdsReport, campaigns: CampaignInfo[]): string {
  const m = (n: number) => money(n, report.currency);
  const byId = new Map(report.campaigns.map((c) => [c.id, c]));
  return campaigns.map((info) => {
    const c = byId.get(info.id) as AdsCampaign | undefined;
    const b = info.budget;
    const budget = b ? `budget ${b.id}: ${m(b.daily)}/day${b.shared ? ` (shared by ${b.campaigns} campaigns)` : ''}` : 'no daily budget';
    if (!c) return `- campaign ${info.id} "${info.name}" ${info.status}, ${budget}; no data`;
    const wgo = report.judgedBy === 'wgo' || c.visits
      ? `; WGO: ${c.visits} visits, ${c.goalConversions} goal conversions${c.rate != null ? ` (${pct(c.rate)}, 95% ${pct(c.rateLow)}-${pct(c.rateHigh)})` : ''}`
      : '';
    return `- campaign ${c.id} "${c.name}" ${c.status} ${c.channel}, bidding ${c.bidding}; ${budget}; `
      + `30 days: ${m(c.cost)} cost, ${c.impressions} impressions, ${c.clicks} clicks, ${c.conversions.toFixed(1)} Google conversions `
      + `(value ${m(c.conversionValue)}${c.roas != null ? `, ROAS ${c.roas.toFixed(2)}` : ''})${wgo}; `
      + `cost per conversion ${c.costPerConversion == null ? '–' : m(c.costPerConversion)}; `
      + `search impression share ${pct(c.impressionShare)}, lost to budget ${pct(c.lostToBudget)}, lost to rank ${pct(c.lostToRank)}; `
      + `verdict ${c.verdict}: ${c.reason}`;
  }).join('\n');
}

export function stepSummary(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  if (name === 'propose_budget') return `campaign ${i.campaignId}: ${i.dailyBudget}/day`;
  if (name === 'propose_status') return `${i.action} campaign ${i.campaignId}`;
  if (name === 'withdraw') return `campaign ${i.campaignId}`;
  if (name === 'get_campaign_days') return `campaign ${i.campaignId}`;
  return '';
}

export function planTools(deps: PlanToolDeps) {
  const { campaigns, currency, room } = deps;
  const m = (n: number) => money(n, currency);
  // by target: budget and campaign ids are separate id spaces
  const proposals = new Map<string, ProposedChange>();
  const keyOf = (p: Pick<ProposedChange, 'kind' | 'target'>) => `${p.kind === 'budget' ? 'b' : 'c'}:${p.target}`;
  // the order the owner sees: set here, as the agent loop runs one turn's tool calls concurrently
  const order = new Map<string, number>();
  const total = (list: ProposedChange[]) => dailyTotal(withChanges(campaigns, list));
  const find = (id: string) => {
    const c = campaigns.find((x) => x.id === id.replace(/\D/g, '')) ?? campaigns.find((x) => x.name.toLowerCase() === id.trim().toLowerCase());
    if (!c) throw new Error(`There is no campaign ${id}: use the ids from the campaign list`);
    return c;
  };
  /** Records a proposal if the monthly budget allows it; throws the reason it doesn't (the model sees it). */
  const propose = (p: ProposedChange) => {
    const next = new Map(proposals);
    next.set(keyOf(p), p);
    const before = total([...proposals.values()]), after = total([...next.values()]);
    const why = guard(before, after, room, currency);
    if (why) throw new Error(why);
    proposals.set(keyOf(p), p);
    if (!order.has(keyOf(p))) order.set(keyOf(p), order.size);
    return { after, seq: order.get(keyOf(p))! };
  };
  const status = (after: number) => `The enabled campaigns' daily budgets now add up to ${m(after)}; the monthly budget leaves ${m(dailyRoom(room))} a day.`;

  return [
    tool({
      name: 'get_campaign_days',
      description: 'One campaign over the last 30 days, day by day: cost, clicks and Google Ads conversions.',
      inputSchema: z.object({ campaignId: z.string().max(40) }),
      callback: ({ campaignId }) => {
        const c = find(campaignId);
        const rows = deps.days.filter((d) => d.id === c.id).sort((a, b) => a.day.localeCompare(b.day));
        if (!rows.length) return `"${c.name}" had no cost, clicks or conversions in the last 30 days.`;
        return `"${c.name}", per day:\n${rows.map((d) => `${d.day}: ${m(d.cost)}, ${d.clicks} clicks, ${d.conversions.toFixed(1)} conversions`).join('\n')}`;
      },
    }),
    tool({
      name: 'propose_budget',
      description: 'Propose a new daily budget for a campaign\'s budget (a shared budget changes for every campaign using it). Proposing again for the same budget replaces the earlier proposal. Fails, with the reason, when the enabled campaigns\' daily budgets would exceed what the monthly budget leaves per day: propose cuts first.',
      inputSchema: z.object({
        campaignId: z.string().max(40),
        dailyBudget: z.number().positive().max(10_000_000).describe('the new daily amount, in the account\'s currency'),
        reason: z.string().min(10).max(600).describe('why, in plain words for the owner'),
        expected: z.string().max(300).optional().describe('a rough, honest estimate of the effect; leave out if unknown'),
      }),
      callback: async ({ campaignId, dailyBudget, reason, expected }) => {
        const c = find(campaignId);
        if (!c.budget) throw new Error(`"${c.name}" has no daily budget WGO can change`);
        const amount = Math.round(dailyBudget * 100) / 100;
        if (Math.abs(amount - c.budget.daily) < 0.005) throw new Error(`${m(amount)} is already its daily budget`);
        const { after, seq } = propose({ kind: 'budget', target: c.budget.id, after: amount });
        const users = campaigns.filter((x) => x.budget?.id === c.budget!.id).map((x) => ({ id: x.id, name: x.name }));
        const id = await deps.save({ seq, kind: 'budget', target: c.budget.id, campaigns: users, before: c.budget.daily, after: amount, reason, expected: expected ?? null });
        return `Proposed (change ${id}): the daily budget of ${users.map((u) => `"${u.name}"`).join(', ')} from ${m(c.budget.daily)} to ${m(amount)}. ${status(after)}`;
      },
    }),
    tool({
      name: 'propose_status',
      description: 'Propose pausing an enabled campaign, or enabling a paused one. Enabling fails, with the reason, when the monthly budget has no room for its daily budget.',
      inputSchema: z.object({
        campaignId: z.string().max(40),
        action: z.enum(['pause', 'enable']),
        reason: z.string().min(10).max(600),
        expected: z.string().max(300).optional(),
      }),
      callback: async ({ campaignId, action, reason, expected }) => {
        const c = find(campaignId);
        if (action === 'pause' && c.status !== 'ENABLED') throw new Error(`"${c.name}" is ${c.status.toLowerCase()}, not enabled`);
        if (action === 'enable' && c.status !== 'PAUSED') throw new Error(`"${c.name}" is ${c.status.toLowerCase()}, not paused`);
        const { after, seq } = propose({ kind: action, target: c.id, after: null });
        const id = await deps.save({ seq, kind: action, target: c.id, campaigns: [{ id: c.id, name: c.name }], before: null, after: null, reason, expected: expected ?? null });
        return `Proposed (change ${id}): ${action} "${c.name}". ${status(after)}`;
      },
    }),
    tool({
      name: 'withdraw',
      description: 'Take back what you proposed for a campaign (its budget and its status).',
      inputSchema: z.object({ campaignId: z.string().max(40) }),
      callback: async ({ campaignId }) => {
        const c = find(campaignId);
        const targets = [`c:${c.id}`, ...(c.budget ? [`b:${c.budget.id}`] : [])].filter((t) => proposals.has(t));
        if (!targets.length) return `Nothing was proposed for "${c.name}".`;
        const next = new Map(proposals);
        for (const t of targets) next.delete(t);
        // taking back a cut can push the total over the limit again
        const why = guard(total([...proposals.values()]), total([...next.values()]), room, currency);
        if (why) throw new Error(`Taking that back doesn't fit: ${why}`);
        for (const t of targets) { proposals.delete(t); await deps.withdraw(t.slice(2), t.startsWith('b:')); }
        return `Withdrawn. ${status(total([...proposals.values()]))}`;
      },
    }),
    tool({
      name: 'finish',
      description: 'End the plan with an overview for the owner (markdown, 3 to 6 sentences). Call it once, last.',
      inputSchema: z.object({ summary: z.string().min(20).max(4000) }),
      callback: ({ summary }) => {
        deps.finish(summary);
        return 'Saved. The plan is done.';
      },
    }),
  ];
}
