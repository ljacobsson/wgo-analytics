import type {
  AiCitationReport, AiCompetitor, AiCompetitorEntity, AiCompetitorReport, AiIssue, AiIssueReport, AiModelChange, AiProviderId, AiRate, AiResponse,
  AiResponseStatus, AiSentiment, AiVisibility, AiVisibilityMetrics,
} from '../../contract';
import { query } from '../db';
import { HttpError } from '../http';
import { isUuid } from '../projects';
import { inList, rawQuery } from '../store/duck';
import { isProviderId } from './providers';
import { country, language } from './settings';

/**
 * What the providers answered (ai_responses, ai_citations; Parquet, read with DuckDB): the answers themselves, and
 * the visibility and citation reports over them. Every rate says what it's a share of, and a rate over fewer than
 * MIN_ANSWERS answers is null: with five answers, one more mention moves it by 20 points.
 */

type Q = Record<string, string | undefined>;
const DAY = 86_400_000;
const DEFAULT_DAYS = 30, MAX_DAYS = 400;
export const MIN_ANSWERS = 5;
const TOP = 50;

export const VISIBILITY_LIMITATIONS = [
  'Answers come from the providers’ APIs with web search. The apps people use can answer differently: they know the person, remember earlier chats and may use other models.',
  'A mention is the brand’s name, an alias or a domain in the answer’s text, as written. A misspelling isn’t found, and a mention isn’t a recommendation: the answer may mention the brand to advise against it.',
  'A rank is only given when the answer is a numbered list.',
  'Recommended, tone and possible inaccuracies are the agents’ model’s reading of each answer (when classifying is on in Setup), kept only with quotes found word for word in the answer. A model can misread an answer: check the quotes.',
  'Each question was asked once per run: answers vary from one asking to the next, so compare over several runs.',
];

export const rate = (numerator: number, denominator: number): AiRate =>
  ({ numerator, denominator, rate: denominator >= MIN_ANSWERS ? Math.round((numerator / denominator) * 1e4) / 1e4 : null });

/** The window and filters of a request, as SQL over ai_responses (aliased `r`) and its parameters ($1 from, $2 to). */
function scope(q: Q, now = Date.now()): { from: Date; to: Date; where: string; params: unknown[] } {
  const to = q.to ? new Date(q.to) : new Date(now);
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - DEFAULT_DAYS * DAY);
  if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime())) throw new HttpError(400, 'Invalid from/to');
  if (from >= to) throw new HttpError(400, '`from` must be before `to`');
  if (to.getTime() - from.getTime() > MAX_DAYS * DAY) throw new HttpError(400, `Range too large (max ${MAX_DAYS} days)`);
  const params: unknown[] = [from, to];
  const where = ['r.ts >= $1', 'r.ts < $2'];
  const eq = (col: string, v: unknown) => { params.push(v); where.push(`r.${col} = $${params.length}`); };
  if (q.provider) {
    if (!isProviderId(q.provider)) throw new HttpError(400, 'Unknown provider');
    eq('provider', q.provider);
  }
  if (q.model) eq('model', q.model.slice(0, 100));
  if (q.topic) eq('topic', q.topic.slice(0, 80));
  if (q.language) eq('language', language(q.language));
  if (q.market) eq('market', country(q.market));
  if (q.promptId) {
    if (!isUuid(q.promptId)) throw new HttpError(400, 'promptId must be a question id');
    eq('prompt_id', q.promptId.toLowerCase());
  }
  return { from, to, where: where.join(' AND '), params };
}

/** The latest analysis of each answer: analysing it again adds a row with the same id (the table's key includes analysis_version). */
export const latest = (where: string) => `
  SELECT * FROM ai_responses r WHERE ${where}
  QUALIFY row_number() OVER (PARTITION BY r.id ORDER BY r.analysis_version DESC NULLS LAST) = 1`;

/**
 * Each answer's citations from its latest analysis: analysing it again writes them again with that analysis_version
 * (NULL: the first). `where` is over ai_citations aliased `ci`.
 */
export const latestCitations = (where: string) => `
  SELECT * FROM ai_citations ci WHERE ${where}
  QUALIFY dense_rank() OVER (PARTITION BY ci.response_id ORDER BY coalesce(ci.analysis_version, 0) DESC) = 1`;

/** An answer's stored entity facts (analyze.ts EntityFacts, and analysis.ts's classification); null before analysis version 2. */
interface StoredEntity { id: string; mentioned: boolean; cited: boolean; rank: number | null; recommended?: boolean; sentiment?: AiSentiment; evidence?: string[] }
const entitiesOf = (v: unknown): StoredEntity[] | null => {
  if (v == null) return null;
  try {
    const list = typeof v === 'string' ? JSON.parse(v) : v;
    return Array.isArray(list) ? list as StoredEntity[] : null;
  } catch {
    return null;
  }
};
/** DuckDB's type for the entities JSON, to unnest it. */
export const ENTITIES_TYPE = `'[{"id":"VARCHAR","mentioned":"BOOLEAN","cited":"BOOLEAN","rank":"INTEGER","recommended":"BOOLEAN","sentiment":"VARCHAR"}]'`;

// ---------------------------------------------------------------- visibility

interface GroupRow {
  g: 'all' | 'provider' | 'model' | 'topic' | 'language' | 'market' | 'prompt' | 'series' | 'model_series' | 'version' | 'failed' | 'sentiment';
  k1: string | null; k2: string | null; k3: string | null; t: number | null;
  n: number; m: number | null; c: number | null; s: number; q: number; ra: number | null; rn: number; rc: number | null; rd: number;
}

const metricsOf = (r: GroupRow | undefined): AiVisibilityMetrics => {
  const n = r?.n ?? 0;
  return {
    responses: n,
    mentioned: rate(r?.m ?? 0, n),
    cited: rate(r?.c ?? 0, n),
    sourced: rate(r?.s ?? 0, n),
    searched: rate(r?.q ?? 0, n),
    rank: { average: r?.ra == null ? null : Math.round(r.ra * 100) / 100, n: r?.rn ?? 0 },
    recommended: rate(r?.rc ?? 0, r?.rd ?? 0),
  };
};

const SENTIMENTS: AiSentiment[] = ['positive', 'neutral', 'negative', 'mixed'];
const MAX_ISSUES = 20;

/** GET …/ai-search/visibility */
export async function visibility(pid: string, q: Q, now = Date.now()): Promise<AiVisibility> {
  const s = scope(q, now);
  const agg = `count(*)::INTEGER AS n, sum(brand_mentioned)::INTEGER AS m, sum(brand_cited)::INTEGER AS c,
    (count(*) FILTER (WHERE sourced))::INTEGER AS s, (count(*) FILTER (WHERE search_calls > 0))::INTEGER AS q,
    avg(brand_rank)::DOUBLE AS ra, count(brand_rank)::INTEGER AS rn, sum(brand_recommended)::INTEGER AS rc, count(brand_recommended)::INTEGER AS rd`;
  const zero = 'NULL, NULL, 0, 0, NULL, 0, NULL, 0';
  const issuesQuery = rawQuery<{ id: string; prompt_id: string; prompt: string; provider: string; model: string; ts: Date; issues: unknown }>(pid, s, `
    SELECT id, prompt_id, prompt, provider, model, ts, issues FROM (${latest(s.where)})
     WHERE status <> 'failed' AND issues IS NOT NULL AND json_array_length(issues) > 0 ORDER BY ts DESC, id LIMIT ${MAX_ISSUES}`, s.params);
  const rows = await rawQuery<GroupRow>(pid, s, `
    WITH r AS (${latest(s.where)}),
    o AS (SELECT DISTINCT response_id FROM (${latestCitations('ci.ts >= $1 AND ci.ts < $2')}) WHERE own = 1),
    a AS (SELECT r.*, o.response_id IS NOT NULL AS sourced FROM r LEFT JOIN o ON o.response_id = r.id
           WHERE r.status <> 'failed' AND r.analysis_version IS NOT NULL)
    SELECT 'all' AS g, NULL::VARCHAR AS k1, NULL::VARCHAR AS k2, NULL::VARCHAR AS k3, NULL::BIGINT AS t, ${agg} FROM a
    UNION ALL SELECT 'provider', provider, NULL, NULL, NULL, ${agg} FROM a GROUP BY provider
    UNION ALL SELECT 'model', provider, model, NULL, NULL, ${agg} FROM a GROUP BY provider, model
    UNION ALL SELECT 'topic', topic, NULL, NULL, NULL, ${agg} FROM a GROUP BY topic
    UNION ALL SELECT 'language', language, NULL, NULL, NULL, ${agg} FROM a GROUP BY language
    UNION ALL SELECT 'market', market, NULL, NULL, NULL, ${agg} FROM a GROUP BY market
    UNION ALL SELECT 'prompt', prompt_id, arg_max(prompt, ts), NULL, NULL, ${agg} FROM a GROUP BY prompt_id
    UNION ALL SELECT 'series', NULL, NULL, NULL, epoch_ms(date_trunc('day', ts)), ${agg} FROM a GROUP BY date_trunc('day', ts)
    UNION ALL SELECT 'model_series', provider, model, NULL, epoch_ms(date_trunc('day', ts)), ${agg} FROM a GROUP BY provider, model, date_trunc('day', ts)
    UNION ALL SELECT 'version', provider, model, model_version, epoch_ms(min(ts)), count(*)::INTEGER, ${zero} FROM r
      GROUP BY provider, model, model_version
    UNION ALL SELECT 'failed', NULL, NULL, NULL, NULL, count(*)::INTEGER, ${zero} FROM r WHERE status = 'failed'
    UNION ALL SELECT 'sentiment', sentiment, NULL, NULL, NULL, count(*)::INTEGER, ${zero} FROM a WHERE sentiment IS NOT NULL GROUP BY sentiment`, s.params);
  const issueRows = await issuesQuery;
  const of = (g: GroupRow['g']) => rows.filter((r) => r.g === g).sort((a, b) => b.n - a.n || String(a.k1).localeCompare(String(b.k1)));
  return {
    from: s.from.toISOString(),
    to: s.to.toISOString(),
    ...metricsOf(of('all')[0]),
    failed: of('failed')[0]?.n ?? 0,
    byProvider: of('provider').map((r) => ({ provider: r.k1 as AiProviderId, ...metricsOf(r) })),
    byModel: of('model').map((r) => ({ provider: r.k1 as AiProviderId, model: r.k2 ?? '', ...metricsOf(r) })),
    byTopic: of('topic').map((r) => ({ topic: r.k1, ...metricsOf(r) })),
    byLanguage: of('language').map((r) => ({ language: r.k1, ...metricsOf(r) })),
    byMarket: of('market').map((r) => ({ market: r.k1, ...metricsOf(r) })),
    byPrompt: of('prompt').map((r) => ({ promptId: r.k1 ?? '', prompt: r.k2 ?? '', ...metricsOf(r) })),
    series: {
      bucketSeconds: 86400,
      points: pointsOf(of('series')),
      byModel: of('model').map((m) => ({
        provider: m.k1 as AiProviderId, model: m.k2 ?? '',
        points: pointsOf(rows.filter((r) => r.g === 'model_series' && r.k1 === m.k1 && r.k2 === m.k2)),
      })),
    },
    modelChanges: modelChanges(rows.filter((r) => r.g === 'version')),
    classified: of('all')[0]?.rd ?? 0,
    sentiment: Object.fromEntries(SENTIMENTS.map((x) => [x, of('sentiment').find((r) => r.k1 === x)?.n ?? 0])) as Record<AiSentiment, number>,
    issues: issueRows.flatMap((r) => (issuesOf(r.issues) ?? []).map((i): AiIssueReport => ({
      ...i, responseId: r.id, promptId: r.prompt_id, prompt: r.prompt, provider: r.provider as AiProviderId, model: r.model, at: new Date(r.ts).toISOString(),
    }))).slice(0, MAX_ISSUES),
    limitations: VISIBILITY_LIMITATIONS,
  };
}

const issuesOf = (v: unknown): AiIssue[] | null => {
  if (v == null) return null;
  try {
    const list = typeof v === 'string' ? JSON.parse(v) : v;
    return Array.isArray(list) ? list as AiIssue[] : null;
  } catch {
    return null;
  }
};

const pointsOf = (rows: GroupRow[]) =>
  [...rows].sort((a, b) => a.t! - b.t!).map((r) => ({ t: new Date(r.t!).toISOString(), responses: r.n, mentioned: r.m ?? 0, cited: r.c ?? 0 }));

const MAX_CHANGES = 20;
/**
 * The model changes of a window, from each (provider, model, model_version)'s first answer in it: each version first
 * seen after another of the same model is a 'version' change, and a model first answering after the window's first
 * day was 'added' (failed questions count as asked: they report no version). A version seen again later (a provider
 * switching back) isn't marked twice.
 */
export function modelChanges(versions: Array<Pick<GroupRow, 'k1' | 'k2' | 'k3' | 't'>>): AiModelChange[] {
  if (!versions.length) return [];
  const firstDay = Math.floor(Math.min(...versions.map((v) => v.t!)) / DAY);
  const models = new Map<string, Array<Pick<GroupRow, 'k1' | 'k2' | 'k3' | 't'>>>();
  for (const v of versions) {
    const k = `${v.k1}\u0000${v.k2}`;
    models.set(k, [...(models.get(k) ?? []), v]);
  }
  const out: AiModelChange[] = [];
  for (const list of models.values()) {
    list.sort((a, b) => a.t! - b.t! || String(a.k3).localeCompare(String(b.k3)));
    const at = (t: number) => new Date(t).toISOString();
    const [first] = list;
    const base = { provider: first.k1 as AiProviderId, model: first.k2 ?? '' };
    if (Math.floor(first.t! / DAY) > firstDay) out.push({ at: at(first.t!), kind: 'added', ...base, from: null, to: first.k3 });
    // versions the provider didn't report don't make a change
    const known = list.filter((v) => v.k3 != null);
    for (let i = 1; i < known.length; i++) out.push({ at: at(known[i].t!), kind: 'version', ...base, from: known[i - 1].k3, to: known[i].k3 });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at) || a.model.localeCompare(b.model)).slice(-MAX_CHANGES);
}

// ---------------------------------------------------------------- citations

async function competitorsOf(pid: string): Promise<AiCompetitor[]> {
  const [r] = await query<{ competitors: AiCompetitor[] | null }>('SELECT competitors FROM ai_search_settings WHERE project_id = $1', [pid]);
  return r?.competitors ?? [];
}

interface CiteRow {
  g: 'total' | 'domain' | 'page' | 'competitor';
  k: string | null; path: string | null; title: string | null; own: boolean | null; comp: string | null;
  n: number; inline: number;
}

/** GET …/ai-search/citations */
export async function citations(pid: string, q: Q, now = Date.now()): Promise<AiCitationReport> {
  const s = scope(q, now);
  const [rows, competitors] = await Promise.all([rawQuery<CiteRow>(pid, s, `
    WITH r AS (SELECT id FROM (${latest(s.where)}) WHERE status <> 'failed'),
    c AS (SELECT ci.* FROM (${latestCitations('ci.ts >= $1 AND ci.ts < $2')}) ci JOIN r ON r.id = ci.response_id)
    SELECT 'total' AS g, NULL::VARCHAR AS k, NULL::VARCHAR AS path, NULL::VARCHAR AS title, NULL::BOOLEAN AS own, NULL::VARCHAR AS comp,
           (SELECT count(*) FROM r)::INTEGER AS n, (SELECT count(DISTINCT response_id) FROM c)::INTEGER AS inline
    UNION ALL SELECT * FROM (
      SELECT 'domain', host, NULL, NULL, bool_or(own = 1), any_value(competitor_id), count(DISTINCT response_id)::INTEGER,
             (count(DISTINCT response_id) FILTER (WHERE inline = 1))::INTEGER
        FROM c GROUP BY host ORDER BY 7 DESC, 2 LIMIT ${TOP})
    UNION ALL SELECT * FROM (
      SELECT 'page', url, any_value(path), arg_max(title, ts), true, NULL, count(DISTINCT response_id)::INTEGER,
             (count(DISTINCT response_id) FILTER (WHERE inline = 1))::INTEGER
        FROM c WHERE own = 1 GROUP BY url ORDER BY 7 DESC, 2 LIMIT ${TOP})
    UNION ALL SELECT 'competitor', competitor_id, NULL, NULL, false, competitor_id, count(DISTINCT response_id)::INTEGER,
             (count(DISTINCT response_id) FILTER (WHERE inline = 1))::INTEGER
        FROM c WHERE competitor_id IS NOT NULL GROUP BY competitor_id`, s.params), competitorsOf(pid)]);
  const total = rows.find((r) => r.g === 'total');
  const n = total?.n ?? 0;
  const share = (x: number) => rate(x, n).rate;
  const names = new Map(competitors.map((c) => [c.id, c.name]));
  const of = (g: CiteRow['g']) => rows.filter((r) => r.g === g).sort((a, b) => b.n - a.n || String(a.k).localeCompare(String(b.k)));
  return {
    from: s.from.toISOString(),
    to: s.to.toISOString(),
    responses: n,
    citing: total?.inline ?? 0,
    domains: of('domain').map((r) => ({
      host: r.k ?? '', own: !!r.own, competitorId: r.comp, competitor: r.comp ? names.get(r.comp) ?? null : null,
      responses: r.n, inline: r.inline, share: share(r.n),
    })),
    ownPages: of('page').map((r) => ({ url: r.k ?? '', path: r.path ?? '', title: r.title, responses: r.n, inline: r.inline })),
    // every competitor of the settings, cited or not (one deleted since is left out)
    competitors: competitors.map((c) => {
      const r = rows.find((x) => x.g === 'competitor' && x.k === c.id);
      return { id: c.id, name: c.name, responses: r?.n ?? 0, inline: r?.inline ?? 0, share: share(r?.n ?? 0) };
    }),
  };
}

// ---------------------------------------------------------------- competitors

export const COMPETITOR_LIMITATIONS = [
  'A competitor is mentioned when its name, another name of it or one of its domains is in the answer’s text, as written, like the brand.',
  'Share of voice is the share of all mentions (the brand’s and the competitors’) that are each one’s: it only compares the names in Setup, not every brand an answer names.',
  'Each one’s rates are over the answers analysed while it was in Setup: a competitor added later counts from then on.',
];

interface EntityRow {
  g: 'total' | 'entity' | 'topic' | 'model' | 'series';
  k1: string | null; k2: string | null; e: string | null; t: number | null;
  n: number; m: number; c: number; ra: number | null; rn: number; w: number; rc: number; rd: number;
}

/** GET …/ai-search/competitors */
export async function competitors(pid: string, q: Q, now = Date.now()): Promise<AiCompetitorReport> {
  const s = scope(q, now);
  const agg = `count(*)::INTEGER AS n, (count(*) FILTER (WHERE x.mentioned))::INTEGER AS m, (count(*) FILTER (WHERE x.cited))::INTEGER AS c,
    avg(x.rank)::DOUBLE AS ra, count(x.rank)::INTEGER AS rn, (count(*) FILTER (WHERE x.mentioned AND brand_mentioned = 0))::INTEGER AS w,
    (count(*) FILTER (WHERE x.recommended AND classified))::INTEGER AS rc, (count(*) FILTER (WHERE classified))::INTEGER AS rd`;
  const none = `NULL::VARCHAR AS k1, NULL::VARCHAR AS k2`;
  const [rows, comps, settings] = await Promise.all([rawQuery<EntityRow>(pid, s, `
    WITH r AS (${latest(s.where)}),
    a AS (SELECT * FROM r WHERE status <> 'failed' AND analysis_version IS NOT NULL),
    e AS (SELECT id AS rid, ts, topic, provider, model, brand_mentioned, issues IS NOT NULL AS classified, unnest(from_json(entities, ${ENTITIES_TYPE})) AS x
            FROM a WHERE entities IS NOT NULL)
    SELECT 'total' AS g, ${none}, NULL::VARCHAR AS e, NULL::BIGINT AS t,
           (count(*) FILTER (WHERE entities IS NOT NULL))::INTEGER AS n, (count(*) FILTER (WHERE entities IS NULL))::INTEGER AS m, 0 AS c, NULL::DOUBLE AS ra, 0 AS rn, 0 AS w,
           0 AS rc, 0 AS rd FROM a
    UNION ALL SELECT 'entity', ${none}, x.id, NULL, ${agg} FROM e GROUP BY x.id
    UNION ALL SELECT 'topic', topic, NULL, x.id, NULL, ${agg} FROM e GROUP BY topic, x.id
    UNION ALL SELECT 'model', provider, model, x.id, NULL, ${agg} FROM e GROUP BY provider, model, x.id
    UNION ALL SELECT 'series', NULL, NULL, x.id, epoch_ms(date_trunc('day', ts)), ${agg} FROM e GROUP BY date_trunc('day', ts), x.id
    UNION ALL SELECT 'topic', topic, NULL, '', NULL, count(DISTINCT rid)::INTEGER, 0, 0, NULL, 0, 0, 0, 0 FROM e GROUP BY topic
    UNION ALL SELECT 'model', provider, model, '', NULL, count(DISTINCT rid)::INTEGER, 0, 0, NULL, 0, 0, 0, 0 FROM e GROUP BY provider, model
    UNION ALL SELECT 'series', NULL, NULL, '', epoch_ms(date_trunc('day', ts)), count(DISTINCT rid)::INTEGER, 0, 0, NULL, 0, 0, 0, 0 FROM e GROUP BY date_trunc('day', ts)`,
  s.params), competitorsOf(pid), query<{ brand: string | null }>('SELECT brand FROM ai_search_settings WHERE project_id = $1', [pid])]);

  const total = rows.find((r) => r.g === 'total');
  const known = new Set(['brand', ...comps.map((c) => c.id)]);
  const of = (g: EntityRow['g']) => rows.filter((r) => r.g === g && (r.e === '' || known.has(r.e ?? '')));
  const byEntity = new Map(rows.filter((r) => r.g === 'entity').map((r) => [r.e!, r]));
  const allMentions = [...byEntity.entries()].filter(([id]) => known.has(id)).reduce((x, [, r]) => x + r.m, 0);
  const entity = (id: string, name: string, brand: boolean): AiCompetitorEntity => {
    const r = byEntity.get(id);
    const n = r?.n ?? 0;
    return {
      id, name, brand, responses: n, mentioned: rate(r?.m ?? 0, n), cited: rate(r?.c ?? 0, n),
      rank: { average: r?.ra == null ? null : Math.round(r.ra * 100) / 100, n: r?.rn ?? 0 },
      recommended: rate(r?.rc ?? 0, r?.rd ?? 0),
      shareOfVoice: n >= MIN_ANSWERS && allMentions > 0 ? Math.round(((r?.m ?? 0) / allMentions) * 1e4) / 1e4 : null,
      mentionedWithoutBrand: brand ? 0 : r?.w ?? 0,
    };
  };
  const others = comps.map((c) => entity(c.id, c.name, false)).sort((a, b) => b.mentioned.numerator - a.mentioned.numerator || a.name.localeCompare(b.name));

  /** Rows of one grouping, by their key: the answers ('' entity) and each entity's mention rate. */
  const grouped = (g: 'topic' | 'model' | 'series', key: (r: EntityRow) => string) => {
    const out = new Map<string, { first: EntityRow; n: number; m: Map<string, EntityRow> }>();
    for (const r of of(g)) {
      const k = key(r);
      const cur = out.get(k) ?? { first: r, n: 0, m: new Map() };
      if (r.e === '') cur.n = r.n; else cur.m.set(r.e!, r);
      out.set(k, cur);
    }
    return [...out.values()];
  };
  const mentionedOf = (m: Map<string, EntityRow>) => Object.fromEntries([...m].map(([id, r]) => [id, rate(r.m, r.n)]));
  return {
    from: s.from.toISOString(),
    to: s.to.toISOString(),
    responses: total?.n ?? 0,
    unanalysed: total?.m ?? 0,
    entities: [entity('brand', settings[0]?.brand || 'Your brand', true), ...others],
    byTopic: grouped('topic', (r) => r.k1 ?? '').sort((a, b) => b.n - a.n).map((x) => ({ topic: x.first.k1, responses: x.n, mentioned: mentionedOf(x.m) })),
    byModel: grouped('model', (r) => `${r.k1}/${r.k2}`).sort((a, b) => b.n - a.n)
      .map((x) => ({ provider: x.first.k1 as AiProviderId, model: x.first.k2 ?? '', responses: x.n, mentioned: mentionedOf(x.m) })),
    series: {
      bucketSeconds: 86400,
      points: grouped('series', (r) => String(r.t)).sort((a, b) => a.first.t! - b.first.t!)
        .map((x) => ({ t: new Date(x.first.t!).toISOString(), responses: x.n, mentioned: Object.fromEntries([...x.m].map(([id, r]) => [id, r.m])) })),
    },
    limitations: COMPETITOR_LIMITATIONS,
  };
}

// ---------------------------------------------------------------- latest per question

export interface LatestAnswer {
  promptId: string; provider: AiProviderId; model: string; at: string; status: AiResponseStatus;
  facts: { brandMentioned: boolean; brandCited: boolean; brandRank: number | null; competitorsMentioned: string[] | null } | null;
}

/** Each question's latest answer from each model in the window (MCP list_ai_prompts). */
export async function latestByPrompt(pid: string, q: Q, now = Date.now()): Promise<LatestAnswer[]> {
  const s = scope(q, now);
  const rows = await rawQuery<Pick<ResponseRow, 'prompt_id' | 'provider' | 'model' | 'ts' | 'status' | 'analysis_version' | 'brand_mentioned' | 'brand_cited' | 'brand_rank' | 'entities'>>(pid, s, `
    SELECT prompt_id, provider, model, ts, status, analysis_version, brand_mentioned, brand_cited, brand_rank, entities FROM (${latest(s.where)})
    QUALIFY row_number() OVER (PARTITION BY prompt_id, provider, model ORDER BY ts DESC, id) = 1
    ORDER BY prompt_id, provider, model`, s.params);
  return rows.map((r) => ({
    promptId: r.prompt_id, provider: r.provider as AiProviderId, model: r.model, at: new Date(r.ts).toISOString(), status: r.status,
    facts: r.analysis_version == null ? null : {
      brandMentioned: r.brand_mentioned === 1, brandCited: r.brand_cited === 1, brandRank: r.brand_rank,
      competitorsMentioned: entitiesOf(r.entities)?.filter((e) => e.id !== 'brand' && e.mentioned).map((e) => e.id) ?? null,
    },
  }));
}

// ---------------------------------------------------------------- answers

interface ResponseRow {
  id: string; run_id: string; prompt_id: string; prompt: string; topic: string | null; language: string | null; market: string | null;
  provider: string; model: string; model_version: string | null; status: AiResponseStatus; error_code: string | null; ts: Date;
  text: string | null; cost_usd: number | null; input_tokens: number | null; output_tokens: number | null; search_calls: number | null;
  latency_ms: number | null; analysis_version: number | null; brand_mentioned: number | null; brand_cited: number | null; brand_rank: number | null;
  entities: unknown; brand_recommended: number | null; sentiment: AiSentiment | null; classify_confidence: number | null; issues: unknown;
}
interface CitationRow { response_id: string; url: string; title: string | null; position: number; inline: number; own: number | null; competitor_id: string | null }

/**
 * GET …/ai-search/responses: newest first, `limit` (default 20, at most 100) before `before`. `ids`: only these
 * answers (up to 20, e.g. an AI search finding's refs), by default from the last 400 days.
 */
export async function responses(pid: string, q: Q, now = Date.now()): Promise<AiResponse[]> {
  const ids = q.ids ? q.ids.split(',').filter(Boolean) : [];
  if (ids.length > 20 || ids.some((i) => !isUuid(i))) throw new HttpError(400, 'ids must be up to 20 answer ids');
  const s = scope(ids.length && !q.from ? { ...q, from: new Date((q.to ? Date.parse(q.to) : now) - (MAX_DAYS - 1) * DAY).toISOString() } : q, now);
  const limit = Math.min(Math.max(Math.floor(Number(q.limit) || 20), 1), 100);
  let where = s.where;
  if (ids.length) where += ` AND r.id IN ${inList(s.params, ids.map((i) => i.toLowerCase()))}`;
  if (q.before) {
    const b = new Date(q.before);
    if (Number.isNaN(b.getTime())) throw new HttpError(400, 'Invalid before');
    s.params.push(b);
    where += ` AND r.ts < $${s.params.length}`;
  }
  const [rows, competitors] = await Promise.all([
    rawQuery<ResponseRow>(pid, s, `SELECT * FROM (${latest(where)}) ORDER BY ts DESC, id LIMIT ${limit}`, s.params),
    competitorsOf(pid),
  ]);
  const names = new Map(competitors.map((c) => [c.id, c.name]));
  const cites: CitationRow[] = [];
  if (rows.length) {
    const params: unknown[] = [s.from, s.to];
    cites.push(...await rawQuery<CitationRow>(pid, s,
      `SELECT response_id, url, title, position, inline, own, competitor_id
         FROM (${latestCitations(`ci.ts >= $1 AND ci.ts < $2 AND ci.response_id IN ${inList(params, rows.map((r) => r.id))}`)})
        QUALIFY row_number() OVER (PARTITION BY id) = 1 ORDER BY position`, params));
  }
  const bool = (v: number | null) => v === 1;
  return rows.map((r) => ({
    id: r.id, runId: r.run_id, promptId: r.prompt_id, prompt: r.prompt, topic: r.topic, language: r.language, market: r.market,
    provider: r.provider as AiProviderId, model: r.model, modelVersion: r.model_version, status: r.status, errorCode: r.error_code,
    at: new Date(r.ts).toISOString(), text: r.text, costUsd: r.cost_usd, inputTokens: r.input_tokens, outputTokens: r.output_tokens,
    searchCalls: r.search_calls, latencyMs: r.latency_ms,
    facts: r.analysis_version == null ? null : factsOf(r, names),
    citations: cites.filter((c) => c.response_id === r.id).map((c) => ({
      url: c.url, title: c.title, position: c.position, inline: c.inline === 1, own: c.own == null ? null : c.own === 1, competitorId: c.competitor_id,
    })),
  }));
}

function factsOf(r: ResponseRow, names: Map<string, string>): NonNullable<AiResponse['facts']> {
  const entities = entitiesOf(r.entities);
  const issues = issuesOf(r.issues);
  return {
    brandMentioned: r.brand_mentioned === 1, brandCited: r.brand_cited === 1, brandRank: r.brand_rank, method: 'match', analysisVersion: r.analysis_version!,
    competitors: entities?.filter((e) => e.id !== 'brand').map((e) => ({
      id: e.id, name: names.get(e.id) ?? null, mentioned: !!e.mentioned, cited: !!e.cited, rank: e.rank ?? null,
      recommended: e.recommended ?? null, sentiment: e.sentiment ?? null,
    })) ?? null,
    // classified when it has its issues (none is an empty list)
    classification: issues == null ? null : {
      recommended: r.brand_recommended === 1, sentiment: r.sentiment, confidence: r.classify_confidence,
      evidence: entities?.find((e) => e.id === 'brand')?.evidence ?? [], issues,
    },
  };
}
