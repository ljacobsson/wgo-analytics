import type { AiModelPrices } from '../../../contract';

/** Why a provider call failed: `auth` (the key was rejected) and `bad_request` are permanent, `unavailable` (network, 5xx, 429) isn't. */
export class ProviderError extends Error {
  constructor(public kind: 'auth' | 'unavailable' | 'bad_request', message: string, public status?: number) {
    super(message);
  }
}

export interface ProviderModule {
  /** what a key looks like, checked before calling the provider */
  keyPattern: RegExp;
  /** WGO's price list: model id → prices, from the provider's published prices */
  prices: Record<string, AiModelPrices>;
  /** the model ids a key can use; throws ProviderError */
  listModels(key: string): Promise<string[]>;
}
