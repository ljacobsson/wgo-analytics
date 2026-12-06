import type { AiModelPrices } from '../../../contract';

/**
 * Why a provider call failed.
 * - `auth`: the key was rejected (401/403). Permanent: the provider is suspended until a new key is saved.
 * - `quota`: the provider account is out of credit or over its own spending limit. Permanent until someone tops it up.
 * - `unavailable`: network failure, timeout, rate limit (429) or a provider outage (5xx). Transient: retry later,
 *   after `retryAfterMs` when the provider said so.
 * - `bad_request`: the provider refused this request (an unknown model, an option the model doesn't support).
 *   Permanent for this request.
 * - `malformed`: the provider answered 200 with a body WGO can't read. Not retried, as the call may have been billed.
 *
 * `code` is a short, stable reason for ai_responses.error_code. The message is already redacted.
 */
export type ProviderErrorKind = 'auth' | 'quota' | 'unavailable' | 'bad_request' | 'malformed';
export type ProviderErrorCode =
  | 'auth' | 'quota' | 'network' | 'timeout' | 'rate_limited' | 'server' | 'invalid_model' | 'bad_request' | 'refused' | 'malformed';

export class ProviderError extends Error {
  constructor(
    public kind: ProviderErrorKind,
    message: string,
    public status?: number,
    public code: ProviderErrorCode = kind === 'unavailable' ? 'server' : kind,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
  /** whether trying again later can succeed */
  get transient(): boolean { return this.kind === 'unavailable'; }
}

/** An approximate location the provider's web search answers for, as a person there would be answered. */
export interface SearchLocation {
  /** ISO 3166-1 alpha-2, e.g. "SE" */
  country?: string | null;
  region?: string | null;
  city?: string | null;
  /** IANA, e.g. "Europe/Stockholm" */
  timezone?: string | null;
}

/** One question to one model, with web search available. Only this leaves the deployment (see the plan, 9.2). */
export interface SearchRequest {
  model: string;
  prompt: string;
  location?: SearchLocation | null;
  /** hard limits that bound the cost of the call (see cost.ts) */
  maxOutputTokens: number;
  maxSearches: number;
  /** defaults to PROVIDER_TIMEOUT_MS */
  timeoutMs?: number;
}

export interface SearchUsage {
  inputTokens: number;
  outputTokens: number;
  /** web searches the provider bills a fee for */
  searchCalls: number;
}

export interface SearchCitation {
  url: string;
  title: string | null;
  /** 1-based, in order of first appearance: cited in the text first, then the other sources consulted */
  position: number;
  /** cited in the answer text, rather than only consulted */
  inline: boolean;
  /** where in `text` the first citation of the URL sits, as the provider counts characters, when inline */
  start: number | null;
  end: number | null;
}

export interface SearchResult {
  /** the model the provider says answered, e.g. a dated snapshot of the one asked for */
  modelVersion: string;
  /** the answer as shown to a reader; empty when the model refused (see `refusal`) */
  text: string;
  refusal: string | null;
  citations: SearchCitation[];
  /** the queries the model searched for */
  queries: string[];
  usage: SearchUsage;
  /** why the answer stopped short (e.g. 'max_output_tokens'), or null when it is complete */
  incomplete: string | null;
  /** what was sent, without the prompt and never the key: model, tools and options (ai_responses.search_config) */
  config: Record<string, unknown>;
  /** the provider's response body as received (for S3; it never contains the key) */
  raw: unknown;
  latencyMs: number;
}

export interface ProviderModule {
  /** what a key looks like, checked before calling the provider */
  keyPattern: RegExp;
  /** WGO's price list: model id → prices, from the provider's published prices */
  prices: Record<string, AiModelPrices>;
  /** when `prices` was last checked against the provider's price page (YYYY-MM-DD) */
  pricesCheckedOn: string;
  /** the model ids a key can use; throws ProviderError */
  listModels(key: string): Promise<string[]>;
  /** asks one question with web search available; throws ProviderError */
  search(key: string, req: SearchRequest): Promise<SearchResult>;
  /** a stored raw response (SearchResult.raw) read again, for analysing it again; throws ProviderError */
  parse(raw: unknown, model: string): Omit<SearchResult, 'config' | 'raw' | 'latencyMs'>;
}

/** Each provider call is cut off after this (the plan, 4.2). */
export const PROVIDER_TIMEOUT_MS = 120_000;
