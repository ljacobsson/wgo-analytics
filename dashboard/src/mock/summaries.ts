import {
  SUMMARY_SECTIONS, type Goal, type Summary, type SummaryBarChart, type SummaryChart, type SummaryConfig, type SummaryInput, type SummaryKpi,
  type SummaryLineChart, type SummaryReport, type SummaryRun, type SummaryRunSummary, type SummarySection, type SummarySectionConfig,
  type SummaryDeck, type SummarySectionId, type SummarySources, type SummaryUnit, type TopicCoverage,
} from '../api/contract';
import { highlights, sectionBullets } from '../lib/summaries/bullets';
import { changeOf, kpi, vitalRating, type KpiInput } from '../lib/summaries/trend';
import { localDays, summaryWindows, toPeriod, SUMMARY_RANGE_IDS } from '../lib/summaries/window';
import type { DeckInput, SlideImage } from '../lib/summaries/slides';
import { competitorsApi, nextRunAt } from './competitors';
import * as D from './data';
import { rnd } from './rng';
import { mockMobileSiteSvg, mockSite, mockSiteImage } from './site';

/**
 * Executive summaries in mock mode: the same report shapes the backend builds (lib/summaries/build.ts), computed from
 * the mock universe. Traffic and errors come from the mock analytics; the other sections are seeded series that grow
 * or shrink over time, so every period compares with the one before it.
 */

export class SummaryMockError extends Error { constructor(public status: number, m: string) { super(m); } }

const DAY = 86_400_000;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const avg = (xs: number[]) => (xs.length ? sum(xs) / xs.length : 0);

/** A daily value that drifts by `growth` per 30 days (around today) with day-to-day noise; the same day always gives the same value. */
const level = (seed: number, t: number, now: number, base: number, growth: number, noise = 0.3) =>
  base * Math.max(0.05, 1 + (growth * (t - now)) / (30 * DAY)) * (1 - noise / 2 + rnd(seed, Math.floor(t / DAY)) * noise);
const days = (w: { from: Date; to: Date }, tz: string) => localDays(w, tz);
interface Win { from: Date; to: Date }
interface Ctx { tz: string; now: number; W: Win; P: Win; goals: Goal[] }
interface Built { status?: SummarySection['status']; note?: string | null; kpis: Record<string, KpiInput>; charts: Record<string, SummaryChart | null>; brief?: SummarySection['brief'] }

function line(ctx: Ctx, id: string, title: string, unit: SummaryUnit, f: (t: number) => number, currency?: string): SummaryLineChart {
  const cur = days(ctx.W, ctx.tz), prev = days(ctx.P, ctx.tz);
  return {
    id, title, kind: 'line', unit, ...(currency ? { currency } : {}), t: cur.map((t) => new Date(t).toISOString()),
    series: [{ label: 'This period', values: cur.map(f) }, { label: 'Previous period', values: cur.map((_, i) => (prev[i] != null ? f(prev[i]) : null)), previous: true }],
  };
}
function bars(id: string, title: string, unit: SummaryUnit, rows: Array<{ label: string; value: number; previous: number | null }>, currency?: string): SummaryBarChart {
  return {
    id, title, kind: 'bars', unit, ...(currency ? { currency } : {}),
    rows: rows.sort((a, b) => b.value - a.value).slice(0, 10).map((r) => ({ ...r, change: r.previous == null ? null : changeOf(r.value, r.previous) })),
  };
}
/** Per-day values summed over a window. */
const total = (ctx: Ctx, w: Win, f: (t: number) => number) => sum(days(w, ctx.tz).map(f));
/** A breakdown of `items` (weights and growth per item) for both windows. */
function split(ctx: Ctx, items: Array<{ label: string; w: number; g: number }>, f: (w: Win) => number, round = true) {
  const tw = sum(items.map((i) => i.w));
  const share = (i: { w: number; g: number }, w: Win) => (i.w / tw) * (1 + i.g * ((w.to.getTime() - ctx.now) / (30 * DAY)));
  const r = (n: number) => (round ? Math.round(n) : n);
  const cur = f(ctx.W), prev = f(ctx.P);
  return items.map((i) => ({ label: i.label, value: r(cur * share(i, ctx.W)), previous: r(prev * share(i, ctx.P)) }));
}

// ---------------------------------------------------------------- sections

/** The mock universe repeats every week; a summary shows Acme growing, about 12% a month. */
function grown(s: ReturnType<typeof D.stats>, now: number): ReturnType<typeof D.stats> {
  const g = (t: number) => Math.max(0.5, 1 + (0.12 * (t - now)) / (30 * DAY));
  const series = s.series.map((p) => ({ ...p, pageview: Math.round(p.pageview * g(Date.parse(p.t))) }));
  const f = series.length ? g(Date.parse(series[Math.floor(series.length / 2)].t)) : 1;
  const totals = { ...s.totals, pageviews: sum(series.map((p) => p.pageview)), sessions: Math.round(s.totals.sessions * f), users: Math.round(s.totals.users * f * (1 + (0.02 * (Date.parse(series[0]?.t ?? '') - now || 0)) / (30 * DAY))) };
  return { ...s, totals, series };
}

function traffic(ctx: Ctx, charts: string[]): Built {
  const a = grown(D.stats(ctx.W.from.getTime(), ctx.W.to.getTime()), ctx.now), b = grown(D.stats(ctx.P.from.getTime(), ctx.P.to.getTime()), ctx.now);
  const dayStarts = days(ctx.W, ctx.tz);
  const perDay = (s: typeof a, starts: number[]) => starts.map((d, i) => sum(s.series.filter((p) => { const t = Date.parse(p.t); return t >= d && t < (starts[i + 1] ?? Infinity); }).map((p) => p.pageview)));
  const bounce = (w: Win) => avg(days(w, ctx.tz).map((t) => level(11, t, ctx.now, 0.42, -0.02, 0.1)));
  const out: Built = {
    kpis: {
      visitors: { value: a.totals.users, previous: b.totals.users },
      sessions: { value: a.totals.sessions, previous: b.totals.sessions },
      pageviews: { value: a.totals.pageviews, previous: b.totals.pageviews, series: perDay(a, dayStarts) },
      bounce_rate: { value: bounce(ctx.W), previous: bounce(ctx.P) },
      avg_duration: { value: avg(days(ctx.W, ctx.tz).map((t) => level(12, t, ctx.now, 184_000, 0.03))), previous: avg(days(ctx.P, ctx.tz).map((t) => level(12, t, ctx.now, 184_000, 0.03))) },
    },
    charts: {},
  };
  if (charts.includes('daily')) {
    const prevStarts = days(ctx.P, ctx.tz), cur = perDay(a, dayStarts), prev = perDay(b, prevStarts);
    out.charts.daily = { id: 'daily', title: 'Pageviews per day', kind: 'line', unit: 'count', t: dayStarts.map((t) => new Date(t).toISOString()), series: [{ label: 'This period', values: cur }, { label: 'Previous period', values: dayStarts.map((_, i) => prev[i] ?? null), previous: true }] };
  }
  const was = (rows: Array<{ k: string; v: number }>) => new Map(rows.map((r) => [r.k, r.v]));
  if (charts.includes('pages')) {
    const prev = was(D.pages(ctx.P.from.getTime(), ctx.P.to.getTime(), 200).map((r) => ({ k: r.path, v: r.views })));
    out.charts.pages = bars('pages', 'Top pages', 'count', D.pages(ctx.W.from.getTime(), ctx.W.to.getTime(), 10).map((r) => ({ label: r.path, value: r.views, previous: prev.get(r.path) ?? 0 })));
  }
  for (const [id, dim, title] of [['referrers', 'referrer', 'Top referrers'], ['countries', 'country', 'Top countries'], ['devices', 'device', 'Devices']] as const) {
    if (!charts.includes(id)) continue;
    const prev = was(D.breakdown(ctx.P.from.getTime(), ctx.P.to.getTime(), dim).map((r) => ({ k: r.key, v: r.count })));
    // AI assistants send more visits every week, so chatgpt.com rises in the referrers
    const boost = (k: string, w: Win) => (/chatgpt|perplexity|gemini/.test(k) ? 1 + Math.max(0, (w.to.getTime() - ctx.now + 60 * DAY) / (30 * DAY)) * 0.6 : 1);
    out.charts[id] = bars(id, title, 'count', D.breakdown(ctx.W.from.getTime(), ctx.W.to.getTime(), dim).map((r) => ({
      label: r.key, value: Math.round(r.count * boost(r.key, ctx.W)), previous: Math.round((prev.get(r.key) ?? 0) * boost(r.key, ctx.P)),
    })));
  }
  return out;
}

function conversions(ctx: Ctx, charts: string[], goalId?: string): Built {
  const goals = ctx.goals.length ? ctx.goals.map((g) => g.name) : ['Purchase', 'Newsletter signup', 'Started checkout'];
  const goal = (goalId && ctx.goals.find((g) => g.id === goalId)?.name) || goals[0];
  const conv = (t: number) => Math.round(level(21, t, ctx.now, 38, 0.06));
  const sess = (t: number) => Math.round(level(22, t, ctx.now, 1450, 0.01, 0.15));
  const out: Built = {
    note: `Goal: ${goal}`,
    kpis: {
      conversions: { value: total(ctx, ctx.W, conv), previous: total(ctx, ctx.P, conv), series: days(ctx.W, ctx.tz).map(conv) },
      conversion_rate: { value: total(ctx, ctx.W, conv) / total(ctx, ctx.W, sess), previous: total(ctx, ctx.P, conv) / total(ctx, ctx.P, sess) },
    },
    charts: {},
  };
  if (charts.includes('goals')) out.charts.goals = bars('goals', 'Conversions per goal', 'count', split(ctx, goals.slice(0, 6).map((label, i) => ({ label, w: [5, 3, 2, 1, 1, 1][i], g: [0.05, 0.12, -0.04, 0, 0, 0][i] })), (w) => total(ctx, w, conv) * 2.2));
  if (charts.includes('daily')) out.charts.daily = line(ctx, 'daily', `${goal} per day`, 'count', conv);
  return out;
}

const QUERIES = ['acme storefront', 'aurora lamp', 'nimbus chair review', 'designer floor lamp', 'scandinavian lounge chair', 'halo mug', 'acme discount code', 'modern lamps online', 'ergonomic lounge chair', 'acme shipping'];
function seo(ctx: Ctx, charts: string[]): Built {
  const clicks = (t: number) => Math.round(level(31, t, ctx.now, 610, 0.09));
  const impr = (t: number) => Math.round(level(32, t, ctx.now, 21_400, 0.04, 0.2));
  const pos = (w: Win) => avg(days(w, ctx.tz).map((t) => level(33, t, ctx.now, 9.4, -0.05, 0.08)));
  const visits = (t: number) => Math.round(clicks(t) * 0.93);
  const out: Built = {
    note: `Search Console data through ${new Intl.DateTimeFormat('en-GB', { timeZone: ctx.tz, day: 'numeric', month: 'short' }).format(Math.min(ctx.W.to.getTime(), ctx.now) - 2 * DAY)}`,
    kpis: {
      clicks: { value: total(ctx, ctx.W, clicks), previous: total(ctx, ctx.P, clicks), series: days(ctx.W, ctx.tz).map(clicks) },
      impressions: { value: total(ctx, ctx.W, impr), previous: total(ctx, ctx.P, impr), series: days(ctx.W, ctx.tz).map(impr) },
      ctr: { value: total(ctx, ctx.W, clicks) / total(ctx, ctx.W, impr), previous: total(ctx, ctx.P, clicks) / total(ctx, ctx.P, impr) },
      position: { value: pos(ctx.W), previous: pos(ctx.P) },
      visits: { value: total(ctx, ctx.W, visits), previous: total(ctx, ctx.P, visits) },
    },
    charts: {},
  };
  if (charts.includes('daily')) out.charts.daily = line(ctx, 'daily', 'Search clicks per day', 'count', clicks);
  if (charts.includes('queries')) out.charts.queries = bars('queries', 'Top queries by clicks', 'count', split(ctx, QUERIES.map((label, i) => ({ label, w: 30 / (i + 1.5), g: i === 3 ? 0.5 : i === 6 ? -0.2 : 0.05 })), (w) => total(ctx, w, clicks)));
  if (charts.includes('pages')) out.charts.pages = bars('pages', 'Top landing pages by clicks', 'count', split(ctx, ['/', '/products/aurora-lamp', '/products/nimbus-chair', '/products', '/blog/launch-week', '/pricing'].map((label, i) => ({ label, w: 6 - i, g: i === 1 ? 0.3 : 0 })), (w) => total(ctx, w, clicks)));
  return out;
}

const PROVIDERS = [{ label: 'ChatGPT', w: 0.52, g: 0.06 }, { label: 'Perplexity', w: 0.61, g: 0.02 }, { label: 'Gemini', w: 0.34, g: 0.1 }, { label: 'Claude', w: 0.44, g: 0 }, { label: 'Copilot', w: 0.29, g: -0.05 }];
function aiVisibility(ctx: Ctx, charts: string[]): Built {
  // a check every few days: rates are averages of the checks in the window
  const rate = (seed: number, base: number, g: number) => (w: Win) => avg(days(w, ctx.tz).map((t) => Math.min(0.98, level(seed, t, ctx.now, base, g, 0.12))));
  const mentioned = rate(41, 0.46, 0.05), cited = rate(42, 0.21, 0.08), sourced = rate(43, 0.34, 0.04), recommended = rate(44, 0.17, 0.03), sov = rate(45, 0.27, 0.04);
  const rank = (w: Win) => avg(days(w, ctx.tz).map((t) => level(46, t, ctx.now, 3.1, -0.04, 0.1)));
  const out: Built = {
    note: 'From 24 tracked questions, asked of 5 AI assistants',
    kpis: {
      mentioned: { value: mentioned(ctx.W), previous: mentioned(ctx.P) },
      cited: { value: cited(ctx.W), previous: cited(ctx.P) },
      sourced: { value: sourced(ctx.W), previous: sourced(ctx.P) },
      recommended: { value: recommended(ctx.W), previous: recommended(ctx.P) },
      rank: { value: rank(ctx.W), previous: rank(ctx.P) },
      share_of_voice: { value: sov(ctx.W), previous: sov(ctx.P) },
    },
    charts: {},
  };
  const shift = (g: number, w: Win) => 1 + (g * (w.to.getTime() - ctx.now)) / (30 * DAY);
  if (charts.includes('providers')) out.charts.providers = bars('providers', 'Mention rate per AI assistant', 'percent', PROVIDERS.map((p) => ({ label: p.label, value: p.w * shift(p.g, ctx.W), previous: p.w * shift(p.g, ctx.P) })));
  if (charts.includes('competitors')) {
    const you = sov(ctx.W), youPrev = sov(ctx.P);
    const rivals = [{ label: 'Lumen & Co', w: 0.31 }, { label: 'Nordform', w: 0.24 }, { label: 'Hallway Home', w: 0.18 }];
    const rest = (v: number) => (1 - v) / sum(rivals.map((r) => r.w));
    out.charts.competitors = bars('competitors', 'Share of voice', 'percent', [{ label: 'Acme (you)', value: you, previous: youPrev }, ...rivals.map((r) => ({ label: r.label, value: r.w * rest(you), previous: r.w * rest(youPrev) }))]);
  }
  if (charts.includes('topics')) out.charts.topics = bars('topics', 'Mention rate per topic', 'percent', [{ label: 'Lighting', w: 0.62, g: 0.06 }, { label: 'Lounge chairs', w: 0.41, g: 0.02 }, { label: 'Gifts', w: 0.28, g: -0.03 }, { label: 'Delivery & returns', w: 0.36, g: 0.01 }].map((p) => ({ label: p.label, value: p.w * shift(p.g, ctx.W), previous: p.w * shift(p.g, ctx.P) })));
  if (charts.includes('daily')) out.charts.daily = line(ctx, 'daily', 'Mention rate per day', 'percent', (t) => Math.min(0.98, level(41, t, ctx.now, 0.46, 0.05, 0.12)));
  return out;
}

function aiTraffic(ctx: Ctx, charts: string[]): Built {
  const visits = (t: number) => Math.round(level(51, t, ctx.now, 64, 0.22));
  const all = (t: number) => Math.round(level(22, t, ctx.now, 1450, 0.01, 0.15));
  const conv = (t: number) => Math.round(level(52, t, ctx.now, 2.6, 0.25));
  const bounce = (w: Win) => avg(days(w, ctx.tz).map((t) => level(53, t, ctx.now, 0.31, -0.02, 0.15)));
  const out: Built = {
    kpis: {
      sessions: { value: total(ctx, ctx.W, visits), previous: total(ctx, ctx.P, visits), series: days(ctx.W, ctx.tz).map(visits) },
      share: { value: total(ctx, ctx.W, visits) / total(ctx, ctx.W, all), previous: total(ctx, ctx.P, visits) / total(ctx, ctx.P, all) },
      conversions: { value: total(ctx, ctx.W, conv), previous: total(ctx, ctx.P, conv) },
      bounce_rate: { value: bounce(ctx.W), previous: bounce(ctx.P) },
    },
    charts: {},
  };
  if (charts.includes('sources')) out.charts.sources = bars('sources', 'Visits per assistant', 'count', split(ctx, [{ label: 'ChatGPT', w: 6, g: 0.25 }, { label: 'Perplexity', w: 2, g: 0.1 }, { label: 'Gemini', w: 1.4, g: 0.4 }, { label: 'Copilot', w: 0.8, g: 0 }, { label: 'Claude', w: 0.6, g: 0.2 }], (w) => total(ctx, w, visits)));
  if (charts.includes('daily')) out.charts.daily = line(ctx, 'daily', 'AI-referred visits per day', 'count', visits);
  if (charts.includes('pages')) out.charts.pages = bars('pages', 'Top AI landing pages', 'count', split(ctx, ['/products/aurora-lamp', '/', '/blog/launch-week', '/products/nimbus-chair', '/docs/getting-started'].map((label, i) => ({ label, w: 5 - i, g: i === 2 ? 0.4 : 0.1 })), (w) => total(ctx, w, visits)));
  return out;
}

function paid(ctx: Ctx, charts: string[]): Built {
  const cost = (t: number) => level(61, t, ctx.now, 182, 0.02, 0.2);
  const clicks = (t: number) => Math.round(level(62, t, ctx.now, 240, -0.03, 0.2));
  const conv = (t: number) => level(63, t, ctx.now, 9.5, 0.08, 0.35);
  const impr = (t: number) => Math.round(level(64, t, ctx.now, 5200, 0.01, 0.2));
  const cpc = (w: Win) => total(ctx, w, cost) / total(ctx, w, conv);
  const out: Built = {
    kpis: {
      cost: { value: total(ctx, ctx.W, cost), previous: total(ctx, ctx.P, cost), currency: 'USD', series: days(ctx.W, ctx.tz).map(cost) },
      clicks: { value: total(ctx, ctx.W, clicks), previous: total(ctx, ctx.P, clicks) },
      conversions: { value: Math.round(total(ctx, ctx.W, conv)), previous: Math.round(total(ctx, ctx.P, conv)) },
      cost_per_conversion: { value: cpc(ctx.W), previous: cpc(ctx.P), currency: 'USD' },
      ctr: { value: total(ctx, ctx.W, clicks) / total(ctx, ctx.W, impr), previous: total(ctx, ctx.P, clicks) / total(ctx, ctx.P, impr) },
    },
    charts: {},
  };
  if (charts.includes('daily')) out.charts.daily = line(ctx, 'daily', 'Spend per day', 'money', cost, 'USD');
  if (charts.includes('campaigns')) out.charts.campaigns = bars('campaigns', 'Top campaigns by spend', 'money', split(ctx, [{ label: 'Brand – Search', w: 3, g: 0 }, { label: 'Lamps – Shopping', w: 4, g: 0.1 }, { label: 'Chairs – Performance Max', w: 3.5, g: -0.06 }, { label: 'Retargeting', w: 1.2, g: 0.03 }], (w) => total(ctx, w, cost), false), 'USD');
  return out;
}

function performance(ctx: Ctx, charts: string[]): Built {
  const p75 = (seed: number, base: number, g: number) => (w: Win) => avg(days(w, ctx.tz).map((t) => level(seed, t, ctx.now, base, g, 0.1)));
  const lcp = p75(71, 2420, 0.06), inp = p75(72, 176, -0.04), cls = p75(73, 0.07, 0.01);
  const lh = (w: Win) => Math.round(avg(days(w, ctx.tz).map((t) => level(74, t, ctx.now, 81, -0.02, 0.06))));
  const lhSeo = (w: Win) => Math.round(Math.min(100, avg(days(w, ctx.tz).map((t) => level(75, t, ctx.now, 93, 0.01, 0.04)))));
  const v = (id: string, f: (w: Win) => number) => ({ value: f(ctx.W), previous: f(ctx.P), rating: vitalRating(id, f(ctx.W)) });
  const out: Built = {
    kpis: { lcp: v('lcp', lcp), inp: v('inp', inp), cls: v('cls', cls), lighthouse: { value: lh(ctx.W), previous: lh(ctx.P) }, lighthouse_seo: { value: lhSeo(ctx.W), previous: lhSeo(ctx.P) } },
    charts: {},
  };
  if (charts.includes('lighthouse')) {
    out.charts.lighthouse = bars('lighthouse', 'Lighthouse performance per page (mobile)', 'score',
      [{ label: '/', w: 88, d: 1 }, { label: '/products', w: 79, d: -4 }, { label: '/products/aurora-lamp', w: 72, d: -6 }, { label: '/checkout', w: 84, d: 2 }]
        .map((p) => ({ label: p.label, value: p.w, previous: p.w - p.d })));
  }
  return out;
}

function reliability(ctx: Ctx, charts: string[]): Built {
  const a = D.totalsFor(ctx.W.from.getTime(), ctx.W.to.getTime()), b = D.totalsFor(ctx.P.from.getTime(), ctx.P.to.getTime());
  const errShare = (w: Win) => avg(days(w, ctx.tz).map((t) => level(81, t, ctx.now, 0.031, 0.04, 0.2)));
  const up = (w: Win) => 1 - avg(days(w, ctx.tz).map((t) => (rnd(82, Math.floor(t / DAY)) > 0.86 ? 0.006 : 0)));
  const out: Built = {
    kpis: {
      errors: { value: a.errors, previous: b.errors },
      error_sessions: { value: errShare(ctx.W), previous: errShare(ctx.P) },
      failed_requests: { value: a.httpErrors, previous: b.httpErrors },
      uptime: { value: up(ctx.W), previous: up(ctx.P) },
    },
    charts: {},
  };
  if (charts.includes('daily')) {
    const perDay = (t: number) => D.totalsFor(t, t + DAY).errors;
    out.charts.daily = line(ctx, 'daily', 'JavaScript errors per day', 'count', perDay);
  }
  if (charts.includes('errors')) {
    const prev = new Map(D.errors(ctx.P.from.getTime(), ctx.P.to.getTime(), 50).map((e) => [e.message, e.count]));
    out.charts.errors = bars('errors', 'Top errors', 'count', D.errors(ctx.W.from.getTime(), ctx.W.to.getTime(), 10).map((e) => ({ label: e.message.slice(0, 90), value: e.count, previous: prev.get(e.message) ?? 0 })));
  }
  return out;
}

function siteHealth(ctx: Ctx, charts: string[]): Built {
  const W = ctx.W.to.getTime(), n = (base: number, g: number) => Math.round(base * (1 + (g * (W - ctx.now)) / (30 * DAY)));
  const out: Built = {
    kpis: {
      open: { value: n(14, -0.15), previous: n(14, -0.15) + 3 },
      high: { value: n(3, -0.2), previous: n(3, -0.2) + 1 },
      new: { value: 4, previous: 6 },
      done: { value: 7, previous: 3 },
    },
    charts: {},
  };
  if (charts.includes('categories')) out.charts.categories = bars('categories', 'Open findings per category', 'count', [{ label: 'SEO', value: 5, previous: 6 }, { label: 'Accessibility', value: 4, previous: 5 }, { label: 'Performance', value: 3, previous: 4 }, { label: 'Content', value: 2, previous: 2 }]);
  return out;
}

/** The demo's competitors (mock/competitors.ts): the latest report's digest and its screenshots, and the topics. */
function competitorsMock(ctx: Ctx, charts: string[]): Built {
  const names = ['Clayworks Studio', 'Glaze House', 'Kiln & Co'];
  const T: Array<[string, TopicCoverage[]]> = [
    ['Beginner workshops', ['yes', 'yes', 'no', 'partly']],
    ['Gift cards', ['no', 'yes', 'no', 'no']],
    ['Free shipping', ['yes', 'partly', 'no', 'no']],
    ['Lead-free, tested glazes', ['unknown', 'unknown', 'no', 'yes']],
    ['Corporate gifting', ['no', 'no', 'yes', 'partly']],
    ['Custom orders', ['partly', 'no', 'yes', 'yes']],
    ['Locally sourced clay', ['yes', 'yes', 'unknown', 'no']],
  ];
  const SCORE: Record<TopicCoverage, number | null> = { yes: 1, partly: 0.5, no: 0, unknown: null };
  const avg = (i: number) => { const xs = T.map(([, c]) => c).map((c) => c.slice(1).map((x) => SCORE[x]).filter((v): v is number => v != null)); return xs.map((x) => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : null))[i]; };
  const out: Built = {
    note: 'Topics compared 15 Dec 2026',
    kpis: {
      changes: { value: 6, previous: 3 }, important: { value: 2, previous: 1 }, new_pages: { value: 5, previous: 2 },
      covered: { value: 4 / 7, previous: 3 / 7 }, gaps: { value: 3, previous: 4 },
    },
    charts: {},
  };
  if (charts.includes('spider')) {
    out.charts.spider = {
      id: 'spider', title: 'Topic by topic, at a glance', kind: 'radar', axes: T.map(([t]) => t),
      series: [
        { label: 'You', role: 'you', values: T.map(([, c]) => SCORE[c[0]]) },
        { label: 'Competitors’ average', role: 'average', values: T.map((_, i) => avg(i)) },
        { label: names[0], role: 'competitor', values: T.map(([, c]) => SCORE[c[1]]) },
        { label: names[2], role: 'competitor', values: T.map(([, c]) => SCORE[c[3]]) },
      ],
    };
  }
  if (charts.includes('matrix')) {
    const covered = (c: TopicCoverage) => c === 'yes' || c === 'partly';
    out.charts.matrix = {
      id: 'matrix', title: 'Who covers what', kind: 'matrix', columns: ['You', ...names],
      rows: T.map(([label, c]) => ({ label, cells: c, mark: !covered(c[0]) && c.slice(1).includes('yes') ? 'gap' : covered(c[0]) && !c.slice(1).some(covered) ? 'lead' : null })),
    };
  }
  if (charts.includes('report')) {
    const at = new Date(Math.min(ctx.now, ctx.W.to.getTime()) - 20 * 3600_000);
    const shot = (checkId: string, competitorId: string, competitor: string, path: string, caption: string, after: number) =>
      ({ after, checkId, competitorId, competitor, path, caption, url: `https://${competitor === 'Kiln & Co' ? 'kilnandco' : competitor === 'Glaze House' ? 'glazehouse' : 'clayworks'}.example${path}` });
    out.brief = {
      reportId: 'rep_3', at: at.toISOString(), current: at >= ctx.W.from,
      headline: 'Clayworks started a seconds sale, Kiln & Co claims lead-free glazes and Glaze House sells corporate gifts.',
      summary: '**Kiln & Co** now says its glazes are “lead-free, lab tested”, on a new page about its materials. It is the most important change this week: it is a trust claim, and Acme makes no equivalent.\n\n**Clayworks Studio** is running a weekend seconds sale with discounts up to 40%, and **Glaze House** has opened a corporate gifting page for orders from 20 pieces, just as companies start buying holiday gifts.',
      moves: [
        { title: 'Find out what your glazes are tested for and say so', why: 'If Acme’s glazes are lead-free, a line on the product pages answers Kiln & Co’s claim.', competitors: ['Kiln & Co'] },
        { title: 'Add a corporate gifting option with a small minimum order', why: 'Glaze House targets companies from 20 pieces; Acme could win the smaller orders.', competitors: ['Glaze House'] },
      ],
      shots: [
        shot('chk_rep_3_2', 'kiln', 'Kiln & Co', '/about/materials', 'Our materials | Kiln & Co', 0),
        shot('chk_rep_3_1', 'clay', 'Clayworks Studio', '/blog/seconds-sale', 'The seconds sale | Clayworks Studio', 1),
        shot('chk_rep_3_3', 'glaze', 'Glaze House', '/corporate-gifting', 'Corporate gifting | Glaze House', 1),
      ],
    };
  }
  return out;
}

// ---------------------------------------------------------------- report

const SEGMENTS = ['Enterprise', 'Mid-market', 'SMB', 'Partners', 'Self-serve'];

/** "Your data": there's no SQL in mock mode, so each item gets made-up numbers of the right shape. */
function customMock(ctx: Ctx, cfg: SummarySectionConfig): SummarySection {
  const def = SUMMARY_SECTIONS.find((s) => s.id === 'custom')!;
  const kpis: SummaryKpi[] = [], charts: SummaryChart[] = [];
  (cfg.items ?? []).forEach((item, n) => {
    const seed = [...item.id].reduce((a, c) => a + c.charCodeAt(0), n * 31);
    const unit = item.unit ?? 'count';
    const scale = unit === 'percent' ? 0.04 : unit === 'score' ? 8 : 200 + Math.round(rnd(seed) * 1800);
    const daily = (t: number) => {
      const v = scale * (0.6 + rnd(seed, Math.floor(t / DAY)) * 0.8) * (1 + (t - ctx.now) / (120 * DAY));
      return unit === 'count' || unit === 'money' ? Math.round(v) : Math.round(v * 1000) / 1000;
    };
    const per = (w: Win) => (unit === 'percent' || unit === 'score' ? total(ctx, w, daily) / Math.max(1, days(w, ctx.tz).length) * (unit === 'percent' ? 7 : 1) : total(ctx, w, daily));
    if (item.viz === 'number') kpis.push(kpi({ id: item.id, label: item.title, unit, better: item.better ?? 'up' }, { value: per(ctx.W), previous: per(ctx.P), ...(item.currency ? { currency: item.currency } : {}) }));
    else if (item.viz === 'line') charts.push(line(ctx, item.id, item.title, unit, daily, item.currency));
    else charts.push(bars(item.id, item.title, unit, split(ctx, SEGMENTS.map((label, i) => ({ label, w: 5 - i, g: rnd(seed, i) - 0.4 })), (w) => total(ctx, w, daily)), item.currency));
  });
  const s: SummarySection = { id: 'custom', title: cfg.title || def.title, page: def.page, status: 'ok', note: null, kpis, charts, bullets: [] };
  s.bullets = sectionBullets(s, ctx.W.to.getTime() - ctx.W.from.getTime());
  return s;
}

function section(ctx: Ctx, cfg: SummarySectionConfig): SummarySection {
  if (cfg.id === 'custom') return customMock(ctx, cfg);
  const def = SUMMARY_SECTIONS.find((s) => s.id === cfg.id)!;
  const built: Built = {
    traffic: () => traffic(ctx, cfg.charts), conversions: () => conversions(ctx, cfg.charts, cfg.goalId), seo: () => seo(ctx, cfg.charts),
    ai_visibility: () => aiVisibility(ctx, cfg.charts), ai_traffic: () => aiTraffic(ctx, cfg.charts), paid: () => paid(ctx, cfg.charts),
    performance: () => performance(ctx, cfg.charts), reliability: () => reliability(ctx, cfg.charts), site_health: () => siteHealth(ctx, cfg.charts),
    competitors: () => competitorsMock(ctx, cfg.charts),
  }[cfg.id as Exclude<typeof cfg.id, 'custom'>]();
  const kpis: SummaryKpi[] = cfg.metrics.flatMap((id) => {
    const m = def.metrics.find((x) => x.id === id), input = built.kpis[id];
    return m && input ? [kpi(m, input)] : [];
  });
  const charts = cfg.charts.flatMap((id) => (built.charts[id] ? [built.charts[id]!] : []));
  const s: SummarySection = { id: def.id, title: def.title, page: def.page, status: built.status ?? 'ok', note: built.note ?? null, kpis, charts, bullets: [], ...(built.brief ? { brief: built.brief } : {}) };
  s.bullets = sectionBullets(s, ctx.W.to.getTime() - ctx.W.from.getTime());
  return s;
}

export function buildMockReport(config: SummaryConfig, goals: Goal[], now = Date.now()): SummaryReport {
  const w = summaryWindows(config.range, config.tz, now);
  const ctx: Ctx = { tz: config.tz, now, W: w.period, P: w.previous, goals };
  const sections = config.sections.map((s) => section(ctx, s));
  return { generatedAt: new Date(now).toISOString(), range: config.range, tz: config.tz, period: toPeriod(w.period), previous: toPeriod(w.previous), highlights: highlights(sections), sections };
}

// ---------------------------------------------------------------- API

export interface MockSummaryStore { summaries: Array<Omit<Summary, 'nextRunAt' | 'lastRun'>>; runs: SummaryRun[] }
const RUN_MS = 2500; // how long a mock run "takes"

function check(config: SummaryConfig | undefined): SummaryConfig {
  if (!config || !Array.isArray(config.sections) || !config.sections.length) throw new SummaryMockError(400, 'Pick at least one section');
  if (!SUMMARY_RANGE_IDS.includes(config.range)) throw new SummaryMockError(400, 'Unknown range');
  for (const s of config.sections) {
    const def = SUMMARY_SECTIONS.find((d) => d.id === s.id);
    if (!def) throw new SummaryMockError(400, `Unknown section "${s.id}"`);
    if (s.id === 'custom') {
      if (!s.items?.length) throw new SummaryMockError(400, 'Your data: add at least one number or chart');
      for (const it of s.items) if (!it.title?.trim() || !it.sql?.query?.trim()) throw new SummaryMockError(400, 'Your data: every item needs a title and a query');
      continue;
    }
    if (!s.metrics.length && !s.charts.length) throw new SummaryMockError(400, `${def.title}: pick at least one metric or chart`);
  }
  return config;
}
const light = (r: SummaryRun): SummaryRunSummary => ({ id: r.id, summaryId: r.summaryId, trigger: r.trigger, status: r.status, period: r.period, requestedBy: r.requestedBy, createdAt: r.createdAt, finishedAt: r.finishedAt, headline: r.headline });

/** Runs finish a moment after they start. */
function settle(store: MockSummaryStore, goals: Goal[], now: number): boolean {
  let changed = false;
  for (const r of store.runs) {
    if (r.status !== 'running' || Date.parse(r.createdAt) + RUN_MS > now) continue;
    const s = store.summaries.find((x) => x.id === r.summaryId);
    if (!s) continue;
    const report = buildMockReport(s.config, goals, Date.parse(r.createdAt));
    Object.assign(r, { status: 'done', report, finishedAt: new Date(now).toISOString(), headline: report.sections.flatMap((x) => x.kpis).filter((k) => k.value != null).slice(0, 3) });
    changed = true;
  }
  return changed;
}

function startRun(store: MockSummaryStore, s: MockSummaryStore['summaries'][number], email: string | null, trigger: SummaryRun['trigger'], at: number, goals: Goal[]): SummaryRun {
  const running = store.runs.find((r) => r.summaryId === s.id && r.status === 'running');
  if (running) return running;
  const w = summaryWindows(s.config.range, s.config.tz, at);
  const run: SummaryRun = { id: crypto.randomUUID(), summaryId: s.id, trigger, status: 'running', period: toPeriod(w.period), requestedBy: email, createdAt: new Date(at).toISOString(), finishedAt: null, headline: [], report: null, error: null };
  store.runs.unshift(run);
  if (at + RUN_MS <= Date.now()) settle(store, goals, Date.now());
  return run;
}

/** A demo summary with a few weekly runs, so the list and the report have something to show. */
export function seedSummaries(email: string, goals: Goal[], now = Date.now()): MockSummaryStore {
  const tz = 'Europe/Stockholm', at = new Date(now - 30 * DAY).toISOString();
  const pick = (ids: SummarySectionId[]) => ids.map((id) => {
    const d = SUMMARY_SECTIONS.find((x) => x.id === id)!;
    return { id, metrics: d.metrics.filter((m) => m.default).map((m) => m.id), charts: d.charts.filter((c) => c.default).map((c) => c.id) };
  });
  const s = { id: crypto.randomUUID(), name: 'Weekly management summary', config: { sections: pick(['traffic', 'conversions', 'seo', 'ai_visibility', 'ai_traffic', 'performance']), range: 'last_week' as const, tz }, schedule: 'weekly' as const, weekday: 1, monthday: 1, hour: 7, recipients: [email], createdBy: email, createdAt: at, updatedAt: at };
  const store: MockSummaryStore = { summaries: [s], runs: [] };
  // the last three Monday mornings
  for (let k = 3; k >= 1; k--) {
    const monday = now - ((new Date(now).getUTCDay() + 6) % 7) * DAY - (k - 1) * 7 * DAY;
    const t = Math.floor(monday / DAY) * DAY + 6 * 3600_000;
    if (t < now) startRun(store, s, null, 'scheduled', t, goals);
  }
  return store;
}

export function summariesApi(store: MockSummaryStore, method: string, rest: string[], body: unknown, email: string, members: string[], goals: Goal[], now = Date.now()): { result: unknown; changed: boolean } {
  let changed = settle(store, goals, now);
  const [id, action, runId, what] = rest;
  const present = (s: MockSummaryStore['summaries'][number]): Summary => {
    const last = store.runs.find((r) => r.summaryId === s.id);
    return { ...s, nextRunAt: nextRunAt({ ...s, tz: s.config.tz }, now), lastRun: last ? light(last) : null };
  };
  const input = (cur: SummaryInput | null): SummaryInput => {
    const b = (body ?? {}) as Partial<SummaryInput>;
    const next: SummaryInput = { ...(cur ?? { name: '', config: { sections: [], range: 'last_7d', tz: 'UTC' }, schedule: 'off', weekday: 1, monthday: 1, hour: 7, recipients: [] }), ...b };
    next.name = String(next.name ?? '').trim();
    if (!next.name || next.name.length > 120) throw new SummaryMockError(400, 'A summary needs a name of 1-120 characters');
    next.config = check(next.config);
    const bad = next.recipients.find((r) => !members.includes(r.toLowerCase()));
    if (bad) throw new SummaryMockError(400, `${bad} isn't a member of this project`);
    return next;
  };
  const done = (result: unknown) => ({ result, changed });

  if (!id && method === 'GET') return done(store.summaries.map(present).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
  if (!id && method === 'POST') {
    if (store.summaries.length >= 20) throw new SummaryMockError(400, 'A project can have at most 20 summaries');
    const at = new Date(now).toISOString();
    const s = { ...input(null), id: crypto.randomUUID(), createdBy: email, createdAt: at, updatedAt: at };
    store.summaries.push(s);
    return { result: present(s), changed: true };
  }
  if (id === 'sources' && method === 'GET') {
    const sections = Object.fromEntries(SUMMARY_SECTIONS.map((s) => [s.id, { available: true, reason: null }])) as SummarySources['sections'];
    return done({ sections, goals: goals.length ? goals.map((g) => ({ id: g.id, name: g.name })) : [{ id: 'g_purchase', name: 'Purchase' }], rawDays: 90 } satisfies SummarySources);
  }
  if (id === 'preview' && method === 'POST') return done(buildMockReport(check((body as { config?: SummaryConfig })?.config), goals, now));
  const s = store.summaries.find((x) => x.id === id);
  if (!s) throw new SummaryMockError(404, 'Summary not found');
  if (!action && method === 'GET') return done(present(s));
  if (!action && method === 'PATCH') {
    Object.assign(s, input(s), { updatedAt: new Date(now).toISOString() });
    return { result: present(s), changed: true };
  }
  if (!action && method === 'DELETE') {
    store.summaries = store.summaries.filter((x) => x.id !== id);
    store.runs = store.runs.filter((r) => r.summaryId !== id);
    return { result: { ok: true }, changed: true };
  }
  if (action === 'runs' && !runId && method === 'GET') return done(store.runs.filter((r) => r.summaryId === id).map(light));
  if (action === 'runs' && !runId && method === 'POST') return { result: startRun(store, s, email, 'manual', now, goals), changed: true };
  const run = store.runs.find((r) => r.summaryId === id && r.id === runId);
  if (!run) throw new SummaryMockError(404, 'Run not found');
  if (!what && method === 'GET') return done(run);
  throw new SummaryMockError(405, 'Method not allowed');
}

/** The PowerPoint of a run, built in the browser with the backend's deck code (only loaded when asked for). */
/** An SVG drawn into a JPEG of w×h pixels (the deck's cover takes the site's JPEG screenshots). */
async function jpeg(svg: string, w: number, h: number): Promise<SlideImage | null> {
  try {
    const img = new Image();
    img.src = svg.startsWith('data:') ? svg : `data:image/svg+xml;base64,${btoa(svg)}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d')!.drawImage(img, 0, 0, w, h);
    return { data: c.toDataURL('image/jpeg', 0.85), width: w, height: h };
  } catch {
    return null;
  }
}

/**
 * POST …/runs/{runId}/pptx and …/pdf in mock mode. The PowerPoint is built in the browser with pptxgenjs; the PDF needs
 * Chromium (SummaryFunction), so here it's the same slides as a page that opens the print dialog.
 */
export async function mockDeck(store: MockSummaryStore, pid: string, projectName: string, id: string, runId: string, format: 'pptx' | 'pdf'): Promise<SummaryDeck> {
  const s = store.summaries.find((x) => x.id === id), run = store.runs.find((r) => r.summaryId === id && r.id === runId);
  if (!s || !run) throw new SummaryMockError(404, 'Run not found');
  if (run.status !== 'done' || !run.report) throw new SummaryMockError(409, 'The run hasn’t finished');
  const origin = mockSite(pid).origin;
  const [desktop, mobile] = origin ? await Promise.all([jpeg(mockSiteImage().image, 800, 500), jpeg(mockMobileSiteSvg(), 585, 1266)]) : [null, null];
  // the competitor reports' screenshots, as the server loads them (lib/summaries/deck.ts): the first two of each brief
  const shots: Record<string, SlideImage> = {};
  for (const shot of run.report.sections.flatMap((x) => x.brief?.shots.slice(0, 2) ?? [])) {
    try {
      const { image } = competitorsApi('GET', pid, ['checks', shot.checkId, 'shot'], new URL(`http://mock/?path=${encodeURIComponent(shot.path)}`), null, 'mock@example.com', false) as { image: string };
      const j = await jpeg(image, 1280, 800);
      if (j) shots[`${shot.checkId}:${shot.path}`] = j;
    } catch { /* no screenshot: the slide goes without */ }
  }
  const d: DeckInput = { projectName, summaryName: s.name, report: run.report, site: { origin, desktop, mobile }, shots };
  const slug = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const name = `${slug(projectName)}-${slug(s.name)}-${run.period.from.slice(0, 10)}`;
  if (format === 'pdf') {
    const { deckHtml } = await import('../lib/summaries/html');
    const html = deckHtml(d, null).replace('</body>', '<script>addEventListener("load", () => setTimeout(print, 300))</script></body>');
    return { url: null, content: base64(new TextEncoder().encode(html)), filename: `${name}.html` };
  }
  const { buildDeck } = await import('../lib/summaries/pptx');
  return { url: null, content: base64(await buildDeck(d)), filename: `${name}.pptx` };
}

function base64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
