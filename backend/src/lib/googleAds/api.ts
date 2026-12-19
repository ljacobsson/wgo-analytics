import { accessToken, type Credential } from '../google';
import { HttpError } from '../http';
import { getSecret } from '../installSettings';

/**
 * The Google Ads API over REST (no client library): GAQL searches and the three mutations WGO makes (a budget's
 * amount, a campaign's status, the account's final URL suffix). Every call needs the install's developer token and
 * the project's OAuth access token; accounts reached through a manager also need its id (login-customer-id).
 */

export const ADS_SCOPE = 'https://www.googleapis.com/auth/adwords';
export const ADS_VERSION = 'v26'; // sunsets November 2027
const BASE = `https://googleads.googleapis.com/${ADS_VERSION}`;
export const DEVELOPER_TOKEN_SECRET = 'google-ads-developer-token';

export async function developerToken(fresh = false): Promise<string | null> {
  return (await getSecret(DEVELOPER_TOKEN_SECRET, fresh)) ?? (process.env.GOOGLE_ADS_DEVELOPER_TOKEN || null);
}

/** Access revoked, or the account can no longer be read: the project has to connect again (or pick another account). */
export class AdsAuthError extends HttpError {
  constructor(message: string) { super(400, message); }
}

export interface AdsTarget { customerId: string; loginCustomerId: string | null }

/** What the rest of the code calls; tests replace it. */
export interface AdsApi {
  /** customers:listAccessibleCustomers: the account ids the Google account can reach directly */
  accessible(): Promise<string[]>;
  search<T = Record<string, unknown>>(t: AdsTarget, gaql: string): Promise<T[]>;
  /** set a campaign budget's daily amount */
  setBudget(t: AdsTarget, budgetId: string, micros: number): Promise<void>;
  setCampaignStatus(t: AdsTarget, campaignId: string, status: 'ENABLED' | 'PAUSED'): Promise<void>;
  setFinalUrlSuffix(t: AdsTarget, suffix: string): Promise<void>;
}

interface AdsErrorBody {
  error?: { code?: number; message?: string; status?: string; details?: Array<{ errors?: Array<{ errorCode?: Record<string, string>; message?: string }> }> };
}

/** Google's error codes, in words a project owner can act on. */
const KNOWN: Record<string, string> = {
  DEVELOPER_TOKEN_NOT_APPROVED: 'The developer token only has test account access. Pick a Google Ads test account, or apply for Explorer or Basic access in the API Center of the Google Ads manager account that owns the token',
  DEVELOPER_TOKEN_PROHIBITED: 'Google doesn’t allow this developer token with this Google Cloud project',
  DEVELOPER_TOKEN_INVALID: 'Google doesn’t accept the developer token. An admin has to check it',
  USER_PERMISSION_DENIED: 'The Google account can’t reach that Ads account (through a manager account, it has to be picked through that manager)',
  CUSTOMER_NOT_ENABLED: 'The Google Ads account is cancelled or not set up yet',
  NOT_ADS_USER: 'That Google account has no Google Ads account',
  ACTION_NOT_PERMITTED: 'The Google account may only read this Ads account, not change it (it needs Standard or Admin access)',
  CUSTOMER_NOT_FOUND: 'Google Ads has no such account',
};
// newer API versions tie the access level to the Google Cloud project and answer with other codes; the words stay
const TEST_ONLY = /only approved for use with test accounts/i;
const AUTH_CODES = new Set(['USER_PERMISSION_DENIED', 'CUSTOMER_NOT_ENABLED', 'NOT_ADS_USER', 'DEVELOPER_TOKEN_INVALID', 'CUSTOMER_NOT_FOUND']);

export function adsError(status: number, raw: AdsErrorBody | AdsErrorBody[]): HttpError {
  // searchStream answers an error as an array of one, like its results
  const body: AdsErrorBody = (Array.isArray(raw) ? raw[0] : raw) ?? {};
  const errs = body.error?.details?.flatMap((d) => d.errors ?? []) ?? [];
  for (const e of errs) {
    const code = Object.values(e.errorCode ?? {})[0];
    if (code && KNOWN[code]) return AUTH_CODES.has(code) ? new AdsAuthError(KNOWN[code]) : new HttpError(400, KNOWN[code]);
    if (TEST_ONLY.test(e.message ?? '')) return new HttpError(400, KNOWN.DEVELOPER_TOKEN_NOT_APPROVED);
  }
  if (TEST_ONLY.test(body.error?.message ?? '')) return new HttpError(400, KNOWN.DEVELOPER_TOKEN_NOT_APPROVED);
  const msg = errs[0]?.message ?? body.error?.message ?? `HTTP ${status}`;
  if (status === 401) return new AdsAuthError('Google access was revoked or has expired. Connect Google Ads again');
  if (status === 403 && /has not been used|is disabled/i.test(msg)) {
    return new AdsAuthError('The Google Ads API is off in the Google Cloud project of WGO’s Google OAuth client. Turn on “Google Ads API” there, then try again');
  }
  if (status === 429) return new HttpError(429, 'Google Ads is rate limiting WGO. Try again in a minute');
  if (status >= 400 && status < 500) return new HttpError(400, `Google Ads: ${msg}`);
  return new HttpError(502, `Google Ads: ${msg}`);
}

const digits = (id: string) => id.replace(/\D/g, '');

/** The real API for one project's credential. */
export function adsApi(cred: Credential, cacheKey: string): AdsApi {
  async function call<T>(method: 'GET' | 'POST', path: string, body: object | undefined, login: string | null): Promise<T> {
    const devToken = await developerToken();
    if (!devToken) throw new HttpError(409, 'This WGO has no Google Ads developer token yet: an admin adds one on the Google Ads page');
    const token = await accessToken(cred, cacheKey, 'Google Ads');
    let res: Response;
    try {
      res = await fetch(`${BASE}/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'developer-token': devToken,
          ...(login ? { 'login-customer-id': digits(login) } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new HttpError(502, 'Google Ads didn’t answer. Try again');
    }
    const json = (await res.json().catch(() => ({}))) as T;
    if (!res.ok) throw adsError(res.status, json as AdsErrorBody | AdsErrorBody[]);
    return json;
  }
  const mutate = (t: AdsTarget, resource: string, operations: object[]) =>
    call('POST', `customers/${digits(t.customerId)}/${resource}:mutate`, { operations }, t.loginCustomerId).then(() => undefined);
  return {
    async accessible() {
      const r = await call<{ resourceNames?: string[] }>('GET', 'customers:listAccessibleCustomers', undefined, null);
      return (r.resourceNames ?? []).map((n) => n.split('/')[1]).filter(Boolean);
    },
    async search<T>(t: AdsTarget, gaql: string) {
      // searchStream answers with an array of batches, each with its results
      const batches = await call<Array<{ results?: T[] }>>('POST', `customers/${digits(t.customerId)}/googleAds:searchStream`, { query: gaql }, t.loginCustomerId);
      return (Array.isArray(batches) ? batches : []).flatMap((b) => b.results ?? []);
    },
    setBudget: (t, budgetId, micros) => mutate(t, 'campaignBudgets', [{
      update: { resourceName: `customers/${digits(t.customerId)}/campaignBudgets/${digits(budgetId)}`, amountMicros: String(micros) },
      updateMask: 'amount_micros',
    }]),
    setCampaignStatus: (t, campaignId, status) => mutate(t, 'campaigns', [{
      update: { resourceName: `customers/${digits(t.customerId)}/campaigns/${digits(campaignId)}`, status },
      updateMask: 'status',
    }]),
    async setFinalUrlSuffix(t, suffix) {
      await call('POST', `customers/${digits(t.customerId)}:mutate`, {
        operation: { update: { resourceName: `customers/${digits(t.customerId)}`, finalUrlSuffix: suffix }, updateMask: 'final_url_suffix' },
      }, t.loginCustomerId);
    },
  };
}

// ---------------------------------------------------------------- money and GAQL values

export const MICROS = 1_000_000;
export const toMoney = (micros: unknown) => Number(micros ?? 0) / MICROS;
/** A daily budget in micros, rounded to whole cents (Google rejects amounts finer than the currency's smallest unit). */
export const budgetMicros = (amount: number) => Math.round(amount * 100) * 10_000;
export const num = (v: unknown) => (v == null || v === '' ? 0 : Number(v));
export const numOrNull = (v: unknown) => (v == null || v === '' ? null : Number(v));
/** A GAQL date literal; only YYYY-MM-DD gets in. */
export function gaqlDate(day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, `Bad date ${day}`);
  return `'${day}'`;
}
export const gaqlId = (id: string) => {
  const d = digits(id);
  if (!d) throw new HttpError(400, 'Bad id');
  return d;
};
