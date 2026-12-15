import type { CompetitorComparison, CompetitorItem, CompetitorTopic, CompetitorWatchState, TopicCoverage, TopicStanding } from '../api/contract';
import { uuidOf } from './rng';

/**
 * Topics and comparisons in mock mode (the contract's "Topics" section), for mock/competitors.ts. The demo (Acme,
 * handmade ceramics) starts with eleven topics and a comparison on them; other projects start without. A comparison
 * runs for ~6 s; like the backend, a competitor's yes or partly holds only with an item of its ledger behind it.
 */
export const COMPARE_MS = 6000;
const MAX_TOPICS = 20;

export interface MockComparison extends CompetitorComparison { topicsKey: string; ledgerKey: string; newTopics: CompetitorTopic[] }
export interface TopicsProj {
  topics?: CompetitorTopic[];
  comparisons?: MockComparison[]; // oldest first
  ledger: Record<string, CompetitorItem[]>;
  competitors: Array<{ id: string; name: string }>;
  seq: number;
}
export class TopicsMockError extends Error { constructor(public status: number, m: string) { super(m); } }

const iso = (ms: number) => new Date(ms).toISOString();
const topicsKey = (ts: CompetitorTopic[]) => JSON.stringify(ts.map((t) => [t.id, t.name, t.description ?? '']).sort());
const ledgerKey = (p: TopicsProj, ids: string[]) => JSON.stringify(ids.filter((id) => p.ledger[id]?.length).sort().map((id) => [id, p.ledger[id].map((i) => [i.key, i.text, i.you ?? '']).sort()]));

// ---------------------------------------------------------------- the demo

const T = (n: number) => uuidOf(8, n);
type J = [TopicCoverage, string, string[]?];
const DEMO: Array<{ name: string; description: string; you: [TopicCoverage, string]; by: Record<string, J> }> = [
  { name: 'Beginner workshops', description: 'Classes where people throw or shape their own pottery', you: ['yes', 'Acme runs weekend wheel classes for beginners.'],
    by: { c: ['yes', 'Three-hour weekend throwing workshops, at most eight people.', ['prod-workshop', 'price-workshop']], k: ['no', 'Sells finished pieces only.'], g: ['partly', 'Painting sessions, not throwing.', ['prod-paint']] } },
  { name: 'Paint-your-own pottery', description: 'Sessions or kits where people glaze or paint ready-made pieces', you: ['no', 'Nothing on Acme’s pages about painting sessions or kits.'],
    by: { c: ['no', 'Not on their site.'], k: ['no', 'Not on their site.'], g: ['yes', 'Date-night painting sessions and DIY kits at home.', ['prod-paint', 'prod-diy', 'price-paint']] } },
  { name: 'Corporate gifting and logos', description: 'Custom pieces with a company’s logo, or gift sets for businesses', you: ['no', 'Acme’s company context lists no business offer.'],
    by: { c: ['no', 'Not on their site.'], k: ['yes', 'Mugs engraved with a company logo.', ['prod-custom']], g: ['yes', 'Corporate gift sets from 20 pieces.', ['prod-corporate']] } },
  { name: 'Restaurant and café tableware', description: 'Supplying tableware to restaurants, cafés and hotels', you: ['partly', 'Acme mentions one café customer, with no offer for the trade.'],
    by: { c: ['yes', 'Supplies Restaurang Hamnen and Café Linné.', ['cust-rest']], k: ['yes', 'Breakfast dishes for Hotel Skansen.', ['cust-hotel']], g: ['partly', 'A tile wall for a café, not tableware.', ['cust-cafe']] } },
  { name: 'Subscriptions', description: 'Recurring deliveries, such as a mug of the month', you: ['no', 'No subscription on Acme’s shop.'],
    by: { c: ['yes', 'A “Mug of the Month” subscription.', ['prod-subscription']], k: ['no', 'Not on their site.'], g: ['no', 'Not on their site.'] } },
  { name: 'Free shipping and returns', description: 'Delivery without a fee above a minimum, and free returns', you: ['yes', 'Free shipping over SEK 500 on Acme’s shipping page.'],
    by: { c: ['yes', 'Free shipping over SEK 600.', ['offer-ship']], k: ['yes', 'Free returns within 30 days.', ['offer-return']], g: ['unknown', 'Their site says nothing about delivery.'] } },
  { name: 'Handmade in Sweden', description: 'Every piece made by hand, locally', you: ['yes', 'Acme’s about page says every piece is thrown in Stockholm.'],
    by: { c: ['yes', 'Thrown and glazed by hand in Gothenburg.', ['claim-hand', 'pos-local']], k: ['unknown', 'Designed in Malmö; where it’s made isn’t said.'], g: ['partly', 'Says it fires every piece twice, not who makes them.', ['claim-fire']] } },
  { name: 'Dishwasher-safe stoneware', description: 'Pieces said to survive the dishwasher, microwave and oven', you: ['yes', 'Acme’s care page says all stoneware is dishwasher safe.'],
    by: { c: ['unknown', 'Not stated.'], k: ['yes', 'Dishwasher, microwave and oven safe.', ['claim-safe']], g: ['unknown', 'Not stated.'] } },
  { name: 'Custom glaze colours', description: 'Choosing or matching a glaze colour to order', you: ['unknown', 'Acme’s pages don’t say whether colours can be ordered.'],
    by: { c: ['no', 'Six fixed glazes.'], k: ['no', 'Two colours only.'], g: ['yes', 'Colours matched to your interior, 40 glazes.', ['pos-colour', 'prod-tiles']] } },
  { name: 'Gift cards', description: 'Gift cards to give a piece or a class', you: ['yes', 'Acme sells gift cards for workshops.'],
    by: { c: ['yes', 'Gift cards from SEK 300, by email.', ['offer-giftcards']], k: ['unknown', 'Not stated.'], g: ['unknown', 'Not stated.'] } },
  { name: 'Marketplace and social shops', description: 'Selling through Etsy, Instagram or other marketplaces', you: ['no', 'Acme sells only in its own shop.'],
    by: { c: ['no', 'Only its own shop.'], k: ['yes', 'Also an Etsy shop.', ['int-etsy']], g: ['yes', 'An Instagram shop.', ['int-insta']] } },
];
const DEMO_IDS: Record<string, string> = { c: uuidOf(7, 1), k: uuidOf(7, 2), g: uuidOf(7, 3) };

/** The demo's topics and a done comparison on them, two days old. */
export function seedDemoTopics(p: TopicsProj, now: number) {
  const at = now - 2 * 86400e3;
  p.topics = DEMO.map((d, i) => ({ id: T(i + 1), name: d.name, description: d.description, source: i === 6 ? 'manual' : 'suggested' }));
  const standings: TopicStanding[] = DEMO.map((d, i) => ({
    topicId: T(i + 1), you: { coverage: d.you[0], note: d.you[1] },
    competitors: Object.entries(DEMO_IDS).map(([k, id]) => checked(p, id, d.by[k] ?? ['unknown', 'Not stated.'])),
  }));
  const ids = Object.values(DEMO_IDS);
  p.comparisons = [{
    id: 'cmpr_1', trigger: 'report', requestedBy: null, status: 'done', suggested: true, standings, competitorIds: ids, stale: false, costUsd: 0.21, error: null,
    createdAt: iso(at), finishedAt: iso(at + COMPARE_MS), topicsKey: topicsKey(p.topics), ledgerKey: ledgerKey(p, ids), newTopics: [],
  }];
}

/** A competitor's judgment, kept only with an item of its ledger behind a yes or partly (as the backend does). */
function checked(p: TopicsProj, id: string, [coverage, note, keys = []]: J): TopicStanding['competitors'][number] {
  const have = new Set((p.ledger[id] ?? []).map((i) => i.key));
  const itemKeys = keys.filter((k) => have.has(k));
  const cov = (coverage === 'yes' || coverage === 'partly') && !itemKeys.length ? 'unknown' : coverage;
  return { competitorId: id, coverage: cov, note, itemKeys: cov === 'yes' || cov === 'partly' ? itemKeys : [] };
}

// ---------------------------------------------------------------- other projects

const GENERIC: Array<[string, string]> = [
  ['Core product range', 'The main things they sell'], ['Workshops and services', 'Classes, help or services besides products'],
  ['Delivery and returns', 'How and on what terms they deliver'], ['Business customers', 'Offers for companies and the trade'],
  ['Sustainability', 'Materials, sourcing and environmental claims'], ['Online marketplaces', 'Selling through marketplaces and social shops'],
];
/** A made-up but steady judgment from the topic's and item's text. */
function judge(p: TopicsProj, t: CompetitorTopic, id: string): TopicStanding['competitors'][number] {
  const items = p.ledger[id] ?? [];
  const n = [...(t.name + id)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
  if (!items.length || n % 4 === 3) return { competitorId: id, coverage: 'unknown', note: 'Their site doesn’t say.', itemKeys: [] };
  if (n % 4 === 2) return { competitorId: id, coverage: 'no', note: 'Nothing on their site about it.', itemKeys: [] };
  const it = items[n % items.length];
  return { competitorId: id, coverage: n % 4 === 0 ? 'yes' : 'partly', note: it.text, itemKeys: [it.key] };
}

// ---------------------------------------------------------------- the routes' work

/** Completes a comparison that has run its time. Returns true when something changed. */
export function settleCompare(p: TopicsProj, now: number): boolean {
  const c = p.comparisons?.at(-1);
  if (!c || (c.status !== 'queued' && c.status !== 'running')) return false;
  const t0 = Date.parse(c.createdAt);
  if (now < t0 + COMPARE_MS) { c.status = now >= t0 + 1200 ? 'running' : 'queued'; return false; }
  const topics = (p.topics ??= []);
  for (const t of c.newTopics) if (topics.length < MAX_TOPICS && !topics.some((x) => x.name.toLowerCase() === t.name.toLowerCase())) topics.push(t);
  const ids = p.competitors.map((x) => x.id).filter((id) => p.ledger[id]?.length);
  const prev = new Map((p.comparisons?.filter((x) => x.status === 'done').at(-1)?.standings ?? []).map((s) => [s.topicId, s]));
  c.standings = topics.map((t, i) => prev.get(t.id) && !c.newTopics.length ? prev.get(t.id)! : {
    topicId: t.id,
    you: i % 3 === 0 ? { coverage: 'no' as const, note: 'Nothing on your pages about it.' } : { coverage: 'yes' as const, note: 'Your pages say so.' },
    competitors: ids.map((id) => judge(p, t, id)),
  });
  // a competitor added since gets judged too
  for (const s of c.standings) for (const id of ids) if (!s.competitors.some((x) => x.competitorId === id)) s.competitors.push(judge(p, topics.find((t) => t.id === s.topicId)!, id));
  Object.assign(c, { status: 'done', competitorIds: ids, costUsd: 0.18, finishedAt: iso(t0 + COMPARE_MS), topicsKey: topicsKey(topics), ledgerKey: ledgerKey(p, ids) });
  return true;
}

export function topicState(p: TopicsProj, now: number): Pick<CompetitorWatchState, 'topics' | 'comparison' | 'standing'> {
  void now;
  const topics = p.topics ?? [];
  const ids = p.competitors.map((x) => x.id);
  const view = (c: MockComparison): CompetitorComparison => {
    const { topicsKey: tk, ledgerKey: lk, newTopics: _n, ...rest } = c;
    return { ...rest, stale: c.status === 'done' && (tk !== topicsKey(topics) || lk !== ledgerKey(p, ids)) };
  };
  const all = p.comparisons ?? [];
  const last = all.at(-1), done = all.filter((c) => c.status === 'done').at(-1);
  return { topics, comparison: last ? view(last) : null, standing: done ? view(done) : null };
}

export function startCompare(p: TopicsProj, email: string | null, trigger: CompetitorComparison['trigger'], suggest: boolean | undefined, now: number) {
  const all = (p.comparisons ??= []);
  if (all.some((c) => c.status === 'queued' || c.status === 'running')) throw new TopicsMockError(409, 'A comparison is running already');
  if (!Object.values(p.ledger).some((l) => l.length)) throw new TopicsMockError(409, 'Check your competitors first: a comparison reads what their sites say');
  const topics = p.topics ?? [];
  const sug = suggest ?? !topics.length;
  if (!sug && !topics.length) throw new TopicsMockError(409, 'Add a topic first, or ask for suggestions');
  p.seq += 1;
  const taken = new Set(topics.map((t) => t.name.toLowerCase()));
  const pool = [...DEMO.map((d) => [d.name, d.description] as [string, string]), ...GENERIC].filter(([n]) => !taken.has(n.toLowerCase()));
  const newTopics: CompetitorTopic[] = sug ? pool.slice(0, Math.min(topics.length ? 3 : 8, MAX_TOPICS - topics.length)).map(([name, description], i) => ({ id: `tpc_${p.seq}_${i}`, name, description, source: 'suggested' })) : [];
  all.push({
    id: `cmpr_${p.seq}`, trigger, requestedBy: email, status: 'queued', suggested: sug, standings: [], competitorIds: [], stale: false, costUsd: null, error: null,
    createdAt: iso(now), finishedAt: null, topicsKey: '', ledgerKey: '', newTopics,
  });
}

export function saveTopics(p: TopicsProj, email: string, raw: unknown, now: number) {
  if (!Array.isArray(raw)) throw new TopicsMockError(400, 'topics must be a list');
  if (raw.length > MAX_TOPICS) throw new TopicsMockError(400, `At most ${MAX_TOPICS} topics`);
  const old = new Map((p.topics ?? []).map((t) => [t.id, t]));
  const names = new Set<string>();
  const next: CompetitorTopic[] = raw.map((t: { id?: string; name?: string; description?: string | null }, i) => {
    const name = String(t?.name ?? '').replace(/\s+/g, ' ').trim();
    if (name.length < 2) throw new TopicsMockError(400, 'Each topic needs a name');
    if (names.has(name.toLowerCase())) throw new TopicsMockError(400, `“${name}” is in the list twice`);
    names.add(name.toLowerCase());
    const was = t?.id ? old.get(t.id) : undefined;
    return { id: was?.id ?? `tpc_${now}_${i}`, name, description: String(t?.description ?? '').trim() || null, source: was?.source ?? 'manual' };
  });
  const changed = topicsKey(next) !== topicsKey(p.topics ?? []);
  p.topics = next;
  if (changed && next.length) { try { startCompare(p, email, 'topics', false, now); } catch { /* the page says it's out of date */ } }
}
