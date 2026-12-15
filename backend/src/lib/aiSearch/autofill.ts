import { randomUUID } from 'node:crypto';
import type { SQSClient } from '@aws-sdk/client-sqs';
import type { AiAutofill, AiAutofillCompetitor, AiAutofillInput, AiLocation, AiProviderId } from '../../contract';
import { execute, query } from '../db';
import { HttpError } from '../http';
import { aiSearchOn } from '../installSettings';
import { isUuid } from '../projects';
import { chargeOf, checkAlerts, reserveProjectUsd, reserveProvider, settleProject, settleProvider, suspendProvider, type Charge } from './budget';
import { MAX_OUTPUT_TOKENS, MAX_SEARCHES, reservation } from './cost';
import { ledgerKey, monthOf, providerKey, providerRow, providerRows, providerScopeOf, providerUsable, type ProviderRow } from './install';
import { isProviderId, providerInfo, providerModule, ProviderError, type SearchResult } from './providers';
import { redactSecrets } from './redact';
import { domain, siteHost } from './settings';

/**
 * Filling in a project's AI search Setup with AI: one of the install's providers is asked, with web search, what the
 * brand is (its name, other names, domains and a description) and who its main competitors are, from what the owner
 * has typed or else the project's site. The call runs in AiSearchFunction (a message {kind: 'autofill'}), as web
 * search can outlast an API request; the dev server runs it here.
 *
 * Its charge is reserved in the provider's budget and the project's cap when it starts, and settled to what it used.
 * The answer is read as data: WGO keeps only names, domains and short texts that pass the same checks as the Setup
 * form, and nothing is saved to the settings: the owner picks what to use and saves the form.
 */

export const MAX_PER_DAY = 10;
const MAX_COMPETITORS = 10, MAX_LIST = 10, MAX_SOURCES = 10;
/** A fill still queued or running after this long died with its function: failed, its reservation counted as spent. */
export const STALE_MS = 15 * 60_000;
const DAY = 86_400_000;

interface Row {
  project_id: string;
  id: string;
  status: AiAutofill['status'];
  provider: string;
  model: string;
  input: Required<AiAutofillInput>;
  result: Pick<AiAutofill, 'brand' | 'competitors' | 'sources'> | null;
  error: string | null;
  reserved: number | null;
  reserved_usd: number | null;
  cost_usd: number | null;
  created_by: string;
  created_at: Date;
  finished_at: Date | null;
}

const toApi = (r: Row): AiAutofill => ({
  id: r.id, status: r.status, provider: r.provider as AiProviderId, model: r.model,
  label: `${isProviderId(r.provider) ? providerInfo(r.provider).label : r.provider} ${r.model}`,
  brand: r.result?.brand ?? null, competitors: r.result?.competitors ?? [], sources: r.result?.sources ?? [],
  error: r.error, costUsd: r.cost_usd == null ? null : Number(r.cost_usd),
  createdAt: r.created_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
});

// ---------------------------------------------------------------- starting

function validInput(body: unknown): Required<AiAutofillInput> {
  const b = (body ?? {}) as Record<string, unknown>;
  const brand = b.brand === undefined || b.brand === null ? '' : typeof b.brand === 'string' ? b.brand.trim() : null;
  if (brand === null || brand.length > 100) throw new HttpError(400, 'brand is text of at most 100 characters');
  const strings = (v: unknown, what: string, max: number): unknown[] => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.length > max) throw new HttpError(400, `${what} must be a list of at most ${max}`);
    return v;
  };
  const domains = [...new Set(strings(b.domains, 'domains', MAX_LIST).map(domain))];
  const competitors = strings(b.competitors, 'competitors', 20).map((c) => {
    if (typeof c !== 'string' || !c.trim() || c.trim().length > 100) throw new HttpError(400, 'Each competitor is a name of at most 100 characters');
    return c.trim();
  });
  return { brand, domains, competitors };
}

/** The model to ask: the first of the project's models the install can ask now, else the first one the install offers. */
async function pickModel(pid: string, now: number): Promise<{ provider: ProviderRow; model: string } | null> {
  const [rows, [s]] = await Promise.all([
    providerScopeOf(pid).then(providerRows),
    query<{ providers: Array<{ provider: string; model: string; enabled: boolean }> | null }>('SELECT providers FROM ai_search_settings WHERE project_id = $1', [pid]),
  ]);
  const usable = rows.filter((r) => isProviderId(r.provider) && providerUsable(r, now) && r.models.length);
  for (const p of s?.providers ?? []) {
    const r = usable.find((x) => x.provider === p.provider && x.models.some((m) => m.id === p.model));
    if (p.enabled && r) return { provider: r, model: p.model };
  }
  const order = (r: ProviderRow) => ['anthropic', 'openai', 'gemini'].indexOf(r.provider);
  const first = usable.sort((a, b) => order(a) - order(b))[0];
  return first ? { provider: first, model: first.models[0].id } : null;
}

/** POST /api/projects/{pid}/ai-search/autofill (owners) */
export async function startAutofill(pid: string, email: string, body: unknown, now = Date.now()): Promise<AiAutofill> {
  const input = validInput(body);
  if (!input.brand && !input.domains.length) {
    const host = await siteHost(pid);
    if (!host) throw new HttpError(400, 'Type the brand or a domain first: WGO hasn’t seen this project’s site yet');
    input.domains = [host];
  }
  if (!(await aiSearchOn())) throw new HttpError(409, 'AI search is off for this WGO');
  const latest = await getAutofill(pid, now);
  if (latest && (latest.status === 'queued' || latest.status === 'running')) throw new HttpError(409, 'Filling in is already running');
  const [{ n }] = await query<{ n: number }>('SELECT count(*)::int AS n FROM ai_search_autofills WHERE project_id = $1 AND created_at > $2', [pid, new Date(now - DAY)]);
  if (n >= MAX_PER_DAY) throw new HttpError(429, `At most ${MAX_PER_DAY} a day. Try again tomorrow`);
  const picked = await pickModel(pid, now);
  if (!picked) throw new HttpError(409, 'No AI provider can be asked: an admin adds a key, or raises a used-up budget');
  const { provider, model } = picked;

  // its charge, in the provider budget and the project cap (the settings row holds the cap's ledger)
  const charge = chargeOf(provider, model, reservation());
  if (!charge) throw new HttpError(409, `WGO has no price for ${model}, so the dollar budget can’t count it`);
  await execute(`INSERT INTO ai_search_settings (project_id, domains) VALUES ($1, $2::jsonb) ON CONFLICT (project_id) DO NOTHING`,
    [pid, JSON.stringify(await siteHost(pid).then((h) => (h ? [h] : [])))]);
  const refused = await reserveProvider(provider.ledger, charge, now);
  if (refused) throw new HttpError(402, refused === 'budget' ? `${providerInfo(provider.provider as AiProviderId).label}’s AI search budget for this month is used up` : 'The provider is off or suspended');
  if (!(await reserveProjectUsd(pid, charge.usd ?? 0, now))) {
    await settleProvider(provider.ledger, monthOf(now), -charge.units);
    throw new HttpError(402, 'This project’s AI search cap for this month is used up');
  }

  const id = randomUUID();
  await execute(
    `INSERT INTO ai_search_autofills (project_id, id, status, provider, model, input, reserved, reserved_usd, created_by, created_at)
     VALUES ($1, $2, 'queued', $3, $4, $5::jsonb, $6, $7, $8, $9)`,
    [pid, id, provider.provider, model, JSON.stringify(input), charge.units, charge.usd, email, new Date(now)],
  );
  await dispatch(pid, id);
  return (await getAutofill(pid, now))!;
}

/** GET /api/projects/{pid}/ai-search/autofill: the latest, or null. One that died with its function is failed here. */
export async function getAutofill(pid: string, now = Date.now()): Promise<AiAutofill | null> {
  const [r] = await query<Row>('SELECT * FROM ai_search_autofills WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1', [pid]);
  if (!r) return null;
  if ((r.status === 'queued' || r.status === 'running') && r.created_at.getTime() < now - STALE_MS) {
    // the reservation stays counted: the call may have been billed
    await execute(
      `UPDATE ai_search_autofills SET status = 'failed', error = 'It took too long. Try again', cost_usd = reserved_usd, reserved = NULL, reserved_usd = NULL, finished_at = $3
        WHERE project_id = $1 AND id = $2 AND status IN ('queued', 'running')`, [pid, r.id, new Date(now)]);
    return getAutofill(pid, now);
  }
  return toApi(r);
}

// ---------------------------------------------------------------- handing over

type Dispatcher = (pid: string, id: string) => Promise<void>;
let dispatcher: Dispatcher | null = null;
/** Tests replace how a fill is handed over. */
export const setAutofillDispatcher = (d: Dispatcher | null) => { dispatcher = d; };
let sqs: SQSClient | null = null;

async function dispatch(pid: string, id: string): Promise<void> {
  if (dispatcher) return dispatcher(pid, id);
  const url = process.env.AI_SEARCH_QUEUE_URL;
  if (!url) {
    void processAutofill(pid, id).catch((err) => console.error('ai search autofill failed', err));
    return;
  }
  const { SQSClient, SendMessageCommand } = await import('@aws-sdk/client-sqs');
  sqs ??= new SQSClient({});
  await sqs.send(new SendMessageCommand({ QueueUrl: url, MessageBody: JSON.stringify({ kind: 'autofill', projectId: pid, autofillId: id }) }));
}

// ---------------------------------------------------------------- asking

export function promptOf(input: Required<AiAutofillInput>): string {
  return [
    'I am setting up brand monitoring for a business. Look it up on the web, then tell me what the business is and who its main competitors are.',
    '',
    `Business: ${input.brand || '(work it out from its website)'}`,
    `Website: ${input.domains.length ? input.domains.join(', ') : '(find it)'}`,
    ...(input.competitors.length ? [`Competitors I already know about (leave them out): ${input.competitors.join(', ')}`] : []),
    '',
    'List up to 8 direct competitors: businesses a customer would consider instead, preferably in the same market and country.',
    'Answer with only this JSON object, no other text:',
    '{"brand": {"name": "the business name", "aliases": ["other names people use for it"], "domains": ["its own website domains"], "description": "2-3 sentences: what it is, what it offers and where"},',
    ' "competitors": [{"name": "...", "aliases": [], "domains": ["example.com"], "why": "one sentence on why they compete"}]}',
  ].join('\n');
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const strs = (v: unknown, max: number): string[] =>
  Array.isArray(v) ? [...new Set(v.map((x) => str(x, max)).filter(Boolean))].slice(0, MAX_LIST) : [];
const domains = (v: unknown): string[] => {
  const out: string[] = [];
  for (const x of Array.isArray(v) ? v : []) {
    try { out.push(domain(x).replace(/^www\./, '')); } catch { /* not a domain: left out */ }
  }
  return [...new Set(out)].slice(0, MAX_LIST);
};

/** The brand and competitors in an answer, checked like the Setup form's input; null when there's no JSON object in it. */
export function parseAnswer(text: string, input: Required<AiAutofillInput>, citations: SearchResult['citations'] = []): Pick<AiAutofill, 'brand' | 'competitors' | 'sources'> | null {
  const from = text.indexOf('{'), to = text.lastIndexOf('}');
  if (from < 0 || to <= from) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text.slice(from, to + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof o !== 'object' || !o) return null;
  const b = (o.brand ?? {}) as Record<string, unknown>;
  const brand = { name: str(b.name, 100), aliases: strs(b.aliases, 100), domains: domains(b.domains), description: str(b.description, 4000) };
  const own = new Set([...brand.domains, ...input.domains.map((d) => d.replace(/^www\./, ''))]);
  const taken = new Set([brand.name, input.brand, ...input.competitors].filter(Boolean).map((n) => n.toLowerCase()));
  const competitors: AiAutofillCompetitor[] = [];
  for (const c of Array.isArray(o.competitors) ? o.competitors : []) {
    const x = (c ?? {}) as Record<string, unknown>;
    const name = str(x.name, 100);
    if (!name || taken.has(name.toLowerCase())) continue;
    const ds = domains(x.domains);
    if (ds.some((d) => own.has(d))) continue;
    taken.add(name.toLowerCase());
    competitors.push({ name, aliases: strs(x.aliases, 100), domains: ds, why: str(x.why, 300) });
    if (competitors.length >= MAX_COMPETITORS) break;
  }
  const sources = [...new Set([...citations].sort((a, c) => Number(c.inline) - Number(a.inline) || a.position - c.position).map((c) => c.url))].slice(0, MAX_SOURCES);
  return { brand: brand.name || brand.description ? brand : null, competitors, sources };
}

/** Ask the provider for one fill (AiSearchFunction, or here on the dev server); a duplicate message does nothing. */
export async function processAutofill(pid: string, id: string, now = Date.now()): Promise<AiAutofill['status'] | null> {
  if (!isUuid(pid) || !isUuid(id)) return null;
  const [r] = await query<Row>(
    `UPDATE ai_search_autofills SET status = 'running' WHERE project_id = $1 AND id = $2 AND status = 'queued' RETURNING *`, [pid, id]);
  if (!r) return null;
  const held: Charge | null = r.reserved == null ? null : { units: Number(r.reserved), usd: r.reserved_usd == null ? null : Number(r.reserved_usd) };
  const ws = await providerScopeOf(pid);
  const ledger = ledgerKey(ws, r.provider);

  const finish = async (status: 'done' | 'failed', o: { spent: Charge | null; error?: string; result?: Row['result'] }) => {
    const ended = await execute(
      `UPDATE ai_search_autofills SET status = $3, error = $4, result = $5::jsonb, cost_usd = $6, reserved = NULL, reserved_usd = NULL, finished_at = now()
        WHERE project_id = $1 AND id = $2 AND status = 'running'`,
      [pid, id, status, o.error ? redactSecrets(o.error) : null, o.result ? JSON.stringify(o.result) : null, o.spent?.usd ?? null],
    );
    if (ended && held) {
      const month = monthOf(r.created_at.getTime());
      await settleProvider(ledger, month, (o.spent?.units ?? 0) - held.units);
      await settleProject(pid, month, (o.spent?.usd ?? 0) - (held.usd ?? 0));
      await checkAlerts(ledger, now);
    }
    return status;
  };

  try {
    const [[provider], [settings]] = await Promise.all([
      providerRow(ws, r.provider).then((x): ProviderRow[] => (x ? [x] : [])),
      query<{ location: AiLocation | null }>('SELECT location FROM ai_search_settings WHERE project_id = $1', [pid]),
    ]);
    if (!provider || !isProviderId(r.provider)) return finish('failed', { spent: null, error: 'The provider was removed' });
    const key = await providerKey(ws, r.provider);
    if (!key) return finish('failed', { spent: null, error: 'No API key is saved for the provider' });
    let result: SearchResult;
    try {
      const l = settings?.location;
      result = await providerModule(r.provider).search(key, {
        model: r.model, prompt: promptOf(r.input), location: l ? { country: l.country, region: l.region ?? null, city: l.city ?? null } : null,
        maxOutputTokens: MAX_OUTPUT_TOKENS, maxSearches: MAX_SEARCHES,
      });
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      if (err.kind === 'auth') await suspendProvider(ledger, 'key_rejected');
      if (err.kind === 'quota') await suspendProvider(ledger, 'quota');
      const billed = err.code === 'timeout' || err.kind === 'malformed';
      const msg = redactSecrets(err.message, [key]);
      return finish('failed', { spent: billed ? held : null, error: err.transient ? `${msg}. Try again in a minute` : msg });
    }
    const spent = chargeOf(provider, r.model, result.usage) ?? held;
    const parsed = parseAnswer(result.text, r.input, result.citations);
    if (!parsed) return finish('failed', { spent, error: result.refusal ? `${providerInfo(r.provider).label} declined: ${result.refusal}` : 'The answer had nothing WGO could read. Try again' });
    return finish('done', { spent, result: parsed });
  } catch (err) {
    await finish('failed', { spent: held, error: 'Something went wrong. Try again' });
    throw err;
  }
}
