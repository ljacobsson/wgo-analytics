import type { AiModelPrices, AiProviderId, AiProviderInfo } from '../../../contract';
import { AI_PROVIDERS } from '../../../contract';
import * as anthropic from './anthropic';
import * as gemini from './gemini';
import * as openai from './openai';
import type { ProviderModule } from './types';

export * from './types';

/**
 * The AI providers WGO can ask (AI_PROVIDERS in contract.ts). Each module checks keys with a free call, asks one
 * question with web search, and knows the list prices of the models it has been checked against.
 */

const MODULES: Record<AiProviderId, ProviderModule> = { openai, anthropic, gemini };

export const isProviderId = (p: string): p is AiProviderId => Object.hasOwn(MODULES, p);
export const providerModule = (p: AiProviderId): ProviderModule => MODULES[p];
export const providerInfo = (p: AiProviderId): AiProviderInfo => AI_PROVIDERS.find((x) => x.id === p)!;
/** WGO's own price for a model, or null when it has none (then a dollar budget needs the admin's). */
export function builtinPrices(p: AiProviderId, model: string): AiModelPrices | null {
  const prices = MODULES[p].prices;
  // a dated snapshot (gpt-5-mini-2025-08-07, claude-haiku-4-5-20251001) costs what its model does
  return prices[model] ?? prices[model.replace(/-\d{4}-?\d{2}-?\d{2}$/, '')] ?? null;
}
