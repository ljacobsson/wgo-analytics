import type {
  AdsAccount, AdsAppSettings, AdsCampaign, AdsChange, AdsConnection, AdsDay, AdsMonth, AdsPlan, AdsReport, AdsSettings, AdsSettingsInput, AdsSetup, AdsVerdict, FixStep, Goal,
} from '../api/contract';
import { rnd } from './rng';

/**
 * Google Ads in mock mode. The demo project starts connected to "Acme Storefront" with a monthly budget of 3000
 * (?mock_ads_empty: not connected; ?mock_noads: nor set up for the install, no Google app and no developer token). Campaign numbers are made up from a few per-campaign rates so they hang together:
 * clicks follow spend and cost per click, conversions follow clicks, and about 70% of the visits are matched to a
 * campaign until the account is tagged. A plan plays out over ~10 seconds (queued, running with steps, done) and
 * proposes four changes; applying a budget increase that takes the month over the budget is refused with a 409.
 */
const KEY = 'wgo.mock.google-ads';
const DAY = 86400e3;
const PLAN_MS = 10_000, QUEUE_MS = 1_500;
const SUFFIX = 'utm_source=google&utm_medium=cpc&utm_campaign={campaignid}';

export class AdsMockError extends Error { constructor(public status: number, m: string) { super(m); } }

interface State {
  developerToken: boolean;
  conns: Record<string, AdsConnection>;
  settings: Record<string, AdsSettings>;
  suffix: Record<string, string | null>;
  budgets: Record<string, number>; // budget id -> daily amount (per project: the demo's only)
  status: Record<string, string>; // campaign id -> ENABLED | PAUSED
  plans: AdsPlan[];
  seq: number;
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const money = (n: number) => `€${n.toFixed(2)}`;

// ---------------------------------------------------------------- the demo account

interface Camp {
  id: string; name: string; status: string; channel: string; bidding: string; budgetId: string;
  costDay: number; cpc: number; ctr: number; gRate: number; wRate: number; lostB: number | null; lostR: number | null; share: number | null;
  pausedDaysAgo?: number;
}
const CAMPS: Camp[] = [
  { id: '20110001', name: 'Brand – search', status: 'ENABLED', channel: 'SEARCH', bidding: 'TARGET_IMPRESSION_SHARE', budgetId: 'b_brand', costDay: 8, cpc: 0.35, ctr: 0.32, gRate: 0.12, wRate: 0.15, lostB: 0.02, lostR: 0.05, share: 0.88 },
  { id: '20110002', name: 'Generic – lamps', status: 'ENABLED', channel: 'SEARCH', bidding: 'MAXIMIZE_CONVERSIONS', budgetId: 'b_generic', costDay: 24, cpc: 0.9, ctr: 0.06, gRate: 0.045, wRate: 0.06, lostB: 0.28, lostR: 0.22, share: 0.41 },
  { id: '20110003', name: 'Competitors', status: 'ENABLED', channel: 'SEARCH', bidding: 'MANUAL_CPC', budgetId: 'b_comp', costDay: 15, cpc: 1.4, ctr: 0.03, gRate: 0.004, wRate: 0, lostB: 0.03, lostR: 0.4, share: 0.2 },
  { id: '20110004', name: 'Performance Max', status: 'ENABLED', channel: 'PERFORMANCE_MAX', bidding: 'MAXIMIZE_CONVERSION_VALUE', budgetId: 'b_pmax', costDay: 27, cpc: 0.7, ctr: 0.05, gRate: 0.05, wRate: 0.07, lostB: null, lostR: null, share: null },
  { id: '20110005', name: 'Display remarketing', status: 'ENABLED', channel: 'DISPLAY', bidding: 'TARGET_CPA', budgetId: 'b_shared', costDay: 6, cpc: 0.25, ctr: 0.008, gRate: 0.015, wRate: 0.012, lostB: null, lostR: null, share: null },
  { id: '20110006', name: 'Shopping – chairs', status: 'ENABLED', channel: 'SHOPPING', bidding: 'MAXIMIZE_CLICKS', budgetId: 'b_shared', costDay: 5, cpc: 0.6, ctr: 0.02, gRate: 0.03, wRate: 0.02, lostB: null, lostR: null, share: null },
  { id: '20110007', name: 'Winter sale 2025', status: 'PAUSED', channel: 'SEARCH', bidding: 'MAXIMIZE_CLICKS', budgetId: 'b_winter', costDay: 10, cpc: 0.8, ctr: 0.05, gRate: 0.03, wRate: 0.04, lostB: 0.12, lostR: 0.2, share: 0.5, pausedDaysAgo: 21 },
];
const BUDGETS0: Record<string, number> = { b_brand: 10, b_generic: 26, b_comp: 18, b_pmax: 30, b_shared: 12, b_winter: 15 };
const ACCOUNTS: AdsAccount[] = [
  { customerId: '1234567890', loginCustomerId: '1112223333', name: 'Acme Storefront', currency: 'EUR', timeZone: 'Europe/Stockholm', testAccount: false },
  { customerId: '5556667777', loginCustomerId: '1112223333', name: 'Acme Outlet', currency: 'EUR', timeZone: 'Europe/Stockholm', testAccount: false },
  { customerId: '9998887777', loginCustomerId: null, name: 'Acme Sandbox', currency: 'USD', timeZone: 'America/New_York', testAccount: true },
];
const connOf = (a: AdsAccount, email: string, error: string | null = null): AdsConnection => ({
  account: email, customerId: a.customerId, loginCustomerId: a.loginCustomerId, accountName: a.name, currency: a.currency, timeZone: a.timeZone, testAccount: a.testAccount,
  connectedBy: email, connectedAt: ago(30 * DAY), error,
});

const camp = (id: string) => CAMPS.find((c) => c.id === id)!;
const chg = (id: string, planId: string, p: Partial<AdsChange> & Pick<AdsChange, 'kind' | 'campaigns'>): AdsChange => ({
  id, planId, budgetId: null, before: null, after: null, reason: '', expected: null, status: 'proposed', error: null, appliedBy: null, appliedAt: null, undoneAt: null, ...p,
});
const ref = (...ids: string[]) => ids.map((i) => ({ id: i, name: camp(i).name }));

function seedPlan(id: string, ageMs: number, p: Partial<AdsPlan>): AdsPlan {
  return {
    id, status: 'done', trigger: 'manual', requestedBy: 'demo@wgo.dev', modelId: 'global.anthropic.claude-opus-5-5', currency: 'EUR', monthlyBudget: 3000, month: null, dailyAfter: null,
    summary: null, error: null, steps: [], inputTokens: 0, outputTokens: 0, costUsd: null, createdAt: ago(ageMs), startedAt: ago(ageMs - 2000), finishedAt: ago(ageMs - 60_000), changes: [], ...p,
  };
}
const stepsAt = (start: number, n: number): FixStep[] => STEPS.slice(0, n).map(([tool, summary], i) => ({ ts: new Date(start + i * 1000).toISOString(), tool, summary }));
const STEPS: Array<[string, string]> = [
  ['get_account', 'Acme Storefront, EUR'], ['get_report', 'campaigns, last 30 days'], ['get_budgets', '5 daily budgets, 96.00 a day'], ['get_attribution', '70% of Google Ads visits matched to a campaign'],
  ['get_month', 'spent so far this month, budget 3000'], ['analyze', 'cost per conversion by campaign'], ['simulate', 'month end with the proposed changes'], ['submit_plan', '4 changes'],
];

function seed(email: string): State {
  const empty = new URLSearchParams(location.search).has('mock_ads_empty') || noAds();
  const settings: AdsSettings = empty
    ? { monthlyBudget: null, goalIds: [], instructions: '', updatedBy: null, updatedAt: null }
    : { monthlyBudget: 3000, goalIds: [], instructions: 'Never pause Brand. Keep Shopping under 15% of the spend.', updatedBy: email, updatedAt: ago(12 * DAY) };
  const p2 = seedPlan('plan_2', 9 * DAY, {
    summary: 'Generic – lamps was losing about a quarter of its search impressions to budget while converting at a good price, and **Competitors** spent without a single conversion.\n\n- Raise Generic – lamps.\n- Cut Competitors back.',
    inputTokens: 61_000, outputTokens: 2_300, costUsd: 0.31, steps: stepsAt(Date.now() - 9 * DAY, 8), dailyAfter: 94,
    changes: [
      chg('chg_21', 'plan_2', { kind: 'budget', budgetId: 'b_generic', campaigns: ref('20110002'), before: 20, after: 26, reason: 'It loses 31% of search impressions to budget and converts at about the account’s price.', expected: 'about 9 more conversions a month', status: 'applied', appliedBy: email, appliedAt: ago(9 * DAY - 3_600e3) }),
      chg('chg_22', 'plan_2', { kind: 'budget', budgetId: 'b_comp', campaigns: ref('20110003'), before: 25, after: 18, reason: 'Spent 6 times the account’s cost per conversion without one.', expected: 'saves about 210 a month', status: 'applied', appliedBy: email, appliedAt: ago(9 * DAY - 3_700e3) }),
    ],
  });
  const p1 = seedPlan('plan_1', 3 * DAY, {
    summary: 'A quiet week. One small push for **Performance Max**, which converts well, and a suggestion to bring back last winter’s campaign that was paused.',
    inputTokens: 58_000, outputTokens: 1_900, costUsd: 0.27, steps: stepsAt(Date.now() - 3 * DAY, 8), dailyAfter: 96,
    changes: [
      chg('chg_11', 'plan_1', { kind: 'budget', budgetId: 'b_pmax', campaigns: ref('20110004'), before: 28, after: 30, reason: 'It spends its whole budget most days and converts well under the account’s price.', expected: 'about 3 more conversions a month', status: 'applied', appliedBy: email, appliedAt: ago(3 * DAY - 7_200e3) }),
      chg('chg_12', 'plan_1', { kind: 'enable', campaigns: ref('20110007'), reason: 'It converted at a good price last winter.', expected: 'unclear: it is out of season', status: 'dismissed' }),
    ],
  });
  return {
    developerToken: !noAds(),
    conns: empty ? {} : { prj_demo: connOf(ACCOUNTS[0], email) },
    settings: empty ? {} : { prj_demo: settings },
    suffix: {}, budgets: { ...BUDGETS0 }, status: Object.fromEntries(CAMPS.map((c) => [c.id, c.status])),
    plans: empty ? [] : [p1, p2], seq: 1,
  };
}

// ---------------------------------------------------------------- state

function load(email: string): State {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as State | null;
    if (s) return s;
  } catch { /* fall through */ }
  return seed(email);
}
const save = (s: State) => localStorage.setItem(KEY, JSON.stringify(s));
const noSettings = (): AdsSettings => ({ monthlyBudget: null, goalIds: [], instructions: '', updatedBy: null, updatedAt: null });

// ---------------------------------------------------------------- numbers

interface DayNums { cost: number; clicks: number; impressions: number; conv: number; value: number; visits: number; goal: number }
const dither = (x: number, ...seed: number[]) => Math.floor(x + rnd(...seed));
function campDay(c: Camp, i: number, t: number, boost: number): DayNums {
  const dn = Math.floor(t / DAY);
  const off = c.pausedDaysAgo != null && t > Date.now() - c.pausedDaysAgo * DAY;
  if (off) return { cost: 0, clicks: 0, impressions: 0, conv: 0, value: 0, visits: 0, goal: 0 };
  const dow = new Date(t).getUTCDay();
  const k = (dow === 0 || dow === 6 ? 0.8 : 1.05) * (0.88 + 0.24 * rnd(dn, i, 1));
  const clicks = Math.round((c.costDay / c.cpc) * k);
  const cost = Math.round(clicks * c.cpc * (0.95 + 0.1 * rnd(dn, i, 2)) * 100) / 100;
  const conv = dither(clicks * c.gRate, dn, i, 3);
  const visits = Math.round(clicks * 0.62 * boost * (0.94 + 0.12 * rnd(dn, i, 4)));
  const goal = dither(visits * c.wRate, dn, i, 5);
  return { cost, clicks, impressions: Math.round(clicks / c.ctr), conv, value: conv * 48, visits, goal };
}
const sum = (a: DayNums, b: DayNums): DayNums => ({ cost: a.cost + b.cost, clicks: a.clicks + b.clicks, impressions: a.impressions + b.impressions, conv: a.conv + b.conv, value: a.value + b.value, visits: a.visits + b.visits, goal: a.goal + b.goal });
const ZERO: DayNums = { cost: 0, clicks: 0, impressions: 0, conv: 0, value: 0, visits: 0, goal: 0 };

/** Daily budgets of the enabled campaigns, a shared budget once. */
function dailyOf(s: State): number {
  const seen = new Set<string>();
  let d = 0;
  for (const c of CAMPS) {
    if (s.status[c.id] !== 'ENABLED' || seen.has(c.budgetId)) continue;
    seen.add(c.budgetId); d += s.budgets[c.budgetId];
  }
  return d;
}
function monthOf(s: State, budget: number | null, boost: number): AdsMonth {
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth();
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  let spent = 0;
  for (let d = 1; d <= now.getDate(); d++) {
    const t = Date.UTC(y, m, d, 12);
    spent += CAMPS.reduce((a, c, i) => a + campDay(c, i, t, boost).cost, 0);
  }
  spent = Math.round(spent * 100) / 100;
  const daysLeft = daysInMonth - now.getDate() + 1;
  const daily = dailyOf(s);
  return { month: `${y}-${String(m + 1).padStart(2, '0')}`, spent, budget, daysLeft, daysInMonth, daily, projected: Math.round((spent + daily * daysLeft) * 100) / 100 };
}

function report(s: State, pid: string, from: number, to: number): AdsReport {
  const conn = s.conns[pid];
  const tagged = !!s.suffix[pid]?.includes('utm_campaign');
  const boost = tagged ? 1.35 : 1;
  const settings = s.settings[pid] ?? noSettings();
  const lastDay = Math.floor(Math.min(to, Date.now()) / DAY), firstDay = Math.max(Math.floor(from / DAY), lastDay - 91);
  const per = CAMPS.map(() => ({ ...ZERO }));
  const series: AdsDay[] = [];
  for (let d = firstDay; d <= lastDay; d++) {
    const t = d * DAY + DAY / 2;
    let day = { ...ZERO };
    CAMPS.forEach((c, i) => { const n = campDay(c, i, t, boost); per[i] = sum(per[i], n); day = sum(day, n); });
    series.push({ day: iso(t), cost: Math.round(day.cost * 100) / 100, clicks: day.clicks, conversions: day.conv, visits: day.visits, goalConversions: day.goal });
  }
  const tot = per.reduce(sum, { ...ZERO });
  const adVisits = Math.round(tot.visits / (tagged ? 0.96 : 0.7));
  const judgedBy: 'wgo' | 'google' = tot.visits / Math.max(1, adVisits) >= 0.5 ? 'wgo' : 'google';
  const convOf = (n: DayNums) => (judgedBy === 'wgo' ? n.goal : n.conv);
  const acct = convOf(tot) ? tot.cost / convOf(tot) : null;
  const campaigns: AdsCampaign[] = CAMPS.map((c, i): AdsCampaign => {
    const n = per[i];
    const cv = convOf(n);
    const cpc = cv ? n.cost / cv : null;
    const rate = n.visits ? n.goal / n.visits : null;
    const half = rate != null && n.visits ? 1.96 * Math.sqrt((rate * (1 - rate)) / n.visits) + 0.5 / n.visits : null;
    let verdict: AdsVerdict, reason: string;
    const enough = n.clicks >= 300 || cv >= 5;
    const budgetLost = c.lostB ?? 0;
    if (!enough || n.cost === 0) { verdict = 'little_data'; reason = n.cost === 0 ? 'Paused, and no spend in this range.' : `Only ${n.clicks} clicks and ${cv} conversions so far, too few to tell.`; }
    else if (!cv && acct != null && n.cost >= 2 * acct) { verdict = 'not_converting'; reason = `Spent ${money(n.cost)} (${(n.cost / acct).toFixed(1)}× the account’s cost per conversion) without a conversion.`; }
    else if (cpc != null && acct != null && cpc <= acct * 1.5) {
      if (budgetLost >= 0.1) { verdict = 'limited'; reason = `Converts at ${money(cpc)}, but loses ${Math.round(budgetLost * 100)}% of search impressions to its budget.`; }
      else { verdict = 'working'; reason = `Converts at ${money(cpc)}, ${cpc <= acct ? 'below' : 'near'} the account’s ${money(acct)}.`; }
    } else { verdict = 'weak'; reason = `${cpc != null ? money(cpc) : 'No cost'} per conversion, more than 1.5× the account’s ${acct != null ? money(acct) : 'average'}.`; }
    const shared = c.budgetId === 'b_shared';
    return {
      id: c.id, name: c.name, status: s.status[c.id], channel: c.channel, bidding: c.bidding,
      budget: { id: c.budgetId, daily: s.budgets[c.budgetId], shared, campaigns: shared ? CAMPS.filter((x) => x.budgetId === c.budgetId).length : 1 },
      cost: Math.round(n.cost * 100) / 100, impressions: n.impressions, clicks: n.clicks, conversions: n.conv, conversionValue: n.value, visits: n.visits, goalConversions: n.goal,
      rate, rateLow: half == null || rate == null ? null : Math.max(0, rate - half), rateHigh: half == null || rate == null ? null : Math.min(1, rate + half),
      costPerConversion: cpc == null ? null : Math.round(cpc * 100) / 100, roas: n.cost ? n.value / n.cost : null,
      impressionShare: c.share, lostToBudget: c.lostB, lostToRank: c.lostR, verdict, reason,
    };
  }).sort((a, b) => b.cost - a.cost);
  return {
    from: iso(firstDay * DAY), to: iso(lastDay * DAY), currency: conn.currency ?? 'EUR', judgedBy,
    goals: [], visitsFrom: iso(Date.now() - 89 * DAY),
    totals: { cost: Math.round(tot.cost * 100) / 100, impressions: tot.impressions, clicks: tot.clicks, conversions: tot.conv, conversionValue: tot.value, visits: tot.visits, goalConversions: tot.goal, costPerConversion: acct == null ? null : Math.round(acct * 100) / 100 },
    campaigns, series, month: monthOf(s, settings.monthlyBudget, boost),
    attribution: { adVisits, matched: tot.visits },
    tagging: { suffix: s.suffix[pid] ?? null, tagged, overriding: [] },
  };
}

// ---------------------------------------------------------------- plans

function finishPlan(s: State, p: AdsPlan, settings: AdsSettings) {
  const mo = monthOf(s, settings.monthlyBudget, 1);
  const b = s.budgets;
  const gen = b.b_generic, pm = b.b_pmax, sh = b.b_shared, comp = b.b_comp;
  const id = (n: number) => `chg_${p.id.replace('plan_', '')}${n}`;
  const changes: AdsChange[] = [];
  if (s.status['20110003'] === 'ENABLED') changes.push(chg(id(1), p.id, { kind: 'pause', campaigns: ref('20110003'), reason: 'It spent about 450 over the last 30 days without one conversion, and mostly shows for competitors’ brand names.', expected: `saves about ${money(comp * 30)} a month` }));
  changes.push(
    chg(id(2), p.id, { kind: 'budget', budgetId: 'b_generic', campaigns: ref('20110002'), before: gen, after: gen + 6, reason: 'It converts at about the account’s price but loses over a quarter of its search impressions to budget.', expected: 'about 7 more conversions a month' }),
    chg(id(3), p.id, { kind: 'budget', budgetId: 'b_pmax', campaigns: ref('20110004'), before: pm, after: pm + 4, reason: 'Its cost per conversion is well under the account’s, and it spends its whole budget most days.', expected: 'about 4 more conversions a month' }),
    chg(id(4), p.id, { kind: 'budget', budgetId: 'b_shared', campaigns: ref('20110005', '20110006'), before: sh, after: sh - 3, reason: 'Display remarketing costs twice the account’s price per conversion, and Shopping has too little data to deserve more. They share one budget.', expected: 'saves about 90 a month' }),
  );
  const delta = changes.reduce((a, c) => (c.kind === 'pause' ? a - comp : c.kind === 'budget' ? a + (c.after! - c.before!) : a), 0);
  Object.assign(p, {
    status: 'done', finishedAt: new Date().toISOString(), steps: stepsAt(Date.parse(p.createdAt) + QUEUE_MS, STEPS.length), month: mo, dailyAfter: mo.daily + delta,
    summary: `At today’s daily budgets the month would end at about **${money(mo.projected)}**, over the budget of ${money(settings.monthlyBudget ?? 0)}. Reduce first, then move money to where it converts:\n\n- **Competitors** spends without converting: pause it.\n- **Generic – lamps** and **Performance Max** convert at a good price and are held back by budget: raise them.\n- Display remarketing and Shopping share a budget that is more than they use: lower it.\n\nApply the pause first; the increases only fit in the budget after it.`,
    inputTokens: 64_200, outputTokens: 2_450, costUsd: 0.34, changes,
  } satisfies Partial<AdsPlan>);
}

/** A running plan moves on with the clock: queued, then running with steps appearing, then done. */
function advance(s: State, pid: string): boolean {
  let changed = false;
  for (const p of s.plans) {
    if (p.status !== 'queued' && p.status !== 'running') continue;
    const t = Date.now() - Date.parse(p.createdAt);
    if (t >= PLAN_MS) { finishPlan(s, p, s.settings[pid] ?? noSettings()); changed = true; continue; }
    if (t >= QUEUE_MS) {
      const n = Math.min(STEPS.length - 1, Math.floor(((t - QUEUE_MS) / (PLAN_MS - QUEUE_MS)) * STEPS.length));
      Object.assign(p, { status: 'running', startedAt: p.startedAt ?? new Date(Date.parse(p.createdAt) + QUEUE_MS).toISOString(), steps: stepsAt(Date.parse(p.createdAt) + QUEUE_MS, n) });
      changed = true;
    }
  }
  return changed;
}

function changeOf(s: State, id: string): { plan: AdsPlan; c: AdsChange } {
  for (const plan of s.plans) { const c = plan.changes.find((x) => x.id === id); if (c) return { plan, c }; }
  throw new AdsMockError(404, 'Change not found');
}
function projectedWith(s: State, budget: number | null, extra: number): number {
  const m = monthOf(s, budget, 1);
  return m.spent + (m.daily + extra) * m.daysLeft;
}
function applyChange(s: State, pid: string, c: AdsChange, email: string) {
  if (c.status !== 'proposed' && c.status !== 'failed') throw new AdsMockError(409, 'This change was already decided');
  const fail = (m: string): never => { throw new AdsMockError(409, m); };
  const budget = (s.settings[pid] ?? noSettings()).monthlyBudget;
  if (c.kind === 'budget') {
    const now = s.budgets[c.budgetId!];
    if (now !== c.before) fail(`The daily budget changed in Google Ads since the plan was made (it is ${money(now)} now, the plan started from ${money(c.before!)}). Make a new plan.`);
    const extra = c.after! - c.before!;
    if (extra > 0 && budget != null && projectedWith(s, budget, extra) > budget) {
      fail(`Applying this would take the month to about ${money(projectedWith(s, budget, extra))}, over the monthly budget of ${money(budget)}. Apply the reductions first.`);
    }
    s.budgets[c.budgetId!] = c.after!;
  } else {
    const want = c.kind === 'pause' ? 'ENABLED' : 'PAUSED';
    if (c.campaigns.some((x) => s.status[x.id] !== want)) fail(`${c.campaigns[0].name} is ${want === 'ENABLED' ? 'already paused' : 'already enabled'} in Google Ads. Make a new plan.`);
    if (c.kind === 'enable' && budget != null && projectedWith(s, budget, s.budgets[camp(c.campaigns[0].id).budgetId]) > budget) fail('Enabling it would take the month over the monthly budget.');
    for (const x of c.campaigns) s.status[x.id] = c.kind === 'pause' ? 'PAUSED' : 'ENABLED';
  }
  Object.assign(c, { status: 'applied', error: null, appliedBy: email, appliedAt: new Date().toISOString(), undoneAt: null });
}
function undoChange(s: State, c: AdsChange) {
  if (c.status !== 'applied') throw new AdsMockError(409, 'Only an applied change can be undone');
  if (c.kind === 'budget') s.budgets[c.budgetId!] = c.before!;
  else for (const x of c.campaigns) s.status[x.id] = c.kind === 'pause' ? 'ENABLED' : 'PAUSED';
  Object.assign(c, { status: 'undone', undoneAt: new Date().toISOString() });
}

// ---------------------------------------------------------------- routes

const noAds = () => new URLSearchParams(location.search).has('mock_noads');

/** /api/projects/{pid}/google-ads[/…]; `rest` is what follows `google-ads` in the path. */
export function adsApi(method: string, pid: string, rest: string[], url: URL, body: unknown, email: string, owner: boolean, admin: boolean, _goals: Goal[]): unknown {
  const s = load(email);
  if (advance(s, pid)) save(s);
  const conn = s.conns[pid];
  const settings = s.settings[pid] ?? noSettings();
  const setup = (): AdsSetup => ({ googleApp: !noAds(), developerToken: s.developerToken, canManage: owner, admin, connection: s.conns[pid] ?? null, settings: s.settings[pid] ?? noSettings() });
  const needOwner = () => { if (!owner) throw new AdsMockError(403, 'Only project owners can do that'); };
  const [what, id, action] = rest;

  if (!what) {
    if (method === 'GET') return setup();
    needOwner();
    if (method === 'DELETE') { delete s.conns[pid]; save(s); return { ok: true }; }
    if (method === 'PATCH') {
      if (!conn) throw new AdsMockError(409, 'Google Ads isn’t connected');
      const b = (body ?? {}) as { customerId?: string; loginCustomerId?: string | null };
      const a = ACCOUNTS.find((x) => x.customerId === b.customerId);
      if (!a) throw new AdsMockError(400, `${conn.account} can’t reach that Google Ads account`);
      s.conns[pid] = { ...connOf(a, conn.account), connectedBy: conn.connectedBy, connectedAt: conn.connectedAt };
      save(s); return setup();
    }
  }
  if (what === 'report') {
    if (!conn?.customerId) throw new AdsMockError(409, 'Google Ads isn’t connected');
    const now = Date.now();
    return report(s, pid, Date.parse(url.searchParams.get('from') ?? '') || now - 30 * DAY, Date.parse(url.searchParams.get('to') ?? '') || now);
  }
  if (what === 'plans' && method === 'GET') {
    const mine = pid === 'prj_demo' ? s.plans : [];
    if (!id) return mine.slice(0, 30);
    const p = mine.find((x) => x.id === id);
    if (!p) throw new AdsMockError(404, 'Plan not found');
    return p;
  }
  if (what === 'plans' && method === 'POST') {
    if (!id) {
      if (!conn?.customerId) throw new AdsMockError(409, 'Connect a Google Ads account first');
      if (settings.monthlyBudget == null) throw new AdsMockError(409, 'Set a monthly budget on the Setup tab first');
      if (s.plans.some((p) => p.status === 'queued' || p.status === 'running')) throw new AdsMockError(409, 'A plan is already being made');
      const p = seedPlan(`plan_${Date.now().toString(36)}`, 0, {
        status: 'queued', createdAt: new Date().toISOString(), startedAt: null, finishedAt: null, currency: conn.currency, monthlyBudget: settings.monthlyBudget,
      });
      s.plans.unshift(p); save(s); return p;
    }
    if (action === 'cancel') {
      const p = s.plans.find((x) => x.id === id);
      if (!p) throw new AdsMockError(404, 'Plan not found');
      if (p.status === 'queued' || p.status === 'running') Object.assign(p, { status: 'cancelled', finishedAt: new Date().toISOString(), error: 'Cancelled by ' + email });
      save(s); return p;
    }
  }
  if (what === 'changes' && method === 'POST' && id) {
    needOwner();
    const { c } = changeOf(s, id);
    try {
      if (action === 'apply') applyChange(s, pid, c, email);
      else if (action === 'undo') undoChange(s, c);
      else if (action === 'dismiss') { if (c.status !== 'proposed') throw new AdsMockError(409, 'Only a proposed change can be dismissed'); c.status = 'dismissed'; }
      else throw new AdsMockError(404, 'Not found');
    } finally { save(s); }
    return c;
  }
  needOwner();
  if (what === 'install-url') {
    // pretend Google said yes: back on the page, signed in, still to pick the account
    s.conns[pid] = { account: email, customerId: null, loginCustomerId: null, accountName: null, currency: null, timeZone: null, testAccount: false, connectedBy: email, connectedAt: new Date().toISOString(), error: null };
    save(s);
    return { url: `${location.pathname}${location.search}#/p/${pid}/google-ads?tab=setup&googleads=connected` };
  }
  if (what === 'accounts') {
    if (!conn) throw new AdsMockError(409, 'Google Ads isn’t connected');
    return ACCOUNTS;
  }
  if (what === 'settings' && method === 'PATCH') {
    if (!conn) throw new AdsMockError(409, 'Google Ads isn’t connected');
    const b = (body ?? {}) as Partial<AdsSettingsInput>;
    if (b.monthlyBudget != null && (typeof b.monthlyBudget !== 'number' || !(b.monthlyBudget >= 0) || b.monthlyBudget > 1e9)) throw new AdsMockError(400, 'The monthly budget has to be a positive number');
    if ((b.instructions ?? '').length > 2000) throw new AdsMockError(400, 'Instructions are at most 2000 characters');
    s.settings[pid] = {
      monthlyBudget: b.monthlyBudget ?? null, goalIds: Array.isArray(b.goalIds) ? b.goalIds : [], instructions: b.instructions ?? '', updatedBy: email, updatedAt: new Date().toISOString(),
    };
    save(s); return setup();
  }
  if (what === 'tagging' && method === 'POST') {
    if (!conn?.customerId) throw new AdsMockError(409, 'Google Ads isn’t connected');
    s.suffix[pid] = SUFFIX; save(s); return setup();
  }
  throw new AdsMockError(405, 'Method not allowed');
}

/** /api/install/google-ads (admins) */
export function adsAppApi(method: string, body: unknown, admin: boolean): AdsAppSettings {
  if (!admin) throw new AdsMockError(403, 'Only admins can do that');
  const s = load('demo@wgo.dev');
  if (method === 'PUT') {
    const t = String((body as { developerToken?: string })?.developerToken ?? '').trim();
    if (!/^[\w-]{16,32}$/.test(t)) throw new AdsMockError(400, 'That doesn’t look like a Google Ads developer token (about 22 letters and digits)');
    s.developerToken = true; save(s);
  }
  if (method === 'DELETE') { s.developerToken = false; save(s); }
  return { developerTokenSet: s.developerToken, googleApp: !noAds() };
}
