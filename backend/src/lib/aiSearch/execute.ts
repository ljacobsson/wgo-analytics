import { gzipSync } from 'node:zlib';
import type { AiCompetitor, AiExecutionStatus, AiLocation, AiProviderId } from '../../contract';
import { execute, query } from '../db';
import { stableUuid } from '../events';
import { aiSearchOn, forgetSettings } from '../installSettings';
import { location as store } from '../store/files';
import { dayOf } from '../store/tables';
import { writeRows } from '../store/write';
import { analyzeEntities, ANALYSIS_VERSION, classifyCitation, type Subject } from './analyze';
import { chargeOf, checkAlerts, reserve, settleProject, settleProvider, suspendProvider, type Charge, type Refusal } from './budget';
import { MAX_OUTPUT_TOKENS, MAX_SEARCHES, reservation } from './cost';
import { ledgerKey, monthOf, providerKey, providerRow, providerScopeOf, type ProviderRow, type ProviderScope } from './install';
import type { PromptRow } from './prompts';
import { providerModule, ProviderError, type SearchLocation, type SearchResult } from './providers';
import { redactSecrets } from './redact';
import { finishRun, type ExecutionRow } from './runs';

/**
 * Asking one execution's question (AiSearchFunction, one SQS message each; the dev server runs them inline):
 *
 * 1. Claim it: queued → running, attempts + 1. A duplicate message finds it claimed or finished and does nothing; one
 *    whose function died is claimed again once LEASE_MS has passed.
 * 2. Reserve its charge in the provider budget and the project cap (budget.ts), unless an earlier attempt already did.
 * 3. Ask the provider with the key from Secrets Manager. Only the prompt and the search options are sent.
 * 4. Answered: the response body goes to S3 (the source for re-analysis), one ai_responses row and its ai_citations
 *    rows to Parquet; the reservation is settled to the actual usage.
 *    Failed for good (rejected key, account out of credit, a request the provider won't take): an ai_responses row
 *    with the error; a rejected key or an empty account suspends the provider for every project.
 *    Failed for now (rate limit, outage, timeout): back to queued and RetryLater, so the queue delivers it again after
 *    the provider's retry-after or a backoff; the last of MAX_ATTEMPTS fails it.
 * 5. The run finishes when nothing of it is left.
 */

export const MAX_ATTEMPTS = 3;
/** longer than AiSearchFunction's timeout (180 s): a claim this old belongs to a function that died */
export const LEASE_MS = 6 * 60_000;

/** The queue should deliver the message again after `delayMs`. */
export class RetryLater extends Error {
  constructor(public delayMs: number, message: string) { super(message); }
}

const backoff = (attempt: number) => 30_000 * 4 ** Math.max(0, attempt - 1); // 30 s, 2 min

interface SettingsRow {
  enabled: boolean; location: AiLocation | null; brand: string | null; aliases: string[] | null; domains: string[] | null; competitors: AiCompetitor[] | null;
}

/** What a failure charges: nothing (not billed), the reservation (maybe billed: a timeout, an unreadable answer) */
type Billed = 'nothing' | 'reserved';

/** Process one execution; returns its final status, or null when there was nothing to do (a duplicate message). */
export async function processExecution(pid: string, id: string, now = Date.now()): Promise<AiExecutionStatus | null> {
  const [e] = await query<ExecutionRow>(
    `UPDATE ai_search_executions SET status = 'running', attempts = attempts + 1, started_at = $3
      WHERE project_id = $1 AND id = $2 AND (status = 'queued' OR (status = 'running' AND started_at < $4))
      RETURNING *`,
    [pid, id, new Date(now), new Date(now - LEASE_MS)],
  );
  if (!e) return null;
  await execute(`UPDATE ai_search_runs SET status = 'running' WHERE project_id = $1 AND id = $2 AND status = 'queued'`, [pid, e.run_id]);
  const ws = await providerScopeOf(pid); // the install's providers, or the project's workspace's
  const x = new Execution(e, now, ws);

  const [[run], [prompt], [settings], [provider], on] = await Promise.all([
    query<{ status: string }>('SELECT status FROM ai_search_runs WHERE project_id = $1 AND id = $2', [pid, e.run_id]),
    query<PromptRow>('SELECT * FROM ai_search_prompts WHERE project_id = $1 AND id = $2', [pid, e.prompt_id]),
    query<SettingsRow>('SELECT enabled, location, brand, aliases, domains, competitors FROM ai_search_settings WHERE project_id = $1', [pid]),
    providerRow(ws, e.provider).then((r): ProviderRow[] => (r ? [r] : [])),
    aiSearchOn(),
  ]);
  if (!run || run.status === 'cancelled') return x.finish('cancelled', { code: 'cancelled' });
  if (!prompt || prompt.deleted_at) return x.finish('cancelled', { code: 'prompt_deleted', error: 'The question was deleted' });
  if (!on || !settings?.enabled) return x.finish('cancelled', { code: 'off', error: 'AI search was turned off' });
  if (!provider) return x.finish('failed', { code: 'provider_off', error: 'The provider was removed' });

  // 2. the budgets
  if (e.reserved == null) {
    const c = chargeOf(provider, e.model, reservation());
    if (!c) return x.finish('failed', { code: 'unpriced', error: `WGO has no price for ${e.model}, so the dollar budget can’t count it` });
    const refused = await reserve(pid, provider.ledger, c, now);
    if (refused) return x.finish(refused === 'budget' || refused === 'cap' ? 'skipped_budget' : 'cancelled', { code: refused, error: REFUSALS[refused] });
    await x.hold(c);
  }

  // 3. ask
  const key = await providerKey(ws, e.provider as AiProviderId);
  if (!key) return x.finish('failed', { code: 'auth', error: 'No API key is saved for the provider', billed: 'nothing' });
  let result: SearchResult;
  try {
    result = await providerModule(e.provider as AiProviderId).search(key, {
      model: e.model, prompt: prompt.text, location: locationOf(prompt, settings.location), maxOutputTokens: MAX_OUTPUT_TOKENS, maxSearches: MAX_SEARCHES,
    });
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    return x.failed(err, key, provider, prompt);
  }

  // 4. answered
  const charge = chargeOf(provider, e.model, result.usage);
  const rawKey = rawKeyOf(pid, now, id);
  await store().put(rawKey, gzipSync(Buffer.from(JSON.stringify(result.raw))));
  const subject: Subject = { brand: settings.brand ?? '', aliases: settings.aliases ?? [], domains: settings.domains ?? [], competitors: settings.competitors ?? [] };
  await recordResponse(e, prompt, now, { result, costUsd: charge?.usd ?? null, subject });
  return x.finish('done', {
    code: null, charge, rawKey,
    usage: { input: result.usage.inputTokens, output: result.usage.outputTokens, searches: result.usage.searchCalls },
  });
}

const REFUSALS: Record<Refusal, string> = {
  budget: 'The provider’s budget for this month is used up',
  cap: 'The project’s cap for this month is used up',
  provider_off: 'The provider is off or suspended',
  project_off: 'AI search was turned off for the project',
};

/** A prompt for a market is asked as from that country; the project's location (with its city) applies to the rest. */
function locationOf(p: PromptRow, l: AiLocation | null): SearchLocation | null {
  if (p.market && p.market !== l?.country) return { country: p.market };
  return l ? { country: l.country, region: l.region ?? null, city: l.city ?? null } : null;
}

export const rawKeyOf = (pid: string, now: number, id: string) => `ai-search/project_id=${pid}/${dayOf(now)}/${id}.json.gz`;

/** One execution while it's being processed: its reservation, and how it ends. */
class Execution {
  private held: Charge | null;
  constructor(private e: ExecutionRow, private now: number, private ws: ProviderScope) {
    this.held = e.reserved == null ? null : { units: Number(e.reserved), usd: e.reserved_usd == null ? null : Number(e.reserved_usd) };
  }

  /** remember the reservation on the execution, so a retry after a crash doesn't reserve twice */
  async hold(c: Charge): Promise<void> {
    this.held = c;
    await execute('UPDATE ai_search_executions SET reserved = $3, reserved_usd = $4 WHERE project_id = $1 AND id = $2', [this.e.project_id, this.e.id, c.units, c.usd]);
  }

  /**
   * End this attempt: a final status, or 'queued' to try again. The reservation is settled to `charge` (what was
   * used), or with `billed` to nothing or to itself. Only the attempt that still holds the claim settles.
   */
  async finish(status: AiExecutionStatus | 'queued', o: {
    code: string | null; error?: string; charge?: Charge | null; billed?: Billed; rawKey?: string;
    usage?: { input: number; output: number; searches: number };
  }): Promise<AiExecutionStatus> {
    const held = this.held;
    const spent: Charge | null = o.charge !== undefined ? o.charge ?? held : o.billed === 'reserved' ? held : null;
    const ended = await execute(
      `UPDATE ai_search_executions
          SET status = $3, error_code = $4, error = $5, reserved = NULL, reserved_usd = NULL,
              cost_usd = CASE WHEN $6::double precision IS NULL THEN cost_usd ELSE COALESCE(cost_usd, 0) + $6 END,
              input_tokens = COALESCE($7, input_tokens), output_tokens = COALESCE($8, output_tokens), search_calls = COALESCE($9, search_calls),
              raw_key = COALESCE($10, raw_key), finished_at = CASE WHEN $3 = 'queued' THEN NULL ELSE now() END
        WHERE project_id = $1 AND id = $2 AND status = 'running'`,
      [this.e.project_id, this.e.id, status, o.code, o.error ? redactSecrets(o.error) : null, spent?.usd ?? null,
        o.usage?.input ?? null, o.usage?.output ?? null, o.usage?.searches ?? null, o.rawKey ?? null],
    );
    if (ended && held) {
      const month = monthOf((this.e.started_at ?? new Date(this.now)).getTime());
      await settleProvider(ledgerKey(this.ws, this.e.provider), month, (spent?.units ?? 0) - held.units);
      if (held.usd != null || spent?.usd != null) await settleProject(this.e.project_id, month, (spent?.usd ?? 0) - (held.usd ?? 0));
      await checkAlerts(ledgerKey(this.ws, this.e.provider), this.now);
    }
    if (status !== 'queued') await finishRun(this.e.project_id, this.e.run_id);
    return status === 'queued' ? 'queued' : status;
  }

  /** The provider refused or failed; ProviderError messages are already redacted. */
  async failed(err: ProviderError, key: string, provider: ProviderRow, prompt: PromptRow): Promise<AiExecutionStatus> {
    const e = this.e;
    const message = redactSecrets(err.message, [key]);
    if (err.kind === 'auth') {
      // the key may have been replaced since this container read it
      forgetSettings();
      const fresh = await providerKey(this.ws, e.provider as AiProviderId);
      if (fresh && fresh !== key && e.attempts < MAX_ATTEMPTS) return this.retry(5000, err.code, message, 'nothing');
      await suspendProvider(provider.ledger, 'key_rejected');
    }
    if (err.kind === 'quota') await suspendProvider(provider.ledger, 'quota');
    const billed: Billed = err.code === 'timeout' || err.kind === 'malformed' ? 'reserved' : 'nothing';
    if (err.transient && e.attempts < MAX_ATTEMPTS) return this.retry(err.retryAfterMs ?? backoff(e.attempts), err.code, message, billed);
    await recordResponse(e, prompt, this.now, { error: { code: err.code, message } });
    return this.finish('failed', { code: err.code, error: message, billed });
  }

  private async retry(delayMs: number, code: string, message: string, billed: Billed): Promise<never> {
    await this.finish('queued', { code, error: message, billed });
    throw new RetryLater(delayMs, `${code}: ${message}`);
  }
}

/** The execution's ai_responses row with the facts about the brand (analyze.ts), and its citations' ai_citations rows. */
async function recordResponse(
  e: ExecutionRow, p: PromptRow, now: number,
  o: { result?: SearchResult; costUsd?: number | null; error?: { code: string; message: string }; subject?: Subject },
): Promise<void> {
  const r = o.result;
  const entities = r && o.subject ? analyzeEntities(r.text, r.citations, o.subject) : null;
  const facts = entities?.[0] ?? null;
  const flag = (b: boolean | undefined) => (b === undefined ? null : b ? 1 : 0);
  const ts = new Date(now);
  const status = !r ? 'failed' : r.refusal && !r.text ? 'refused' : r.incomplete ? 'incomplete' : 'ok';
  await writeRows('ai_responses', [{
    project_id: e.project_id, ts, id: e.id, run_id: e.run_id, prompt_id: p.id, prompt: p.text, topic: p.topic, language: p.language, market: p.market,
    provider: e.provider, model: e.model, model_version: r?.modelVersion ?? null, status, error_code: o.error?.code ?? null,
    text: r ? r.text || r.refusal || '' : null, search_config: r?.config ?? null,
    input_tokens: r?.usage.inputTokens ?? null, output_tokens: r?.usage.outputTokens ?? null, search_calls: r?.usage.searchCalls ?? null,
    cost_usd: o.costUsd ?? null, latency_ms: r?.latencyMs ?? null, analysis_version: facts ? ANALYSIS_VERSION : null,
    brand_mentioned: flag(facts?.mentioned), brand_cited: flag(facts?.cited), brand_rank: facts?.rank ?? null, citation_count: r ? r.citations.length : null,
    entities,
  }]);
  if (!r?.citations.length) return;
  await writeRows('ai_citations', r.citations.map((c) => {
    const u = new URL(c.url);
    const whose = o.subject ? classifyCitation(c.url, o.subject) : null;
    return {
      project_id: e.project_id, ts, id: stableUuid(`${e.id}:${c.position}`), response_id: e.id, prompt_id: p.id, topic: p.topic,
      provider: e.provider, model: e.model, url: c.url, host: u.hostname.replace(/^www\./, ''), path: u.pathname, title: c.title,
      position: c.position, inline: c.inline ? 1 : 0, own: whose ? (whose.own ? 1 : 0) : null, competitor_id: whose?.competitorId ?? null,
    };
  }));
}

/** The dev server, without a queue: one execution at a time, retries after their delay (at most a minute here). */
export async function runInline(pid: string, ids: string[]): Promise<void> {
  const pending = [...ids];
  while (pending.length) {
    const id = pending.shift()!;
    try {
      await processExecution(pid, id);
    } catch (err) {
      if (!(err instanceof RetryLater)) { console.error('ai search question failed', err); continue; }
      await new Promise((r) => setTimeout(r, Math.min(err.delayMs, 60_000)));
      pending.push(id);
    }
  }
}
