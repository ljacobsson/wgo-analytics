import type { AdsCampaign, AdsDay, AdsMonth, AdsReport, AdsVerdict, Goal } from '../../contract';
import { parseRange } from '../analytics';
import { filterSql, flaggedSql } from '../filters';
import { wilson } from '../funnel';
import { listGoals } from '../goals';
import { projectRetention } from '../retention';
import { rawQuery } from '../store/duck';
import { firstDay } from '../store/maintain';
import { suppressedSql } from '../suppressions';
import { gaqlDate, num, numOrNull, toMoney } from './api';
import { cached } from './cache';
import { connectedAccount, getSettings, setsCampaign, withAds, type ConnRow } from './connection';

/**
 * "Which campaigns work": Google Ads' numbers per campaign next to the WGO goals the visitors of each campaign
 * reached, and a verdict per campaign. Days and months are the Ads account's (its time zone), as Google Ads counts.
 *
 * Visits are matched to a campaign by the landing pageview's utm_campaign: the campaign's id (what the tagging
 * WGO offers adds, {campaignid}) or its name. A conversion (a session reaching one of the plan's goals) counts for
 * the visitor's last Google Ads visit in the 7 days before it. Raw events are kept for the project's retention, so
 * WGO's side covers only the days from `visitsFrom`; cost per WGO conversion uses the cost of those days only.
 */

const DAY_MS = 86_400_000;
export const LOOKBACK_DAYS = 7;

// ---------------------------------------------------------------- days in the account's time zone

const fmts = new Map<string, Intl.DateTimeFormat>();
export function dayIn(tz: string, ms: number): string {
  let f = fmts.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    } catch {
      f = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
    }
    fmts.set(tz, f);
  }
  return f.format(ms);
}
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The calendar month of `today` (YYYY-MM-DD). */
export function monthOf(today: string): { month: string; start: string; daysInMonth: number; daysLeft: number } {
  const [y, m, d] = today.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { month: today.slice(0, 7), start: `${today.slice(0, 7)}-01`, daysInMonth, daysLeft: daysInMonth - d + 1 };
}

// ---------------------------------------------------------------- Google Ads' side

export interface CampaignInfo {
  id: string; name: string; status: string; channel: string; bidding: string; suffix: string | null;
  budget: { id: string; daily: number; shared: boolean; campaigns: number } | null;
}
export interface CampaignMetrics { cost: number; impressions: number; clicks: number; conversions: number; conversionValue: number; impressionShare: number | null; lostToBudget: number | null; lostToRank: number | null }
export interface CampaignDay { id: string; day: string; cost: number; clicks: number; conversions: number }
export interface AdsData { campaigns: CampaignInfo[]; metrics: Map<string, CampaignMetrics>; days: CampaignDay[]; monthSpent: number; suffix: string | null }

type Row = Record<string, Record<string, unknown> | undefined>;

/** Five GAQL queries for one window, cached for 10 minutes. */
export function adsData(c: ConnRow, fromDay: string, toDay: string, monthStart: string, today: string): Promise<AdsData> {
  return cached(c.project_id, `${c.customer_id}|${fromDay}|${toDay}|${today}`, () => withAds(c, async (api, t) => {
    const between = `segments.date BETWEEN ${gaqlDate(fromDay)} AND ${gaqlDate(toDay)}`;
    const [list, metrics, days, month, customer] = await Promise.all([
      api.search<Row>(t, `SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.bidding_strategy_type,
          campaign.final_url_suffix, campaign_budget.id, campaign_budget.amount_micros, campaign_budget.explicitly_shared, campaign_budget.reference_count
        FROM campaign WHERE campaign.status != 'REMOVED'`),
      api.search<Row>(t, `SELECT campaign.id, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value,
          metrics.search_impression_share, metrics.search_budget_lost_impression_share, metrics.search_rank_lost_impression_share
        FROM campaign WHERE campaign.status != 'REMOVED' AND ${between}`),
      api.search<Row>(t, `SELECT campaign.id, segments.date, metrics.cost_micros, metrics.clicks, metrics.conversions
        FROM campaign WHERE ${between}`),
      api.search<Row>(t, `SELECT metrics.cost_micros FROM customer WHERE segments.date BETWEEN ${gaqlDate(monthStart)} AND ${gaqlDate(today)}`),
      api.search<Row>(t, 'SELECT customer.final_url_suffix FROM customer'),
    ]);
    const campaigns: CampaignInfo[] = list.map((r) => {
      const c = r.campaign ?? {}, b = r.campaignBudget;
      return {
        id: String(c.id), name: String(c.name ?? `Campaign ${c.id}`), status: String(c.status ?? 'UNKNOWN'),
        channel: String(c.advertisingChannelType ?? 'UNKNOWN'), bidding: String(c.biddingStrategyType ?? 'UNKNOWN'),
        suffix: (c.finalUrlSuffix as string | undefined) || null,
        budget: b?.id != null && b.amountMicros != null
          ? { id: String(b.id), daily: toMoney(b.amountMicros), shared: !!b.explicitlyShared, campaigns: num(b.referenceCount) || 1 }
          : null,
      };
    });
    const m = new Map<string, CampaignMetrics>();
    for (const r of metrics) {
      const x = r.metrics ?? {};
      m.set(String(r.campaign?.id), {
        cost: toMoney(x.costMicros), impressions: num(x.impressions), clicks: num(x.clicks), conversions: num(x.conversions),
        conversionValue: num(x.conversionsValue), impressionShare: numOrNull(x.searchImpressionShare),
        lostToBudget: numOrNull(x.searchBudgetLostImpressionShare), lostToRank: numOrNull(x.searchRankLostImpressionShare),
      });
    }
    return {
      campaigns, metrics: m,
      days: days.map((r) => ({ id: String(r.campaign?.id), day: String(r.segments?.date), cost: toMoney(r.metrics?.costMicros), clicks: num(r.metrics?.clicks), conversions: num(r.metrics?.conversions) })),
      monthSpent: month.reduce((a, r) => a + toMoney(r.metrics?.costMicros), 0),
      suffix: (customer[0]?.customer?.finalUrlSuffix as string | undefined) || null,
    };
  }));
}

// ---------------------------------------------------------------- WGO's side

/** utm_source / utm_medium values that mean a Google Ads click (a gclid alone is stored as google / cpc). */
export const AD_SOURCES = ['google', 'adwords', 'googleads', 'google_ads', 'google-ads'];
export const AD_MEDIUMS = ['cpc', 'ppc', 'paid', 'paidsearch', 'paid_search', 'paid-search', 'sem'];

export interface AttributionRow { k: 'v' | 'c'; camp: string; h: number; n: number }

/**
 * Google Ads visits ('v': sessions whose landing pageview carries a Google Ads utm_source/medium) started in
 * [countFrom, to), and conversions ('c': sessions in [countFrom, to) that reached a goal, credited to the visitor's
 * last Google Ads visit in the LOOKBACK_DAYS before), per campaign key (lower-cased utm_campaign, '' without one)
 * and hour.
 */
export async function attribution(pid: string, countFrom: Date, to: Date, goals: Goal[]): Promise<AttributionRow[]> {
  const from = new Date(countFrom.getTime() - LOOKBACK_DAYS * DAY_MS);
  const params: unknown[] = [pid, from, to, countFrom];
  const hit = goals.length ? `COALESCE((${goals.map((g) => `(${filterSql(g.filters, 'events', params).slice(' AND '.length)})`).join(' OR ')}), false)` : 'false';
  const list = (xs: string[]) => xs.map((x) => `'${x}'`).join(', ');
  const S = await suppressedSql(pid, params);
  const F = flaggedSql({});
  const rows = await rawQuery<AttributionRow>(pid, { from, to },
    `WITH ev AS (
       SELECT session_id, COALESCE(anon_id, session_id) AS who, ts, type, utm_source, utm_medium, utm_campaign, ${hit} AS hit
         FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND session_id IS NOT NULL${F}${S}),
     s AS (
       SELECT session_id, any_value(who) AS who, min(ts) AS first,
              (array_agg(utm_source ORDER BY ts) FILTER (WHERE type = 'pageview'))[1] AS src,
              (array_agg(utm_medium ORDER BY ts) FILTER (WHERE type = 'pageview'))[1] AS med,
              (array_agg(utm_campaign ORDER BY ts) FILTER (WHERE type = 'pageview'))[1] AS camp,
              min(ts) FILTER (WHERE hit) AS conv_at
         FROM ev GROUP BY session_id),
     ad AS (
       SELECT session_id, who, first, lower(trim(COALESCE(camp, ''))) AS camp FROM s
        WHERE lower(COALESCE(src, '')) IN (${list(AD_SOURCES)}) AND lower(COALESCE(med, '')) IN (${list(AD_MEDIUMS)})),
     att AS (
       SELECT s.session_id, arg_max(ad.camp, ad.first) AS camp, min(s.conv_at) AS converted
         FROM s JOIN ad ON ad.who = s.who AND ad.first <= s.conv_at AND ad.first > s.conv_at - INTERVAL ${LOOKBACK_DAYS} DAY
        WHERE s.conv_at IS NOT NULL AND s.conv_at >= $4
        GROUP BY s.session_id)
     SELECT 'v' AS k, camp, (floor(extract(epoch from first) / 3600))::BIGINT AS h, count(*)::int AS n FROM ad WHERE first >= $4 GROUP BY 2, 3
     UNION ALL
     SELECT 'c' AS k, camp, (floor(extract(epoch from converted) / 3600))::BIGINT AS h, count(*)::int AS n FROM att GROUP BY 2, 3`,
    params,
  );
  return rows.map((r) => ({ k: r.k, camp: r.camp ?? '', h: Number(r.h), n: Number(r.n) }));
}

/** Which campaign a visit's utm_campaign names: its id, or its name (case and surrounding spaces ignored). */
export function campaignMatcher(campaigns: Array<{ id: string; name: string }>): (key: string) => string | null {
  const byKey = new Map<string, string>();
  for (const c of campaigns) byKey.set(c.name.trim().toLowerCase(), c.id);
  for (const c of campaigns) byKey.set(c.id, c.id); // an id wins over a campaign named like another's id
  return (key) => (key ? byKey.get(key) ?? null : null);
}

// ---------------------------------------------------------------- verdicts

export const MIN_CLICKS = 30; // fewer clicks and conversions than this says too little to judge
export const MIN_CONVERSIONS = 3;
export const WEAK_RATIO = 1.5; // cost per conversion above this × the account's
export const NO_CONV_RATIO = 2; // spend without a conversion: this × the account's cost per conversion
export const LIMITED_SHARE = 0.1; // impression share lost to budget

export function money(n: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency, maximumFractionDigits: n >= 100 ? 0 : 2 }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
}

export interface JudgeInput { status: string; cost: number; clicks: number; conversions: number; lostToBudget: number | null }

/** One campaign against the account's cost per conversion (null: the account has no conversions in the window). */
export function judge(c: JudgeInput, accountCpa: number | null, currency: string, what = 'conversions'): { verdict: AdsVerdict; reason: string } {
  const m = (n: number) => money(n, currency);
  if (c.cost <= 0) return { verdict: 'little_data', reason: c.status === 'PAUSED' ? 'Paused, no spend in this range.' : 'No spend in this range.' };
  if (accountCpa == null) {
    return c.clicks >= MIN_CLICKS * 3
      ? { verdict: 'not_converting', reason: `${m(c.cost)} spent and ${c.clicks} clicks without ${what}, and the account has none either: check that ${what === 'conversions' ? 'conversion tracking' : 'the goals'} work.` }
      : { verdict: 'little_data', reason: `No ${what} in the account in this range to compare with.` };
  }
  if (c.conversions === 0) {
    return c.cost >= NO_CONV_RATIO * accountCpa
      ? { verdict: 'not_converting', reason: `${m(c.cost)} spent without ${what}: ${NO_CONV_RATIO}× the account's ${m(accountCpa)} per conversion.` }
      : { verdict: 'little_data', reason: `No ${what} yet after ${m(c.cost)}; it takes about ${m(NO_CONV_RATIO * accountCpa)} to tell.` };
  }
  const cpa = c.cost / c.conversions;
  if (c.conversions < MIN_CONVERSIONS && c.clicks < MIN_CLICKS) {
    return { verdict: 'little_data', reason: `Only ${c.clicks} clicks and ${fmtConv(c.conversions)} ${what} so far (${m(cpa)} each).` };
  }
  if (cpa > WEAK_RATIO * accountCpa) {
    return { verdict: 'weak', reason: `${m(cpa)} per conversion, ${(cpa / accountCpa).toFixed(1)}× the account's ${m(accountCpa)}.` };
  }
  if ((c.lostToBudget ?? 0) >= LIMITED_SHARE) {
    return { verdict: 'limited', reason: `${m(cpa)} per conversion (account ${m(accountCpa)}), but its budget keeps it out of ${Math.round((c.lostToBudget ?? 0) * 100)}% of the searches it could show in.` };
  }
  return { verdict: 'working', reason: `${m(cpa)} per conversion, against ${m(accountCpa)} for the account.` };
}
const fmtConv = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

// ---------------------------------------------------------------- the report

export interface Window { fromDay: string; toDay: string }

/**
 * The days of a request's range in the account's time zone (`?from&to`, or `?range`; default the last 30 days).
 * Exported for the plan run, which always looks at the last 30 days.
 */
export function windowOf(tz: string, p: Record<string, string | undefined>, now = Date.now()): Window {
  if (!p.from && !p.to && !p.range) {
    const today = dayIn(tz, now);
    return { fromDay: addDays(today, -29), toDay: today };
  }
  const r = parseRange(p);
  const fromDay = dayIn(tz, r.from.getTime());
  const toDay = dayIn(tz, Math.min(r.to.getTime(), now) - 1);
  return { fromDay, toDay: toDay < fromDay ? fromDay : toDay };
}

/** Milliseconds of a day's midnight in `tz` (to within an hour across a DST change, which is fine for counting). */
function midnight(tz: string, day: string): number {
  const guess = Date.parse(`${day}T00:00:00Z`);
  // the offset at that moment: what tz's clock says, minus UTC
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(guess).reduce<Record<string, string>>((a, x) => ({ ...a, [x.type]: x.value }), {});
  const local = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return guess - (local - guess);
}

export interface Loaded { report: AdsReport; data: AdsData; goals: Goal[] }

/** GET /google-ads/report, and the plan's snapshot. */
export async function loadReport(pid: string, p: Record<string, string | undefined>, now = Date.now()): Promise<Loaded> {
  const c = await connectedAccount(pid);
  const tz = c.time_zone || 'UTC';
  const currency = c.currency || 'USD';
  const w = windowOf(tz, p, now);
  const today = dayIn(tz, now);
  const mo = monthOf(today);
  const [settings, allGoals, retention, first] = await Promise.all([getSettings(pid), listGoals(pid), projectRetention(pid), firstDay('events', pid)]);
  const goals = settings.goalIds.length ? allGoals.filter((g) => settings.goalIds.includes(g.id)) : allGoals;

  // the first whole day of stored raw events, in the account's time zone
  const rawStart = Math.max(now - retention * DAY_MS, first ? Date.parse(`${first}T00:00:00Z`) : now);
  let visitsFrom: string | null = dayIn(tz, rawStart);
  if (midnight(tz, visitsFrom) < rawStart) visitsFrom = addDays(visitsFrom, 1);
  if (visitsFrom > w.toDay) visitsFrom = null;
  const countFromDay = visitsFrom && visitsFrom > w.fromDay ? visitsFrom : w.fromDay;

  const [data, att] = await Promise.all([
    adsData(c, w.fromDay, w.toDay, mo.start, today),
    visitsFrom ? attribution(pid, new Date(midnight(tz, countFromDay)), new Date(Math.min(now, midnight(tz, addDays(w.toDay, 1)))), goals) : Promise.resolve([]),
  ]);
  const report = assemble({ data, att, goals, tz, currency, w, visitsFrom: visitsFrom ? countFromDay : null, monthlyBudget: settings.monthlyBudget, today });
  return { report, data, goals };
}

export async function report(pid: string, p: Record<string, string | undefined>): Promise<AdsReport> {
  return (await loadReport(pid, p)).report;
}

interface AssembleInput {
  data: AdsData; att: AttributionRow[]; goals: Goal[]; tz: string; currency: string; w: Window;
  visitsFrom: string | null; monthlyBudget: number | null; today: string;
}

/** Everything that isn't I/O: matching, sums, verdicts (unit tested). */
export function assemble(x: AssembleInput): AdsReport {
  const { data, att, tz, currency, w, visitsFrom } = x;
  const match = campaignMatcher(data.campaigns);

  // WGO's visits and conversions per campaign and per day
  const visits = new Map<string, number>(), conv = new Map<string, number>();
  const dayVisits = new Map<string, number>(), dayConv = new Map<string, number>();
  let adVisits = 0, matched = 0;
  for (const r of att) {
    const id = match(r.camp);
    const day = dayIn(tz, r.h * 3_600_000);
    if (r.k === 'v') {
      adVisits += r.n;
      if (id) { matched += r.n; visits.set(id, (visits.get(id) ?? 0) + r.n); }
      dayVisits.set(day, (dayVisits.get(day) ?? 0) + r.n);
    } else {
      if (id) conv.set(id, (conv.get(id) ?? 0) + r.n);
      dayConv.set(day, (dayConv.get(day) ?? 0) + r.n);
    }
  }

  // cost on the days WGO covers, for cost per WGO conversion
  const coveredCost = new Map<string, number>();
  if (visitsFrom) for (const d of data.days) if (d.day >= visitsFrom) coveredCost.set(d.id, (coveredCost.get(d.id) ?? 0) + d.cost);

  const judgedBy: 'wgo' | 'google' = x.goals.length && visitsFrom && matched > 0 && matched >= 0.3 * adVisits ? 'wgo' : 'google';
  const ZERO: CampaignMetrics = { cost: 0, impressions: 0, clicks: 0, conversions: 0, conversionValue: 0, impressionShare: null, lostToBudget: null, lostToRank: null };
  const rows = data.campaigns.map((c) => ({ c, m: data.metrics.get(c.id) ?? ZERO, v: visits.get(c.id) ?? 0, g: conv.get(c.id) ?? 0 }));

  // the account's cost per conversion: WGO's over the campaigns WGO sees visits of, Google's over all
  const seen = rows.filter((r) => r.v > 0);
  const wgoConv = seen.reduce((a, r) => a + r.g, 0);
  const wgoCpa = wgoConv ? seen.reduce((a, r) => a + (coveredCost.get(r.c.id) ?? 0), 0) / wgoConv : null;
  const gConv = rows.reduce((a, r) => a + r.m.conversions, 0);
  const googleCpa = gConv ? rows.reduce((a, r) => a + r.m.cost, 0) / gConv : null;

  const campaigns: AdsCampaign[] = rows.map(({ c, m, v, g }) => {
    // WGO's numbers when it sees this campaign's visits; Google's for a campaign it can't match (untagged)
    const byWgo = judgedBy === 'wgo' && v > 0;
    const j = byWgo
      ? judge({ status: c.status, cost: coveredCost.get(c.id) ?? 0, clicks: m.clicks, conversions: g, lostToBudget: m.lostToBudget }, wgoCpa, currency, 'goal conversions')
      : judge({ status: c.status, cost: m.cost, clicks: m.clicks, conversions: m.conversions, lostToBudget: m.lostToBudget }, googleCpa, currency);
    const reason = judgedBy === 'wgo' && !byWgo && m.clicks > 0 ? `${j.reason} (Google Ads' conversions: WGO saw no visits tagged with this campaign.)` : j.reason;
    const usedConv = byWgo ? g : m.conversions, usedCost = byWgo ? coveredCost.get(c.id) ?? 0 : m.cost;
    const [lo, hi] = v ? wilson(g, v) : [null, null];
    return {
      id: c.id, name: c.name, status: c.status, channel: c.channel, bidding: c.bidding, budget: c.budget,
      cost: m.cost, impressions: m.impressions, clicks: m.clicks, conversions: m.conversions, conversionValue: m.conversionValue,
      visits: v, goalConversions: g, rate: v ? g / v : null, rateLow: lo, rateHigh: hi,
      costPerConversion: usedConv ? usedCost / usedConv : null, roas: m.cost ? m.conversionValue / m.cost : null,
      impressionShare: m.impressionShare, lostToBudget: m.lostToBudget, lostToRank: m.lostToRank,
      verdict: j.verdict, reason,
    };
  }).sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));

  // per day
  const perDay = new Map<string, { cost: number; clicks: number; conversions: number }>();
  for (const d of data.days) {
    const t = perDay.get(d.day) ?? { cost: 0, clicks: 0, conversions: 0 };
    t.cost += d.cost; t.clicks += d.clicks; t.conversions += d.conversions;
    perDay.set(d.day, t);
  }
  const series: AdsDay[] = [];
  for (let day = w.fromDay; day <= w.toDay && series.length < 400; day = addDays(day, 1)) {
    const t = perDay.get(day);
    const covered = !!visitsFrom && day >= visitsFrom && day <= x.today;
    series.push({ day, cost: t?.cost ?? 0, clicks: t?.clicks ?? 0, conversions: t?.conversions ?? 0,
      visits: covered ? dayVisits.get(day) ?? 0 : null, goalConversions: covered ? dayConv.get(day) ?? 0 : null });
  }

  const sum = (k: 'cost' | 'impressions' | 'clicks' | 'conversions' | 'conversionValue' | 'visits' | 'goalConversions') => campaigns.reduce((a, c) => a + c[k], 0);
  const totals = {
    cost: sum('cost'), impressions: sum('impressions'), clicks: sum('clicks'), conversions: sum('conversions'), conversionValue: sum('conversionValue'),
    visits: sum('visits'), goalConversions: sum('goalConversions'),
    costPerConversion: judgedBy === 'wgo' ? wgoCpa : googleCpa,
  };

  const enabled = data.campaigns.filter((c) => c.status === 'ENABLED');
  return {
    from: w.fromDay, to: w.toDay, currency, judgedBy, goals: x.goals.map((g) => ({ id: g.id, name: g.name })), visitsFrom, totals,
    campaigns, series,
    month: month(data, enabled, x.monthlyBudget, x.today),
    attribution: { adVisits, matched },
    tagging: {
      suffix: data.suffix, tagged: setsCampaign(data.suffix) && !overriding(enabled).length,
      overriding: overriding(enabled),
    },
  };
}

/** Enabled campaigns whose own final URL suffix (which replaces the account's) doesn't set utm_campaign. */
function overriding(enabled: CampaignInfo[]): string[] {
  return enabled.filter((c) => c.suffix && !setsCampaign(c.suffix)).map((c) => c.name);
}

/** The daily budgets of the enabled campaigns, a shared budget once. */
export interface Budgeted { status: string; budget: { id: string; daily: number } | null }
export function dailyTotal(campaigns: Budgeted[]): number {
  const seen = new Map<string, number>();
  for (const c of campaigns) if (c.status === 'ENABLED' && c.budget) seen.set(c.budget.id, c.budget.daily);
  return [...seen.values()].reduce((a, b) => a + b, 0);
}

export function month(data: Pick<AdsData, 'monthSpent'>, campaigns: Budgeted[], budget: number | null, today: string): AdsMonth {
  const mo = monthOf(today);
  const daily = dailyTotal(campaigns);
  return {
    month: mo.month, spent: round2(data.monthSpent), budget, daysLeft: mo.daysLeft, daysInMonth: mo.daysInMonth,
    daily: round2(daily), projected: round2(data.monthSpent + daily * mo.daysLeft),
  };
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
