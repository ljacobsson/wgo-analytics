import type {
  AiCitationReport, AiCompetitor, AiProviderId, AiRate, AiResponse, AiResponseStatus, AiVisibility, AiVisibilityMetrics,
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
const latest = (where: string) => `
  SELECT * FROM ai_responses r WHERE ${where}
  QUALIFY row_number() OVER (PARTITION BY r.id ORDER BY r.analysis_version DESC NULLS LAST) = 1`;

// ---------------------------------------------------------------- visibility

interface GroupRow {
  g: 'all' | 'provider' | 'model' | 'topic' | 'prompt' | 'series' | 'failed';
  k1: string | null; k2: string | null; t: number | null;
  n: number; m: number | null; c: number | null; s: number; q: number; ra: number | null; rn: number;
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
  };
};

/** GET …/ai-search/visibility */
export async function visibility(pid: string, q: Q, now = Date.now()): Promise<AiVisibility> {
  const s = scope(q, now);
  const agg = `count(*)::INTEGER AS n, sum(brand_mentioned)::INTEGER AS m, sum(brand_cited)::INTEGER AS c,
    (count(*) FILTER (WHERE sourced))::INTEGER AS s, (count(*) FILTER (WHERE search_calls > 0))::INTEGER AS q,
    avg(brand_rank)::DOUBLE AS ra, count(brand_rank)::INTEGER AS rn`;
  const rows = await rawQuery<GroupRow>(pid, s, `
    WITH r AS (${latest(s.where)}),
    o AS (SELECT DISTINCT response_id FROM ai_citations WHERE ts >= $1 AND ts < $2 AND own = 1),
    a AS (SELECT r.*, o.response_id IS NOT NULL AS sourced FROM r LEFT JOIN o ON o.response_id = r.id
           WHERE r.status <> 'failed' AND r.analysis_version IS NOT NULL)
    SELECT 'all' AS g, NULL::VARCHAR AS k1, NULL::VARCHAR AS k2, NULL::BIGINT AS t, ${agg} FROM a
    UNION ALL SELECT 'provider', provider, NULL, NULL, ${agg} FROM a GROUP BY provider
    UNION ALL SELECT 'model', provider, model, NULL, ${agg} FROM a GROUP BY provider, model
    UNION ALL SELECT 'topic', topic, NULL, NULL, ${agg} FROM a GROUP BY topic
    UNION ALL SELECT 'prompt', prompt_id, arg_max(prompt, ts), NULL, ${agg} FROM a GROUP BY prompt_id
    UNION ALL SELECT 'series', NULL, NULL, epoch_ms(date_trunc('day', ts)), ${agg} FROM a GROUP BY date_trunc('day', ts)
    UNION ALL SELECT 'failed', NULL, NULL, NULL, count(*)::INTEGER, NULL, NULL, 0, 0, NULL, 0 FROM r WHERE status = 'failed'`, s.params);
  const of = (g: GroupRow['g']) => rows.filter((r) => r.g === g).sort((a, b) => b.n - a.n || String(a.k1).localeCompare(String(b.k1)));
  return {
    from: s.from.toISOString(),
    to: s.to.toISOString(),
    ...metricsOf(of('all')[0]),
    failed: of('failed')[0]?.n ?? 0,
    byProvider: of('provider').map((r) => ({ provider: r.k1 as AiProviderId, ...metricsOf(r) })),
    byModel: of('model').map((r) => ({ provider: r.k1 as AiProviderId, model: r.k2 ?? '', ...metricsOf(r) })),
    byTopic: of('topic').map((r) => ({ topic: r.k1, ...metricsOf(r) })),
    byPrompt: of('prompt').map((r) => ({ promptId: r.k1 ?? '', prompt: r.k2 ?? '', ...metricsOf(r) })),
    series: {
      bucketSeconds: 86400,
      points: of('series').sort((a, b) => a.t! - b.t!).map((r) => ({ t: new Date(r.t!).toISOString(), responses: r.n, mentioned: r.m ?? 0, cited: r.c ?? 0 })),
    },
    limitations: VISIBILITY_LIMITATIONS,
  };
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
    c AS (SELECT ci.* FROM ai_citations ci JOIN r ON r.id = ci.response_id WHERE ci.ts >= $1 AND ci.ts < $2)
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

// ---------------------------------------------------------------- latest per question

export interface LatestAnswer {
  promptId: string; provider: AiProviderId; model: string; at: string; status: AiResponseStatus;
  facts: { brandMentioned: boolean; brandCited: boolean; brandRank: number | null } | null;
}

/** Each question's latest answer from each model in the window (MCP list_ai_prompts). */
export async function latestByPrompt(pid: string, q: Q, now = Date.now()): Promise<LatestAnswer[]> {
  const s = scope(q, now);
  const rows = await rawQuery<Pick<ResponseRow, 'prompt_id' | 'provider' | 'model' | 'ts' | 'status' | 'analysis_version' | 'brand_mentioned' | 'brand_cited' | 'brand_rank'>>(pid, s, `
    SELECT prompt_id, provider, model, ts, status, analysis_version, brand_mentioned, brand_cited, brand_rank FROM (${latest(s.where)})
    QUALIFY row_number() OVER (PARTITION BY prompt_id, provider, model ORDER BY ts DESC, id) = 1
    ORDER BY prompt_id, provider, model`, s.params);
  return rows.map((r) => ({
    promptId: r.prompt_id, provider: r.provider as AiProviderId, model: r.model, at: new Date(r.ts).toISOString(), status: r.status,
    facts: r.analysis_version == null ? null : { brandMentioned: r.brand_mentioned === 1, brandCited: r.brand_cited === 1, brandRank: r.brand_rank },
  }));
}

// ---------------------------------------------------------------- answers

interface ResponseRow {
  id: string; run_id: string; prompt_id: string; prompt: string; topic: string | null; language: string | null; market: string | null;
  provider: string; model: string; model_version: string | null; status: AiResponseStatus; error_code: string | null; ts: Date;
  text: string | null; cost_usd: number | null; input_tokens: number | null; output_tokens: number | null; search_calls: number | null;
  latency_ms: number | null; analysis_version: number | null; brand_mentioned: number | null; brand_cited: number | null; brand_rank: number | null;
}
interface CitationRow { response_id: string; url: string; title: string | null; position: number; inline: number; own: number | null; competitor_id: string | null }

/** GET …/ai-search/responses: newest first, `limit` (default 20, at most 100) before `before`. */
export async function responses(pid: string, q: Q, now = Date.now()): Promise<AiResponse[]> {
  const s = scope(q, now);
  const limit = Math.min(Math.max(Math.floor(Number(q.limit) || 20), 1), 100);
  let where = s.where;
  if (q.before) {
    const b = new Date(q.before);
    if (Number.isNaN(b.getTime())) throw new HttpError(400, 'Invalid before');
    s.params.push(b);
    where += ` AND r.ts < $${s.params.length}`;
  }
  const rows = await rawQuery<ResponseRow>(pid, s, `SELECT * FROM (${latest(where)}) ORDER BY ts DESC, id LIMIT ${limit}`, s.params);
  const cites: CitationRow[] = [];
  if (rows.length) {
    const params: unknown[] = [s.from, s.to];
    cites.push(...await rawQuery<CitationRow>(pid, s,
      `SELECT response_id, url, title, position, inline, own, competitor_id FROM ai_citations
        WHERE ts >= $1 AND ts < $2 AND response_id IN ${inList(params, rows.map((r) => r.id))}
        QUALIFY row_number() OVER (PARTITION BY id) = 1 ORDER BY position`, params));
  }
  const bool = (v: number | null) => v === 1;
  return rows.map((r) => ({
    id: r.id, runId: r.run_id, promptId: r.prompt_id, prompt: r.prompt, topic: r.topic, language: r.language, market: r.market,
    provider: r.provider as AiProviderId, model: r.model, modelVersion: r.model_version, status: r.status, errorCode: r.error_code,
    at: new Date(r.ts).toISOString(), text: r.text, costUsd: r.cost_usd, inputTokens: r.input_tokens, outputTokens: r.output_tokens,
    searchCalls: r.search_calls, latencyMs: r.latency_ms,
    facts: r.analysis_version == null ? null : {
      brandMentioned: bool(r.brand_mentioned), brandCited: bool(r.brand_cited), brandRank: r.brand_rank, method: 'match', analysisVersion: r.analysis_version,
    },
    citations: cites.filter((c) => c.response_id === r.id).map((c) => ({
      url: c.url, title: c.title, position: c.position, inline: c.inline === 1, own: c.own == null ? null : c.own === 1, competitorId: c.competitor_id,
    })),
  }));
}
