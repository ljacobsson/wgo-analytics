/**
 * List prices of LLM calls, for the cost WGO shows next to an LLM call (lib/otlp/llm.ts) when the app's telemetry
 * didn't report one itself. US dollars per million tokens, as the providers list them for their own APIs (Bedrock,
 * Vertex and Azure list the same models at the same prices or close to them). An estimate: discounts, batch and
 * priority tiers, long-context surcharges and regional endpoints aren't known here, and a model WGO has no price for
 * gets no cost (cost_source NULL) rather than a guess.
 */

export interface LlmPrice {
  input: number;
  output: number;
  /** cached input read; default 10% of input */
  cacheRead?: number;
  /** input written to the cache (5-minute writes); default 125% of input */
  cacheWrite?: number;
}

export const LLM_PRICES_CHECKED_ON = '2026-12-15';

const p = (input: number, output: number, cacheRead?: number, cacheWrite?: number): LlmPrice => ({ input, output, cacheRead, cacheWrite });

/** Keyed by normalized model id (normalizeModel). */
export const LLM_PRICES: Record<string, LlmPrice> = {
  // Anthropic
  'claude-fable-5-2': p(8, 40, 0.2), 'claude-mythos-5-2': p(8, 40, 0.2),
  'claude-fable-5-1': p(10, 50, 0.25), 'claude-mythos-5-1': p(10, 50, 0.25),
  'claude-fable-5': p(10, 50, 1), 'claude-mythos-5': p(10, 50, 1),
  'claude-opus-5-5': p(4, 20, 0.2),
  'claude-opus-5': p(5, 25), 'claude-opus-4-8': p(5, 25), 'claude-opus-4-7': p(5, 25), 'claude-opus-4-6': p(5, 25), 'claude-opus-4-5': p(5, 25),
  'claude-opus-4-1': p(15, 75), 'claude-opus-4': p(15, 75), 'claude-3-opus': p(15, 75),
  'claude-sonnet-5-5': p(2, 10, 0.1), 'claude-sonnet-5': p(2, 10),
  'claude-sonnet-4-6': p(3, 15), 'claude-sonnet-4-5': p(3, 15), 'claude-sonnet-4': p(3, 15), 'claude-3-7-sonnet': p(3, 15), 'claude-3-5-sonnet': p(3, 15),
  'claude-haiku-5-5': p(0.1, 0.5), 'claude-haiku-4-5': p(1, 5), 'claude-3-5-haiku': p(0.8, 4), 'claude-3-haiku': p(0.25, 1.25, 0.03, 0.3),
  // OpenAI (cached input as listed; OpenAI doesn't bill cache writes)
  'gpt-5': p(1.25, 10, 0.125, 1.25), 'gpt-5-mini': p(0.25, 2, 0.025, 0.25), 'gpt-5-nano': p(0.05, 0.4, 0.005, 0.05),
  'gpt-5.1': p(1.25, 10, 0.125, 1.25),
  'gpt-4.1': p(2, 8, 0.5, 2), 'gpt-4.1-mini': p(0.4, 1.6, 0.1, 0.4), 'gpt-4.1-nano': p(0.1, 0.4, 0.025, 0.1),
  'gpt-4o': p(2.5, 10, 1.25, 2.5), 'gpt-4o-mini': p(0.15, 0.6, 0.075, 0.15),
  'o3': p(2, 8, 0.5, 2), 'o4-mini': p(1.1, 4.4, 0.275, 1.1), 'o3-mini': p(1.1, 4.4, 0.55, 1.1), 'o1': p(15, 60, 7.5, 15),
  'text-embedding-3-small': p(0.02, 0), 'text-embedding-3-large': p(0.13, 0), 'text-embedding-ada-002': p(0.1, 0),
  // Google (prompts up to 200k tokens)
  'gemini-2.5-pro': p(1.25, 10, 0.31, 1.25), 'gemini-2.5-flash': p(0.3, 2.5, 0.075, 0.3), 'gemini-2.5-flash-lite': p(0.1, 0.4, 0.025, 0.1),
  'gemini-2.0-flash': p(0.1, 0.4, 0.025, 0.1), 'gemini-2.0-flash-lite': p(0.075, 0.3),
  // Amazon Nova (Bedrock)
  'nova-micro': p(0.035, 0.14), 'nova-lite': p(0.06, 0.24), 'nova-pro': p(0.8, 3.2), 'nova-premier': p(2.5, 12.5),
  // Mistral
  'mistral-large': p(2, 6), 'mistral-medium': p(0.4, 2), 'mistral-small': p(0.1, 0.3), 'codestral': p(0.3, 0.9),
  // xAI
  'grok-4': p(3, 15, 0.75, 3), 'grok-3': p(3, 15, 0.75, 3), 'grok-3-mini': p(0.3, 0.5, 0.075, 0.3),
};

// Bedrock ids: optional cross-region prefix, the vendor, then the model with a version suffix
// (us.anthropic.claude-sonnet-4-5-20250929-v1:0, amazon.nova-pro-v1:0, global.anthropic.claude-opus-5-5)
const BEDROCK = /^(?:(?:us|eu|apac|ap|jp|au|ca|us-gov|global)\.)?(?:anthropic|amazon|meta|mistral|cohere|ai21|deepseek|openai|qwen|writer)\.(.+)$/;

/**
 * The id a price is listed under: provider/gateway prefixes (openai/gpt-4o, models/gemini-2.5-pro), Bedrock
 * region and vendor prefixes and version suffixes, Vertex snapshot dates (@20240620), dated snapshots
 * (-2024-08-06, -20250929), -latest, -preview-… and fine-tune wrappers (ft:gpt-4o-mini:org::id) are removed;
 * dotted Claude versions (the AI Gateway's claude-sonnet-4.5) become dashed.
 */
export function normalizeModel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let m = raw.trim().toLowerCase();
  if (!m) return null;
  if (m.startsWith('ft:')) m = m.slice(3).split(':')[0];
  if (m.includes('/')) m = m.slice(m.lastIndexOf('/') + 1);
  const b = BEDROCK.exec(m);
  if (b) m = b[1].replace(/-v\d+(?::\d+)?$/, '').replace(/:\d+$/, '');
  m = m.replace(/@.*$/, '');
  m = m.replace(/-(?:20\d{2}-\d{2}-\d{2}|20\d{6})$/, '');
  m = m.replace(/-latest$/, '');
  if (m.startsWith('claude-')) m = m.replace(/(\d)\.(\d)/g, '$1-$2');
  return m || null;
}

/** The provider behind a model id, for telemetry that names only the framework (Strands: gen_ai.system = strands-agents). */
export function providerOfModel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const id = raw.toLowerCase();
  if (BEDROCK.test(id)) return 'aws.bedrock';
  const m = normalizeModel(raw) ?? '';
  if (m.startsWith('claude-')) return 'anthropic';
  if (/^(gpt-|o\d|text-embedding-|chatgpt-|davinci|whisper|dall-e)/.test(m)) return 'openai';
  if (m.startsWith('gemini-') || m.startsWith('gemma-')) return 'gcp.gemini';
  if (m.startsWith('mistral-') || m.startsWith('codestral') || m.startsWith('ministral') || m.startsWith('magistral')) return 'mistral_ai';
  if (m.startsWith('grok-')) return 'x_ai';
  if (m.startsWith('deepseek')) return 'deepseek';
  if (m.startsWith('nova-')) return 'aws.bedrock';
  return null;
}

export function priceOf(model: string | null | undefined): LlmPrice | null {
  const m = normalizeModel(model);
  if (!m) return null;
  if (Object.hasOwn(LLM_PRICES, m)) return LLM_PRICES[m];
  // preview/experimental builds of a priced model (gemini-2.5-flash-preview-09-2025, gpt-4o-mini-2024-07-18 handled above)
  const base = m.replace(/-(?:preview|exp|experimental)(?:-[\w-]*)?$/, '');
  return base !== m && Object.hasOwn(LLM_PRICES, base) ? LLM_PRICES[base] : null;
}

export interface LlmUsage { input: number; output: number; cacheRead: number; cacheWrite: number }

/**
 * Dollars (to a millionth) at list price. `input` counts all input tokens, cached ones included (the GenAI semantic
 * conventions' gen_ai.usage.input_tokens), so the uncached part is what's left after the cache reads and writes.
 */
export function listCost(model: string | null | undefined, u: LlmUsage): number | null {
  const pr = priceOf(model);
  if (!pr) return null;
  const read = pr.cacheRead ?? pr.input * 0.1;
  const write = pr.cacheWrite ?? pr.input * 1.25;
  const uncached = Math.max(0, u.input - u.cacheRead - u.cacheWrite);
  const c = (uncached * pr.input + u.cacheRead * read + u.cacheWrite * write + u.output * pr.output) / 1e6;
  return Math.round(c * 1e6) / 1e6;
}
