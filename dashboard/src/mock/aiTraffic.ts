import type { AiSourceId, AiTrafficReport, AiTrafficRow } from '../api/contract';
import { aiSourceLabel, aiSourceOfHost } from '../lib/aiSources';
import { totalsFor } from './data';
import { rate, rnd } from './rng';
import { PAGES, REFERRERS } from './universe';

/** GET /ai-traffic in mock mode: the AI sources among the mock referrers, with the same session counts as the ai_source breakdown. */

const DAY = 86400e3;
const BUCKETS = [60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400];
// as backend lib/aiTraffic.ts AI_TRAFFIC_LIMITATIONS
const LIMITATIONS = [
  'Only visits that arrive with a referrer or utm_source from a known AI assistant are counted. Links copied out of an assistant, and some apps, send no referrer: those visits count as direct traffic.',
  'Google AI Overviews and AI Mode can\'t be told apart from regular Google results, so they count as organic search. The same goes for Copilot answers on bing.com and Grok inside x.com.',
  'WGO doesn\'t know which question or answer sent a visit, or how often an assistant mentioned the site without anyone clicking.',
  'AI crawlers and agents that don\'t run JavaScript are never seen. Agentic browsers that do may be recognised as bots and left out.',
];

interface Shape { ppv: number; durS: number; bounce: number; conv: number }

/** Conversion rates scale per goal, so picking another goal changes them. */
let goalScale = 1;

function row(key: AiTrafficRow['key'], label: string, sessions: number, s: Shape, withGoal: boolean): AiTrafficRow {
  const bounces = Math.round(sessions * s.bounce), conversions = withGoal ? Math.round(sessions * s.conv * goalScale) : null;
  return {
    key, label, sessions, visitors: Math.round(sessions * 0.81),
    pageviewsPerSession: sessions ? s.ppv : null, avgDurationMs: sessions ? s.durS * 1000 : null,
    bounces, bounceRate: sessions ? bounces / sessions : null,
    conversions, conversionRate: conversions == null || !sessions ? null : conversions / sessions,
  };
}

export function aiTraffic(fromMs: number, toMs: number, goal: { id: string; name: string } | null, retentionDays: number, now: number): AiTrafficReport {
  const rawStart = now - retentionDays * DAY;
  const from = Math.max(fromMs, rawStart);
  const total = sessionsIn(from, toMs);
  const tw = REFERRERS.reduce((a, c) => a + c.w, 0);
  const withGoal = !!goal;
  goalScale = goal ? 0.4 + rnd([...goal.id].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 0), 41) * 1.2 : 1;

  const sources = REFERRERS.flatMap((s, i) => {
    const id = aiSourceOfHost(s.k);
    if (!id) return [];
    const sessions = Math.round(total * s.w / tw * (0.9 + rnd(i, 7) * 0.2));
    const shape = { ppv: 2.1 + rnd(i, 11) * 1.2, durS: 70 + rnd(i, 12) * 110, bounce: 0.28 + rnd(i, 13) * 0.2, conv: 0.05 + rnd(i, 14) * 0.05 };
    return [row(id, aiSourceLabel(id), sessions, shape, withGoal)];
  }).sort((a, b) => b.sessions - a.sessions);

  const sum = (k: 'sessions' | 'visitors' | 'bounces') => sources.reduce((a, r) => a + r[k], 0);
  const aiSessions = sum('sessions');
  const weighted = (k: 'pageviewsPerSession' | 'avgDurationMs') => (aiSessions ? sources.reduce((a, r) => a + (r[k] ?? 0) * r.sessions, 0) / aiSessions : null);
  const aiConv = withGoal ? sources.reduce((a, r) => a + (r.conversions ?? 0), 0) : null;
  const ai: AiTrafficRow = {
    key: 'ai', label: 'All AI assistants', sessions: aiSessions, visitors: sum('visitors'),
    pageviewsPerSession: weighted('pageviewsPerSession'), avgDurationMs: weighted('avgDurationMs'),
    bounces: sum('bounces'), bounceRate: aiSessions ? sum('bounces') / aiSessions : null,
    conversions: aiConv, conversionRate: aiConv == null || !aiSessions ? null : aiConv / aiSessions,
  };
  const google = REFERRERS.find((r) => r.k === 'google.com')!;
  const organic = row('organic', 'Organic search', Math.round(total * google.w / tw), { ppv: 1.9, durS: 64, bounce: 0.47, conv: 0.031 }, withGoal);
  const all = row('all', 'All traffic', total, { ppv: 2.6, durS: 92, bounce: 0.41, conv: 0.028 }, withGoal);

  // the series: each source's sessions spread over the buckets like the rest of the traffic
  const bucket = BUCKETS.find((b) => (toMs - fromMs) / 1000 / b <= 120) ?? 86400;
  const times: number[] = [];
  for (let t = Math.floor(from / 1000 / bucket) * bucket * 1000; t < toMs; t += bucket * 1000) times.push(t);
  const weights = times.map((t) => rate(t + bucket * 500));
  const ws = weights.reduce((a, w) => a + w, 0) || 1;
  const series = times.map((t, i) => ({
    t: new Date(t).toISOString(),
    sessions: Object.fromEntries(sources.map((s, j) => [s.key, Math.round(s.sessions * weights[i] / ws * (0.7 + rnd(i, j, 21) * 0.6))])) as Partial<Record<AiSourceId, number>>,
  }));

  // landing pages: AI visits land on content more than on the cart
  const pw = PAGES.map((p) => ({ ...p, w: p.path.startsWith('/blog') || p.path.startsWith('/docs') || p.path.startsWith('/products') ? p.w * 2.5 : p.path === '/cart' || p.path === '/checkout' || p.path === '/account' ? 0 : p.w }));
  const ptw = pw.reduce((a, p) => a + p.w, 0);
  const landingPages = pw.filter((p) => p.w > 0).map((p, i) => {
    const sessions = Math.round(aiSessions * p.w / ptw * (0.85 + rnd(i, 31) * 0.3));
    const source = (p.path.startsWith('/docs') && sources.some((s) => s.key === 'perplexity') ? 'perplexity' : sources[0]?.key ?? 'chatgpt') as AiSourceId;
    return { path: p.path, sessions, bounces: Math.round(sessions * (0.25 + rnd(i, 32) * 0.3)), conversions: withGoal ? Math.round(sessions * (0.03 + rnd(i, 33) * 0.08) * goalScale) : null, source };
  }).filter((p) => p.sessions > 0).sort((a, b) => b.sessions - a.sessions);

  const rawFrom = from > fromMs ? new Date(Math.min(from, toMs)).toISOString() : null;
  const limitations = [...LIMITATIONS];
  if (rawFrom) limitations.push(`Raw events start at ${rawFrom.slice(0, 16).replace('T', ' ')} UTC, so these numbers start there too. The Overview's AI breakdown covers longer ranges, as visit counts only.`);
  return {
    range: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() }, rawFrom, goal, bucketSeconds: bucket,
    sources, ai, organic, all, series, landingPages, limitations,
  };
}

const sessionsIn = (from: number, toMs: number) => (from < toMs ? totalsFor(from, toMs).sessions : 0);
