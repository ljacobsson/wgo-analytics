import type { AiModelPrices, AiProviderId, AiProviderInfo } from '../../../contract';
import { AI_PROVIDERS } from '../../../contract';
import * as openai from './openai';
import type { ProviderModule } from './types';

export { ProviderError, type ProviderModule } from './types';

/**
 * The AI providers WGO can ask (AI_PROVIDERS in contract.ts). Each module checks keys with a free call; asking
 * questions comes with the execution pipeline.
 */

const MODULES: Record<AiProviderId, ProviderModule> = { openai };

export const isProviderId = (p: string): p is AiProviderId => Object.hasOwn(MODULES, p);
export const providerModule = (p: AiProviderId): ProviderModule => MODULES[p];
export const providerInfo = (p: AiProviderId): AiProviderInfo => AI_PROVIDERS.find((x) => x.id === p)!;
/** WGO's own price for a model, or null when it has none (then a dollar budget needs the admin's). */
export const builtinPrices = (p: AiProviderId, model: string): AiModelPrices | null => MODULES[p].prices[model] ?? null;
