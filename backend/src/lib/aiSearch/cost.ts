import type { AiModelPrices } from '../../contract';
import type { SearchUsage } from './providers/types';

/**
 * What a provider call costs, as WGO estimates it from list prices. Cached input is priced as ordinary input and
 * long-context surcharges don't apply (web search context is capped below them), so estimates err on the high side.
 * The provider's own usage page is what the customer is billed by.
 */

/** dollars, to a millionth of a dollar */
export function costUsd(p: AiModelPrices, u: SearchUsage): number {
  const c = (u.inputTokens * p.inputPerMTok + u.outputTokens * p.outputPerMTok) / 1e6 + u.searchCalls * p.perSearch;
  return Math.round(c * 1e6) / 1e6;
}

/** what a token budget counts: input and output tokens, not the per-search fees */
export const tokensOf = (u: SearchUsage): number => u.inputTokens + u.outputTokens;

/**
 * The most input one call can take: the prompt plus the search results the provider feeds the model, which web
 * search caps at a 128k context window. The smoke script caps its spending with this; budgets reserve less (below).
 */
export const MAX_INPUT_TOKENS = 128_000;

/** the usage a call can't exceed, given its limits */
export const worstCase = (maxOutputTokens: number, maxSearches: number): SearchUsage =>
  ({ inputTokens: MAX_INPUT_TOKENS, outputTokens: maxOutputTokens, searchCalls: maxSearches });

/** The limits every question is asked with: they bound what one call can cost. */
export const MAX_OUTPUT_TOKENS = 6000; // reasoning models spend part of it thinking
export const MAX_SEARCHES = 4;

/**
 * What a call holds of a budget while it runs (the plan, 4.4): the output and searches at their limits and a typical
 * input with search results. Settled to the actual usage when the call finishes, so a budget can be overshot by at
 * most the difference of the calls in flight.
 */
export const TYPICAL_INPUT_TOKENS = 40_000;
export const reservation = (): SearchUsage => ({ inputTokens: TYPICAL_INPUT_TOKENS, outputTokens: MAX_OUTPUT_TOKENS, searchCalls: MAX_SEARCHES });
