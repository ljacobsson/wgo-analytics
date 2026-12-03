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
 * search caps at a 128k context window. Reserving this before a call means the budget can't be overshot by more
 * than one call's difference between this and its actual usage.
 */
export const MAX_INPUT_TOKENS = 128_000;

/** the usage a call can't exceed, given its limits */
export const worstCase = (maxOutputTokens: number, maxSearches: number): SearchUsage =>
  ({ inputTokens: MAX_INPUT_TOKENS, outputTokens: maxOutputTokens, searchCalls: maxSearches });
