import {
  SUMMARY_SECTIONS, type SummaryBarChart, type SummaryChart, type SummaryConfig, type SummaryKpi, type SummaryLineChart, type SummaryMetricDef,
  type SummaryReport, type SummarySection, type SummarySectionConfig, type SummarySectionDef, type SummarySectionId, type SummaryUnit,
} from '../../contract';
import * as A from '../analytics';
import { aiTraffic } from '../aiTraffic';
import { competitors as aiCompetitors, visibility } from '../aiSearch/metrics';
import { query } from '../db';
import { conversions, listGoals } from '../goals';
import { report as adsReport } from '../googleAds/report';
import { HttpError } from '../http';
import { projectRetention } from '../retention';
import { report as searchReport } from '../searchConsole';
import { rawQuery } from '../store/duck';
import { summary as uptimeSummary } from '../uptime';
import { highlights, sectionBullets } from './bullets';
import { competitorsSection } from './competitors';
import { customItems } from './custom';
import { NotConnected } from './errors';
import { changeOf, kpi, vitalRating, type KpiInput } from './trend';
import { localDays, summaryWindows, toPeriod, type Windows } from './window';

/**
 * Builds an executive summary report: each chosen section asks its source (the same functions the dashboard pages
 * use) for the period and for the previous one, and turns the two into KPIs, charts and bullets. Sections run in
 * parallel and fail on their own: a Google Ads outage leaves the other sections in the report.
 */

const DAY_MS = 86_400_000;
const TOP_ROWS = 10;

interface Win { from: Date; to: Date }
interface Ctx {
  pid: string;
  tz: string;
  now: number;
  W: Win; // the period
  P: Win; // the previous period
  rawStart: number; // where the project's raw events start
  rawDays: number;
  memo: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
}
interface Wanted { metrics: string[]; charts: string[]; goalId?: string }
interface Built { status?: SummarySection['status']; note?: string | null; kpis: Record<string, KpiInput>; charts: Record<string, SummaryChart | null>; brief?: SummarySection['brief'] | null }
type Builder = (ctx: Ctx, want: Wanted) => Promise<Built>;


const qs = (w: Win, extra: Record<string, string | undefined> = {}) => ({ from: w.from.toISOString(), to: w.to.toISOString(), ...extra });
const sum = (xs: Array<number | null | undefined>) => xs.reduce<number>((a, b) => a + (b ?? 0), 0);
const ratio = (a: number | null | undefined, b: number | null | undefined) => (a == null || !b ? null : a / b);
const dateLabel = (t: number, tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short', year: 'numeric' }).format(t);

// ---------------------------------------------------------------- raw retention

/** Raw-only numbers can't compare with a previous period older than the raw events. */
function rawInput(ctx: Ctx, value: number | null, previous: number | null, extra: Partial<KpiInput> = {}): KpiInput {
  if (ctx.W.from.getTime() < ctx.rawStart - RAW_SLACK_MS) {
    const from = dateLabel(Math.min(ctx.rawStart, ctx.W.to.getTime()), ctx.tz);
    return { ...extra, value, previous: null, note: `Counted from ${from}: raw events are kept ${ctx.rawDays} days` };
  }
  if (!rawComparable(ctx)) {
    return { ...extra, value, previous: null, note: `No comparison: raw events are kept ${ctx.rawDays} days, the previous period goes further back` };
  }
  return { ...extra, value, previous };
}
/**
 * A period whose local days start up to this long before the first kept UTC day still compares: time zones east of UTC
 * start their days earlier, and a weekly summary would otherwise never compare with 14 days of raw events. It misses
 * at most these hours of its first day.
 */
const RAW_SLACK_MS = 14 * 3600_000;
const rawComparable = (ctx: Ctx) => ctx.P.from.getTime() >= ctx.rawStart - RAW_SLACK_MS;

// ---------------------------------------------------------------- charts

/** Sums points into the period's local days. */
function daily(starts: number[], points: Array<{ t: number; v: number | null }>): number[] {
  const out = starts.map(() => 0);
  for (const p of points) {
    if (p.v == null) continue;
    let i = starts.length - 1;
    while (i >= 0 && starts[i] > p.t) i--;
    if (i >= 0) out[i] += p.v;
  }
  return out;
}

function lineChart(id: string, title: string, unit: SummaryUnit, t: number[], current: Array<number | null>, previous: Array<number | null> | null, currency?: string): SummaryLineChart {
  const series: SummaryLineChart['series'] = [{ label: 'This period', values: current }];
  if (previous) series.push({ label: 'Previous period', values: t.map((_, i) => previous[i] ?? null), previous: true });
  return { id, title, kind: 'line', unit, t: t.map((x) => new Date(x).toISOString()), series, ...(currency ? { currency } : {}) };
}

/** Daily line of a section's period against its previous one, from per-bucket points. */
function dailyLine(ctx: Ctx, id: string, title: string, unit: SummaryUnit, cur: Array<{ t: number; v: number | null }>, prev: Array<{ t: number; v: number | null }> | null, currency?: string): SummaryLineChart {
  const days = localDays(ctx.W, ctx.tz);
  return lineChart(id, title, unit, days, daily(days, cur), prev ? daily(localDays(ctx.P, ctx.tz), prev) : null, currency);
}

function barChart(id: string, title: string, unit: SummaryUnit, rows: Array<{ label: string; value: number }>, previous: Map<string, number> | null, currency?: string): SummaryBarChart {
  return {
    id, title, kind: 'bars', unit, ...(currency ? { currency } : {}),
    rows: rows.filter((r) => Number.isFinite(r.value)).sort((a, b) => b.value - a.value).slice(0, TOP_ROWS).map((r) => {
      const prev = previous ? previous.get(r.label) ?? 0 : null;
      return { label: r.label, value: r.value, previous: prev, change: changeOf(r.value, prev) };
    }),
  };
}

const byLabel = (rows: Array<{ label: string; value: number }>) => new Map(rows.map((r) => [r.label, r.value]));

// ---------------------------------------------------------------- sections

const traffic: Builder = async (ctx, want) => {
  const [cur, prev] = await Promise.all([A.stats(ctx.pid, qs(ctx.W, { compare: '0' })), A.stats(ctx.pid, qs(ctx.P, { compare: '0' }))]);
  const kpis: Built['kpis'] = {
    visitors: { value: cur.totals.users, previous: prev.totals.users },
    sessions: { value: cur.totals.sessions, previous: prev.totals.sessions },
    pageviews: {
      value: cur.totals.pageviews, previous: prev.totals.pageviews,
      series: daily(localDays(ctx.W, ctx.tz), cur.series.map((p) => ({ t: Date.parse(p.t), v: p.pageview }))),
    },
  };
  if (want.metrics.includes('bounce_rate') || want.metrics.includes('avg_duration')) {
    const [a, b] = await Promise.all([ctx.memo(`ait:${ctx.W.from.getTime()}`, () => aiTraffic(ctx.pid, qs(ctx.W))), rawComparable(ctx) ? aiTraffic(ctx.pid, qs(ctx.P)) : null]);
    kpis.bounce_rate = rawInput(ctx, a.all.bounceRate, b?.all.bounceRate ?? null);
    kpis.avg_duration = rawInput(ctx, a.all.avgDurationMs, b?.all.avgDurationMs ?? null);
  }
  const charts: Built['charts'] = {};
  if (want.charts.includes('daily')) {
    charts.daily = dailyLine(ctx, 'daily', 'Pageviews per day', 'count',
      cur.series.map((p) => ({ t: Date.parse(p.t), v: p.pageview })), prev.series.map((p) => ({ t: Date.parse(p.t), v: p.pageview })));
  }
  if (want.charts.includes('pages')) {
    const [a, b] = await Promise.all([A.pages(ctx.pid, qs(ctx.W, { limit: String(TOP_ROWS) })), A.pages(ctx.pid, qs(ctx.P, { limit: '200' }))]);
    charts.pages = barChart('pages', 'Top pages', 'count', a.map((r) => ({ label: r.path, value: r.views })), byLabel(b.map((r) => ({ label: r.path, value: r.views }))));
  }
  for (const [id, dim, title] of [['referrers', 'referrer', 'Top referrers'], ['countries', 'country', 'Top countries'], ['devices', 'device', 'Devices']] as const) {
    if (!want.charts.includes(id)) continue;
    const [a, b] = await Promise.all([A.breakdown(ctx.pid, qs(ctx.W, { dim })), A.breakdown(ctx.pid, qs(ctx.P, { dim }))]);
    const rows = (x: typeof a) => x.map((r) => ({ label: r.key, value: r.count }));
    charts[id] = barChart(id, `${title} (visits)`, 'count', rows(a), byLabel(rows(b)));
  }
  const status = cur.totals.events || prev.totals.events ? 'ok' : 'no_data';
  return { status, note: status === 'no_data' ? 'No visits recorded in the period' : null, kpis, charts };
};

async function pickGoal(pid: string, goalId?: string) {
  const goals = await listGoals(pid);
  if (!goals.length) throw new NotConnected('No goals are set up. Add one on the Goals page.');
  return goals.find((g) => g.id === goalId) ?? goals[0];
}

const conversionsSection: Builder = async (ctx, want) => {
  const goal = await pickGoal(ctx.pid, want.goalId);
  const comparable = rawComparable(ctx);
  const [cur, prev] = await Promise.all([conversions(ctx.pid, qs(ctx.W)), comparable ? conversions(ctx.pid, qs(ctx.P)) : null]);
  const g = cur.goals.find((x) => x.id === goal.id);
  const pg = prev?.goals.find((x) => x.id === goal.id);
  const kpis: Built['kpis'] = {
    conversions: rawInput(ctx, g?.sessions ?? 0, pg?.sessions ?? null, { label: `Conversions: ${goal.name}`, series: g?.series }),
    conversion_rate: rawInput(ctx, ratio(g?.sessions ?? 0, cur.sessions), prev ? ratio(pg?.sessions ?? 0, prev.sessions) : null),
  };
  const charts: Built['charts'] = {};
  if (want.charts.includes('goals')) {
    const rows = (x: typeof cur | null) => (x?.goals ?? []).map((r) => ({ label: r.name, value: r.sessions }));
    charts.goals = barChart('goals', 'Conversions per goal', 'count', rows(cur), prev ? byLabel(rows(prev)) : null);
  }
  if (want.charts.includes('daily') && g?.series.length) {
    // 24 equal buckets across each period, aligned by position
    const step = (ctx.W.to.getTime() - ctx.W.from.getTime()) / g.series.length;
    const t = g.series.map((_, i) => ctx.W.from.getTime() + i * step);
    charts.daily = lineChart('daily', `Conversions over time: ${goal.name}`, 'count', t, g.series, pg?.series ?? null);
  }
  return { status: cur.sessions || prev?.sessions ? 'ok' : 'no_data', note: cur.sessions ? null : 'No visits recorded in the period', kpis, charts };
};

const seo: Builder = async (ctx, want) => {
  const [has] = await query<{ x: number }>('SELECT 1 AS x FROM search_days WHERE project_id = $1 LIMIT 1', [ctx.pid]);
  if (!has) throw new NotConnected('Google Search Console isn’t connected. Connect it on the Google Search page.');
  const [cur, prev] = await Promise.all([searchReport(ctx.pid, qs(ctx.W)), searchReport(ctx.pid, qs(ctx.P))]);
  const days = [...cur.series].sort((a, b) => a.day.localeCompare(b.day));
  const pdays = [...prev.series].sort((a, b) => a.day.localeCompare(b.day));
  // Search Console lags a day or two: compare the days it has with as many days of the previous period
  const k = days.filter((d) => d.hasSearch).length;
  const curDays = days.filter((d) => d.hasSearch);
  const prevDays = pdays.filter((d) => d.hasSearch).slice(0, k);
  const tot = (ds: typeof days) => {
    const clicks = sum(ds.map((d) => d.clicks)), impressions = sum(ds.map((d) => d.impressions));
    const posWeighted = sum(ds.map((d) => (d.position == null ? 0 : d.position * d.impressions)));
    return { clicks, impressions, ctr: ratio(clicks, impressions), position: impressions ? posWeighted / impressions : null };
  };
  const a = tot(curDays), b = prevDays.length ? tot(prevDays) : null;
  const partial = k > 0 && k < days.length && cur.searchThrough
    ? `Search Console data through ${dateLabel(Date.parse(`${cur.searchThrough}T12:00:00Z`), 'UTC')}, compared with the first ${k} days of the previous period`
    : undefined;
  const visitsCur = days.map((d) => d.visits), visitsPrev = pdays.map((d) => d.visits);
  const kpis: Built['kpis'] = {
    clicks: { value: a.clicks, previous: b?.clicks ?? null, series: curDays.map((d) => d.clicks), note: partial },
    impressions: { value: a.impressions, previous: b?.impressions ?? null, series: curDays.map((d) => d.impressions), note: partial },
    ctr: { value: a.ctr, previous: b?.ctr ?? null, note: partial },
    position: { value: a.position, previous: b?.position ?? null, note: partial },
    visits: visitsCur.some((v) => v == null)
      ? { value: sum(visitsCur), previous: null, note: `Counted from ${cur.visitsFrom ?? 'the first stored day'}: raw events are kept ${ctx.rawDays} days` }
      : { value: sum(visitsCur), previous: visitsPrev.some((v) => v == null) ? null : sum(visitsPrev), note: visitsPrev.some((v) => v == null) ? `No comparison: raw events are kept ${ctx.rawDays} days` : undefined },
  };
  const charts: Built['charts'] = {};
  if (want.charts.includes('daily')) {
    const t = days.map((d) => Date.parse(`${d.day}T12:00:00Z`));
    charts.daily = lineChart('daily', 'Search clicks per day', 'count', t, days.map((d) => (d.hasSearch ? d.clicks : null)), pdays.map((d) => (d.hasSearch ? d.clicks : null)));
  }
  if (want.charts.includes('queries')) {
    const rows = (x: typeof cur) => x.queries.map((q) => ({ label: q.query, value: q.clicks }));
    charts.queries = barChart('queries', 'Top search queries (clicks)', 'count', rows(cur), byLabel(rows(prev)));
  }
  if (want.charts.includes('pages')) {
    const rows = (x: typeof cur) => x.pages.map((p) => ({ label: p.path, value: p.clicks }));
    charts.pages = barChart('pages', 'Top landing pages from Google (clicks)', 'count', rows(cur), byLabel(rows(prev)));
  }
  const status = k ? 'ok' : 'no_data';
  return { status, note: status === 'no_data' ? 'Search Console has no data for the period yet' : partial ?? null, kpis, charts };
};

const aiVisibility: Builder = async (ctx, want) => {
  const [settings] = await query<{ enabled: boolean }>('SELECT enabled FROM ai_search_settings WHERE project_id = $1', [ctx.pid]);
  if (!settings?.enabled) throw new NotConnected('AI search isn’t set up. Turn it on on the AI search page.');
  const [cur, prev] = await Promise.all([visibility(ctx.pid, qs(ctx.W), ctx.now), visibility(ctx.pid, qs(ctx.P), ctx.now)]);
  const few = (n: number) => (n < 5 ? 'Too few answers to give a rate' : undefined);
  const rate = (r: { rate: number | null; denominator: number }, p: { rate: number | null }) => ({ value: r.rate, previous: p.rate, note: r.rate == null ? few(r.denominator) : undefined });
  const kpis: Built['kpis'] = {
    mentioned: { ...rate(cur.mentioned, prev.mentioned), series: cur.series.points.map((p) => (p.responses ? p.mentioned / p.responses : 0)) },
    cited: rate(cur.cited, prev.cited),
    sourced: rate(cur.sourced, prev.sourced),
    recommended: rate(cur.recommended, prev.recommended),
    rank: { value: cur.rank.average, previous: prev.rank.average, note: cur.rank.n ? undefined : 'Never ranked in a numbered list' },
  };
  const charts: Built['charts'] = {};
  if (want.metrics.includes('share_of_voice') || want.charts.includes('competitors')) {
    const [a, b] = await Promise.all([aiCompetitors(ctx.pid, qs(ctx.W), ctx.now), aiCompetitors(ctx.pid, qs(ctx.P), ctx.now)]);
    const brand = (x: typeof a) => x.entities.find((e) => e.brand);
    const others = a.entities.filter((e) => !e.brand).length;
    kpis.share_of_voice = { value: brand(a)?.shareOfVoice ?? null, previous: brand(b)?.shareOfVoice ?? null, note: others ? undefined : 'No competitors set up in AI search' };
    if (want.charts.includes('competitors') && others) {
      const rows = (x: typeof a) => x.entities.filter((e) => e.shareOfVoice != null).map((e) => ({ label: e.name, value: e.shareOfVoice! }));
      charts.competitors = barChart('competitors', 'Share of voice in AI answers', 'percent', rows(a), byLabel(rows(b)));
    }
  }
  const PROVIDERS: Record<string, string> = { openai: 'ChatGPT (OpenAI)', anthropic: 'Claude (Anthropic)', gemini: 'Gemini (Google)' };
  if (want.charts.includes('providers')) {
    const rows = (x: typeof cur) => x.byProvider.filter((p) => p.mentioned.rate != null).map((p) => ({ label: PROVIDERS[p.provider] ?? p.provider, value: p.mentioned.rate! }));
    charts.providers = barChart('providers', 'Mention rate per AI provider', 'percent', rows(cur), byLabel(rows(prev)));
  }
  if (want.charts.includes('topics')) {
    const rows = (x: typeof cur) => x.byTopic.filter((p) => p.mentioned.rate != null).map((p) => ({ label: p.topic ?? 'No topic', value: p.mentioned.rate! }));
    charts.topics = barChart('topics', 'Mention rate per topic', 'percent', rows(cur), byLabel(rows(prev)));
  }
  if (want.charts.includes('daily')) {
    const pts = (x: typeof cur) => x.series.points.map((p) => ({ t: Date.parse(p.t), v: p.responses ? p.mentioned / p.responses : null }));
    const t = cur.series.points.map((p) => Date.parse(p.t));
    charts.daily = lineChart('daily', 'Mention rate over time', 'percent', t, pts(cur).map((p) => p.v), pts(prev).map((p) => p.v));
  }
  const status = cur.responses ? 'ok' : 'no_data';
  return { status, note: status === 'no_data' ? 'No AI answers in the period: checks run on the AI search schedule' : null, kpis, charts };
};

const aiTrafficSection: Builder = async (ctx, want) => {
  const goals = await listGoals(ctx.pid);
  const goalId = goals.find((g) => g.id === want.goalId)?.id ?? goals[0]?.id;
  const comparable = rawComparable(ctx);
  const [cur, prev] = await Promise.all([
    ctx.memo(`ait:${ctx.W.from.getTime()}:${goalId ?? ''}`, () => aiTraffic(ctx.pid, qs(ctx.W, { goalId }))),
    comparable ? aiTraffic(ctx.pid, qs(ctx.P, { goalId })) : null,
  ]);
  const bucket = (x: typeof cur) => x.series.map((p) => ({ t: Date.parse(p.t), v: sum(Object.values(p.sessions)) }));
  const kpis: Built['kpis'] = {
    sessions: rawInput(ctx, cur.ai.sessions, prev?.ai.sessions ?? null, { series: daily(localDays(ctx.W, ctx.tz), bucket(cur)) }),
    share: rawInput(ctx, ratio(cur.ai.sessions, cur.all.sessions), prev ? ratio(prev.ai.sessions, prev.all.sessions) : null),
    conversions: goalId ? rawInput(ctx, cur.ai.conversions, prev?.ai.conversions ?? null) : { value: null, previous: null, note: 'No goals are set up' },
    bounce_rate: rawInput(ctx, cur.ai.bounceRate, prev?.ai.bounceRate ?? null),
  };
  const charts: Built['charts'] = {};
  if (want.charts.includes('sources')) {
    const rows = (x: typeof cur) => x.sources.map((s) => ({ label: s.label, value: s.sessions }));
    charts.sources = barChart('sources', 'Visits per AI assistant', 'count', rows(cur), prev ? byLabel(rows(prev)) : null);
  }
  if (want.charts.includes('daily')) charts.daily = dailyLine(ctx, 'daily', 'AI-referred visits per day', 'count', bucket(cur), prev ? bucket(prev) : null);
  if (want.charts.includes('pages')) {
    const rows = (x: typeof cur) => x.landingPages.map((p) => ({ label: p.path, value: p.sessions }));
    charts.pages = barChart('pages', 'Top AI landing pages (visits)', 'count', rows(cur), prev ? byLabel(rows(prev)) : null);
  }
  const status = cur.all.sessions ? 'ok' : 'no_data';
  return { status, note: status === 'no_data' ? 'No visits stored for the period' : null, kpis, charts };
};

const paid: Builder = async (ctx, want) => {
  const [conn] = await query<{ customer_id: string | null }>('SELECT customer_id FROM google_ads_connections WHERE project_id = $1', [ctx.pid]).catch(() => []);
  if (!conn?.customer_id) throw new NotConnected('Google Ads isn’t connected. Connect it on the Google Ads page.');
  const [cur, prev] = await Promise.all([adsReport(ctx.pid, qs(ctx.W)), adsReport(ctx.pid, qs(ctx.P))]);
  const currency = cur.currency;
  const t = cur.totals, p = prev.totals;
  const kpis: Built['kpis'] = {
    cost: { value: t.cost, previous: p.cost, currency, series: cur.series.map((d) => d.cost) },
    clicks: { value: t.clicks, previous: p.clicks },
    conversions: { value: t.conversions, previous: p.conversions },
    cost_per_conversion: { value: t.costPerConversion, previous: p.costPerConversion, currency },
    ctr: { value: ratio(t.clicks, t.impressions), previous: ratio(p.clicks, p.impressions) },
  };
  const charts: Built['charts'] = {};
  if (want.charts.includes('daily')) {
    charts.daily = lineChart('daily', 'Google Ads spend per day', 'money', cur.series.map((d) => Date.parse(`${d.day}T12:00:00Z`)),
      cur.series.map((d) => d.cost), prev.series.map((d) => d.cost), currency);
  }
  if (want.charts.includes('campaigns')) {
    const rows = (x: typeof cur) => x.campaigns.map((c) => ({ label: c.name, value: c.cost }));
    charts.campaigns = barChart('campaigns', 'Top campaigns by spend', 'money', rows(cur), byLabel(rows(prev)), currency);
  }
  const status = t.impressions || p.impressions ? 'ok' : 'no_data';
  return { status, note: status === 'no_data' ? 'No ad impressions in the period' : null, kpis, charts };
};

interface LhRow { page_id: string; perf: number | null; seo: number | null }
async function lighthouseScores(pid: string, w: Win): Promise<LhRow[]> {
  return rawQuery<LhRow>(pid, w,
    `SELECT page_id, avg(performance)::float8 AS perf, avg(seo)::float8 AS seo
       FROM lighthouse WHERE ts >= $1 AND ts < $2 AND form_factor = 'mobile' AND error IS NULL GROUP BY 1`,
    [w.from, w.to]).catch(() => []);
}

const performance: Builder = async (ctx, want) => {
  const comparable = rawComparable(ctx);
  const [cur, prev] = await Promise.all([A.vitals(ctx.pid, qs(ctx.W)), comparable ? A.vitals(ctx.pid, qs(ctx.P)) : null]);
  const vital = (k: 'lcp' | 'inp' | 'cls'): KpiInput => {
    const v = cur.samples ? cur.p75[k] : null;
    const input = rawInput(ctx, v, prev?.samples ? prev.p75[k] : null, { rating: vitalRating(k, v) });
    return v == null ? { ...input, note: 'No Web Vitals from visitors in the period' } : input;
  };
  const kpis: Built['kpis'] = { lcp: vital('lcp'), inp: vital('inp'), cls: vital('cls') };
  const charts: Built['charts'] = {};
  if (want.metrics.includes('lighthouse') || want.metrics.includes('lighthouse_seo') || want.charts.includes('lighthouse')) {
    const [a, b, pages] = await Promise.all([
      lighthouseScores(ctx.pid, ctx.W), lighthouseScores(ctx.pid, ctx.P),
      query<{ id: string; path: string }>('SELECT id, path FROM lighthouse_pages WHERE project_id = $1', [ctx.pid]),
    ]);
    const avg = (rows: LhRow[], k: 'perf' | 'seo') => {
      const xs = rows.map((r) => r[k]).filter((v): v is number => v != null);
      return xs.length ? sum(xs) / xs.length : null;
    };
    const none = a.length ? undefined : 'No Lighthouse audits in the period';
    kpis.lighthouse = { value: avg(a, 'perf'), previous: avg(b, 'perf'), note: none };
    kpis.lighthouse_seo = { value: avg(a, 'seo'), previous: avg(b, 'seo'), note: none };
    if (want.charts.includes('lighthouse') && a.length) {
      const path = new Map(pages.map((p) => [p.id, p.path]));
      const rows = (x: LhRow[]) => x.filter((r) => r.perf != null && path.has(r.page_id)).map((r) => ({ label: path.get(r.page_id)!, value: Math.round(r.perf!) }));
      charts.lighthouse = barChart('lighthouse', 'Lighthouse performance per page (mobile)', 'score', rows(a), byLabel(rows(b)));
    }
  }
  const any = cur.samples || Object.values(kpis).some((k) => k.value != null);
  return { status: any ? 'ok' : 'no_data', note: any ? null : 'No Web Vitals or Lighthouse audits in the period', kpis, charts };
};

async function errorSessions(pid: string, w: Win): Promise<number | null> {
  const [row] = await rawQuery<{ e: number; n: number }>(pid, w,
    `SELECT count(DISTINCT session_id) FILTER (WHERE type = 'error')::int AS e, count(DISTINCT session_id)::int AS n
       FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3`, [pid, w.from, w.to]);
  return row?.n ? row.e / row.n : null;
}

async function uptimeOf(pid: string, w: Win): Promise<{ checks: number; uptime: number | null }> {
  const rows = await uptimeSummary(pid, w);
  const xs = rows.map((r) => r.uptime).filter((v): v is number => v != null);
  return { checks: rows.length, uptime: xs.length ? sum(xs) / xs.length : null };
}

const reliability: Builder = async (ctx, want) => {
  const comparable = rawComparable(ctx);
  const [cur, prev] = await Promise.all([A.stats(ctx.pid, qs(ctx.W, { compare: '0' })), A.stats(ctx.pid, qs(ctx.P, { compare: '0' }))]);
  const kpis: Built['kpis'] = {
    errors: { value: cur.totals.errors, previous: prev.totals.errors, series: daily(localDays(ctx.W, ctx.tz), cur.series.map((p) => ({ t: Date.parse(p.t), v: p.error }))) },
    failed_requests: { value: cur.totals.httpErrors, previous: prev.totals.httpErrors },
  };
  if (want.metrics.includes('error_sessions')) {
    const [a, b] = await Promise.all([errorSessions(ctx.pid, ctx.W), comparable ? errorSessions(ctx.pid, ctx.P) : null]);
    kpis.error_sessions = rawInput(ctx, a, b);
  }
  if (want.metrics.includes('uptime')) {
    const [a, b] = await Promise.all([uptimeOf(ctx.pid, ctx.W), comparable ? uptimeOf(ctx.pid, ctx.P) : null]);
    kpis.uptime = a.checks ? rawInput(ctx, a.uptime, b?.uptime ?? null) : { value: null, previous: null, note: 'No uptime checks set up' };
  }
  const charts: Built['charts'] = {};
  if (want.charts.includes('daily')) {
    charts.daily = dailyLine(ctx, 'daily', 'JavaScript errors per day', 'count',
      cur.series.map((p) => ({ t: Date.parse(p.t), v: p.error })), prev.series.map((p) => ({ t: Date.parse(p.t), v: p.error })));
  }
  if (want.charts.includes('errors')) {
    const [a, b] = await Promise.all([A.errors(ctx.pid, qs(ctx.W, { limit: String(TOP_ROWS) })), comparable ? A.errors(ctx.pid, qs(ctx.P, { limit: '200' })) : null]);
    const rows = (x: typeof a) => x.filter((e) => !e.suppressedBy).map((e) => ({ label: e.message.slice(0, 120), value: e.count }));
    charts.errors = barChart('errors', 'Top JavaScript errors', 'count', rows(a), b ? byLabel(rows(b)) : null);
  }
  return { status: cur.totals.events || prev.totals.events ? 'ok' : 'no_data', note: cur.totals.events ? null : 'No visits recorded in the period', kpis, charts };
};

interface FindingRow { category: string; severity: string; status: string; created_at: Date; status_at: Date | null }
const CATEGORY: Record<string, string> = {
  language: 'Language', seo_geo: 'SEO & GEO', content: 'Content', conversion: 'Conversion', accessibility: 'Accessibility',
  performance: 'Performance', broken: 'Broken things', ai_visibility: 'AI visibility',
};

const siteHealth: Builder = async (ctx, want) => {
  const rows = await query<FindingRow>('SELECT category, severity, status, created_at, status_at FROM site_findings WHERE project_id = $1', [ctx.pid]);
  if (!rows.length) {
    const [settings] = await query<{ schedule: string }>('SELECT schedule FROM site_review_settings WHERE project_id = $1', [ctx.pid]);
    if (!settings) throw new NotConnected('No site review has run. Start one on the Site review page.');
  }
  // open at t: found by then and not closed by then (a closed finding's status_at is when it was closed)
  const openAt = (t: number) => rows.filter((r) => r.created_at.getTime() < t && (r.status === 'open' || (r.status_at != null && r.status_at.getTime() >= t)));
  const end = Math.min(ctx.W.to.getTime(), ctx.now), prevEnd = ctx.P.to.getTime();
  const inWin = (d: Date | null, w: Win) => d != null && d.getTime() >= w.from.getTime() && d.getTime() < w.to.getTime();
  const closed = (r: FindingRow) => r.status === 'done' || r.status === 'resolved';
  const kpis: Built['kpis'] = {
    open: { value: openAt(end).length, previous: openAt(prevEnd).length },
    high: { value: openAt(end).filter((r) => r.severity === 'high').length, previous: openAt(prevEnd).filter((r) => r.severity === 'high').length },
    new: { value: rows.filter((r) => inWin(r.created_at, ctx.W)).length, previous: rows.filter((r) => inWin(r.created_at, ctx.P)).length },
    done: { value: rows.filter((r) => closed(r) && inWin(r.status_at, ctx.W)).length, previous: rows.filter((r) => closed(r) && inWin(r.status_at, ctx.P)).length },
  };
  const charts: Built['charts'] = {};
  if (want.charts.includes('categories')) {
    const count = (xs: FindingRow[]) => {
      const m = new Map<string, number>();
      for (const r of xs) m.set(CATEGORY[r.category] ?? r.category, (m.get(CATEGORY[r.category] ?? r.category) ?? 0) + 1);
      return [...m].map(([label, value]) => ({ label, value }));
    };
    charts.categories = barChart('categories', 'Open findings per category', 'count', count(openAt(end)), byLabel(count(openAt(prevEnd))));
  }
  return { status: rows.length ? 'ok' : 'no_data', note: rows.length ? null : 'The site reviews found nothing yet', kpis, charts };
};

const competitors: Builder = (ctx, want) => competitorsSection(ctx.pid, ctx.tz, ctx.W, ctx.P, ctx.now, want);

const BUILDERS: Record<Exclude<SummarySectionId, 'custom'>, Builder> = {
  traffic, conversions: conversionsSection, seo, ai_visibility: aiVisibility, ai_traffic: aiTrafficSection,
  paid, performance, reliability, site_health: siteHealth, competitors,
};

export const sectionDef = (id: SummarySectionId): SummarySectionDef => SUMMARY_SECTIONS.find((s) => s.id === id)!;

/** "Your data": the author's SQL items (lib/summaries/custom.ts). Failed items are named in the note. */
async function customSection(ctx: Ctx, cfg: SummarySectionConfig, base: Omit<SummarySection, 'status' | 'note'>): Promise<SummarySection> {
  const built = await customItems(ctx.pid, cfg.items ?? [], ctx.W, ctx.P);
  const failed = built.failed.map((f) => `${f.title}: ${f.error}`).join('; ');
  const all = built.failed.length && !built.kpis.length && !built.charts.length;
  const s: SummarySection = { ...base, status: all ? 'failed' : 'ok', note: failed ? `Couldn’t compute ${failed}` : null, kpis: built.kpis, charts: built.charts };
  s.bullets = sectionBullets(s, ctx.W.to.getTime() - ctx.W.from.getTime());
  return s;
}

async function buildSection(ctx: Ctx, cfg: SummarySectionConfig): Promise<SummarySection> {
  const def = sectionDef(cfg.id);
  const base = { id: def.id, title: cfg.id === 'custom' ? cfg.title || def.title : def.title, page: def.page, kpis: [] as SummaryKpi[], charts: [] as SummaryChart[], bullets: [] };
  try {
    if (cfg.id === 'custom') return await customSection(ctx, cfg, base);
    const built = await BUILDERS[cfg.id](ctx, { metrics: cfg.metrics, charts: cfg.charts, goalId: cfg.goalId });
    const kpis = cfg.metrics.flatMap((id) => {
      const m: SummaryMetricDef | undefined = def.metrics.find((x) => x.id === id);
      const input = built.kpis[id];
      return m && input ? [kpi(m, input)] : [];
    });
    const charts = cfg.charts.flatMap((id) => (built.charts[id] ? [built.charts[id]!] : []));
    const s: SummarySection = { ...base, status: built.status ?? 'ok', note: built.note ?? null, kpis, charts, ...(built.brief ? { brief: built.brief } : {}) };
    s.bullets = sectionBullets(s, ctx.W.to.getTime() - ctx.W.from.getTime());
    return s;
  } catch (err) {
    if (err instanceof NotConnected) return { ...base, status: 'not_connected', note: err.message };
    if (err instanceof HttpError && err.status < 500) return { ...base, status: 'failed', note: err.message };
    console.warn(JSON.stringify({ msg: 'summary section failed', project: ctx.pid, section: cfg.id, error: String(err) }));
    return { ...base, status: 'failed', note: 'This section couldn’t be computed. Try again later.' };
  }
}

/**
 * Where a project's raw events may have been deleted: retention deletes whole UTC days before the day of
 * now - retention (lib/store/maintain.ts), so that day is still there. (Days before a new project's first event
 * aren't missing: there was nothing, so they compare.)
 */
export async function rawStartOf(pid: string, now: number): Promise<{ start: number; days: number }> {
  const days = await projectRetention(pid);
  return { start: Math.floor((now - days * DAY_MS) / DAY_MS) * DAY_MS, days };
}

export async function buildReport(pid: string, config: SummaryConfig, now = Date.now(), windows: Windows = summaryWindows(config.range, config.tz, now)): Promise<SummaryReport> {
  const raw = await rawStartOf(pid, now);
  const cache = new Map<string, Promise<unknown>>();
  const ctx: Ctx = {
    pid, tz: config.tz, now, W: windows.period, P: windows.previous, rawStart: raw.start, rawDays: raw.days,
    memo: <T>(key: string, fn: () => Promise<T>) => {
      if (!cache.has(key)) cache.set(key, fn());
      return cache.get(key) as Promise<T>;
    },
  };
  const sections = await Promise.all(config.sections.map((s) => buildSection(ctx, s)));
  return {
    generatedAt: new Date(now).toISOString(), range: config.range, tz: config.tz,
    period: toPeriod(windows.period), previous: toPeriod(windows.previous),
    highlights: highlights(sections), sections,
  };
}
