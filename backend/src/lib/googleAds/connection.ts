import type { AdsAccount, AdsAppSettings, AdsConnection, AdsSettings, AdsSetup, Project } from '../../contract';
import { isAdmin, requireAdmin } from '../admins';
import { query } from '../db';
import { authorizeUrl, exchangeCode, forgetToken, googleApp, type Credential } from '../google';
import { listGoals } from '../goals';
import { HttpError } from '../http';
import { putSecret } from '../installSettings';
import { signState, verifyState } from '../slack';
import { forgetAds } from './cache';
import { ADS_SCOPE, adsApi, AdsAuthError, developerToken, DEVELOPER_TOKEN_SECRET, MICROS, toMoney, type AdsApi, type AdsTarget } from './api';

/**
 * A project's Google Ads connection: "Sign in with Google" with the install's Google OAuth client (the one Search
 * Console uses) asking for the Google Ads scope, then picking one Ads account, directly or through a manager account.
 * The settings plans aim for (monthly budget, goals, instructions) live apart from the connection, so they survive
 * reconnecting.
 */

/** Seam for tests: the Google Ads API for a connection. */
export const seam: { api: (cred: Credential, cacheKey: string) => AdsApi } = { api: adsApi };

export interface ConnRow {
  project_id: string;
  account: string;
  credential: string;
  customer_id: string | null;
  login_customer_id: string | null;
  account_name: string | null;
  currency: string | null;
  time_zone: string | null;
  test_account: boolean;
  connected_by: string;
  connected_at: Date;
  error: string | null;
}

export async function getConn(pid: string): Promise<ConnRow | null> {
  const [r] = await query<ConnRow>('SELECT * FROM google_ads_connections WHERE project_id = $1', [pid]);
  return r ?? null;
}

const cacheKey = (pid: string) => `ads:${pid}`;
export const apiFor = (c: ConnRow): AdsApi => seam.api({ auth: 'oauth', refreshToken: c.credential }, cacheKey(c.project_id));
export const targetOf = (c: ConnRow): AdsTarget => ({ customerId: c.customer_id!, loginCustomerId: c.login_customer_id });

/** The connection, with an account picked. */
export async function connectedAccount(pid: string): Promise<ConnRow & { customer_id: string }> {
  const c = await getConn(pid);
  if (!c) throw new HttpError(409, 'Google Ads isn’t connected: a project owner connects it on the Google Ads page');
  if (!c.customer_id) throw new HttpError(409, 'Pick the Google Ads account first (Google Ads page, Setup)');
  return c as ConnRow & { customer_id: string };
}

/**
 * Runs a Google Ads call and keeps the connection's error up to date: an auth failure is saved (and shown on the
 * page), the next success clears it.
 */
export async function withAds<T>(c: ConnRow, fn: (api: AdsApi, t: AdsTarget) => Promise<T>): Promise<T> {
  try {
    const out = await fn(apiFor(c), targetOf(c));
    if (c.error) await query('UPDATE google_ads_connections SET error = NULL WHERE project_id = $1', [c.project_id]);
    return out;
  } catch (err) {
    if (err instanceof AdsAuthError || (err as HttpError)?.message?.startsWith('Google access was revoked')) {
      await query('UPDATE google_ads_connections SET error = $2 WHERE project_id = $1', [c.project_id, (err as Error).message]);
    }
    throw err;
  }
}

const toConnection = (c: ConnRow): AdsConnection => ({
  account: c.account, customerId: c.customer_id, loginCustomerId: c.login_customer_id, accountName: c.account_name,
  currency: c.currency, timeZone: c.time_zone, testAccount: c.test_account, connectedBy: c.connected_by,
  connectedAt: c.connected_at.toISOString(), error: c.error,
});

// ---------------------------------------------------------------- settings

interface SettingsRow { monthly_budget_micros: string | null; goal_ids: string[]; instructions: string; updated_by: string | null; updated_at: Date | null }

export async function getSettings(pid: string): Promise<AdsSettings> {
  const [r] = await query<SettingsRow>('SELECT monthly_budget_micros, goal_ids, instructions, updated_by, updated_at FROM google_ads_settings WHERE project_id = $1', [pid]);
  return {
    monthlyBudget: r?.monthly_budget_micros == null ? null : toMoney(r.monthly_budget_micros),
    goalIds: r?.goal_ids ?? [],
    instructions: r?.instructions ?? '',
    updatedBy: r?.updated_by ?? null,
    updatedAt: r?.updated_at?.toISOString() ?? null,
  };
}

const MAX_BUDGET = 100_000_000;

/** PATCH /google-ads/settings */
export async function saveSettings(project: Project, email: string, body: Record<string, unknown>): Promise<AdsSetup> {
  const cur = await getSettings(project.id);
  let budget = cur.monthlyBudget;
  if ('monthlyBudget' in body) {
    const v = body.monthlyBudget;
    if (v === null || v === '') budget = null;
    else if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_BUDGET) budget = Math.round(v * 100) / 100;
    else throw new HttpError(400, 'The monthly budget is an amount above 0');
  }
  let goalIds = cur.goalIds;
  if ('goalIds' in body) {
    if (!Array.isArray(body.goalIds) || body.goalIds.some((g) => typeof g !== 'string')) throw new HttpError(400, 'goalIds is a list of goal ids');
    const known = new Set((await listGoals(project.id)).map((g) => g.id));
    const unknown = (body.goalIds as string[]).filter((g) => !known.has(g));
    if (unknown.length) throw new HttpError(400, 'One of those goals doesn’t exist (any more)');
    goalIds = [...new Set(body.goalIds as string[])];
  }
  let instructions = cur.instructions;
  if ('instructions' in body) {
    if (typeof body.instructions !== 'string' || body.instructions.length > 2000) throw new HttpError(400, 'Instructions are text, at most 2000 characters');
    instructions = body.instructions.trim();
  }
  await query(
    `INSERT INTO google_ads_settings (project_id, monthly_budget_micros, goal_ids, instructions, updated_by, updated_at) VALUES ($1, $2, $3::jsonb, $4, $5, now())
     ON CONFLICT (project_id) DO UPDATE SET monthly_budget_micros = EXCLUDED.monthly_budget_micros, goal_ids = EXCLUDED.goal_ids,
       instructions = EXCLUDED.instructions, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
    [project.id, budget == null ? null : Math.round(budget * MICROS), JSON.stringify(goalIds), instructions, email],
  );
  return setup(project, email);
}

// ---------------------------------------------------------------- setup

/** GET /google-ads */
export async function setup(project: Project, email: string): Promise<AdsSetup> {
  const [conn, app, token, admin, settings] = await Promise.all([getConn(project.id), googleApp(), developerToken(), isAdmin(email), getSettings(project.id)]);
  return {
    googleApp: !!app, developerToken: !!token, canManage: project.role === 'owner', admin,
    connection: conn ? toConnection(conn) : null, settings,
  };
}

/** Whether Google Ads can be connected on this install. */
export async function adsAvailable(): Promise<boolean> {
  const [app, token] = await Promise.all([googleApp(), developerToken()]);
  return !!app && !!token;
}

// ---------------------------------------------------------------- the install's developer token (admins)

export async function appSettings(email: string): Promise<AdsAppSettings> {
  await requireAdmin(email);
  const [token, app] = await Promise.all([developerToken(true), googleApp(true)]); // fresh: see googleAppSettings
  return { developerTokenSet: !!token, googleApp: !!app };
}

/** PUT /api/install/google-ads {developerToken} */
export async function saveDeveloperToken(email: string, body: { developerToken?: unknown }): Promise<AdsAppSettings> {
  await requireAdmin(email);
  const t = typeof body.developerToken === 'string' ? body.developerToken.trim() : '';
  if (!/^[\w-]{10,64}$/.test(t)) throw new HttpError(400, 'That doesn’t look like a Google Ads developer token (API Center of a Google Ads manager account: 22 letters, digits, - and _)');
  await putSecret(DEVELOPER_TOKEN_SECRET, t, email, 'Google Ads developer token for WGO');
  return appSettings(email);
}

export async function deleteDeveloperToken(email: string): Promise<AdsAppSettings> {
  await requireAdmin(email);
  await putSecret(DEVELOPER_TOKEN_SECRET, null, email);
  return appSettings(email);
}

// ---------------------------------------------------------------- OAuth

/** Google Ads states are told apart from Search Console's on the shared /google/callback by this prefix. */
const PREFIX = 'ads.';
export const isAdsState = (state: string) => state.startsWith(PREFIX);

/** GET /google-ads/install-url */
export async function installUrl(pid: string, email: string, apiDomain: string, returnTo: string | null): Promise<string> {
  const app = await googleApp();
  if (!app) throw new HttpError(409, 'This WGO has no Google OAuth client yet: an admin adds one on the Google Search page');
  if (!(await developerToken())) throw new HttpError(409, 'This WGO has no Google Ads developer token yet: an admin adds one on the Google Ads page');
  return authorizeUrl(app, apiDomain, PREFIX + signState(app.clientSecret, pid, email, returnTo), ADS_SCOPE);
}

/** Verify a callback's state before anything else (a bad link never reaches Google). */
export async function callbackState(state: string): Promise<{ pid: string; email: string; returnTo: string | null }> {
  const app = await googleApp();
  if (!app || !isAdsState(state)) throw new HttpError(400, 'Bad state');
  const s = verifyState(app.clientSecret, state.slice(PREFIX.length));
  return { pid: s.pid, email: s.email, returnTo: s.returnTo };
}

/**
 * The OAuth callback (handlers/google.ts): keep the refresh token. Connecting again with the same Google account
 * keeps the picked Ads account; another Google account has to pick again.
 */
export async function completeOAuth(code: string, state: string, apiDomain: string): Promise<void> {
  const app = await googleApp();
  if (!app) throw new HttpError(400, 'Bad state');
  const { pid, email } = await callbackState(state);
  const { refreshToken, email: account } = await exchangeCode(app, code, apiDomain, ADS_SCOPE);
  forgetToken(cacheKey(pid));
  const cur = await getConn(pid);
  if (cur) {
    const same = cur.account === account;
    await query(
      `UPDATE google_ads_connections SET account = $2, credential = $3, connected_by = $4, connected_at = now(), error = NULL
         ${same ? '' : ', customer_id = NULL, login_customer_id = NULL, account_name = NULL, currency = NULL, time_zone = NULL, test_account = false'}
       WHERE project_id = $1`,
      [pid, account, refreshToken, email],
    );
  } else {
    await query('INSERT INTO google_ads_connections (project_id, account, credential, connected_by) VALUES ($1, $2, $3, $4)', [pid, account, refreshToken, email]);
  }
}

// ---------------------------------------------------------------- accounts

const MAX_ROOTS = 50;

interface ClientRow { customerClient?: { id?: string; descriptiveName?: string; manager?: boolean; currencyCode?: string; timeZone?: string; testAccount?: boolean; level?: string | number } }

/**
 * GET /google-ads/accounts: every Ads account the Google account reaches, directly or through a manager account
 * (managers themselves have no campaigns, so they're left out). A direct path wins over one through a manager.
 */
export async function accounts(pid: string): Promise<AdsAccount[]> {
  const c = await getConn(pid);
  if (!c) throw new HttpError(409, 'Google Ads isn’t connected');
  const api = apiFor(c);
  const roots = (await api.accessible()).slice(0, MAX_ROOTS);
  const found = new Map<string, AdsAccount>();
  const failures: unknown[] = [];
  const lists = await Promise.all(roots.map((root) => api.search<ClientRow>({ customerId: root, loginCustomerId: root },
    `SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager, customer_client.currency_code,
            customer_client.time_zone, customer_client.test_account, customer_client.level
       FROM customer_client WHERE customer_client.status = 'ENABLED'`)
    .then((rows) => ({ root, rows }))
    .catch((err) => {
      // a cancelled or unreachable account among several shouldn't hide the others
      console.warn(JSON.stringify({ msg: 'google ads: listing an account failed', project: pid, root, error: String(err) }));
      failures.push(err);
      return { root, rows: [] as ClientRow[] };
    })));
  for (const { root, rows } of lists) {
    for (const r of rows) {
      const cc = r.customerClient;
      if (!cc?.id || cc.manager) continue;
      const id = String(cc.id);
      const direct = id === root;
      if (found.has(id) && !direct) continue;
      found.set(id, {
        customerId: id, loginCustomerId: direct ? null : root, name: cc.descriptiveName || `Account ${formatId(id)}`,
        currency: cc.currencyCode ?? '', timeZone: cc.timeZone ?? 'UTC', testAccount: !!cc.testAccount,
      });
    }
  }
  // every account failed: Google's reason (a test-only developer token, the API off …), not "no campaigns"
  if (!found.size && roots.length && failures.length === roots.length) throw failures[0];
  if (!found.size && roots.length) throw new HttpError(409, 'That Google account reaches no Google Ads account with campaigns. Connect another Google account');
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const formatId = (id: string) => id.replace(/\D/g, '').replace(/^(\d{3})(\d{3})(\d{4})$/, '$1-$2-$3');

/** PATCH /google-ads {customerId, loginCustomerId}: pick one of the accounts it reaches. */
export async function pickAccount(project: Project, email: string, body: { customerId?: unknown; loginCustomerId?: unknown }): Promise<AdsSetup> {
  const id = typeof body.customerId === 'string' ? body.customerId.replace(/\D/g, '') : '';
  const login = typeof body.loginCustomerId === 'string' && body.loginCustomerId ? body.loginCustomerId.replace(/\D/g, '') : null;
  if (!id) throw new HttpError(400, 'customerId is required');
  const list = await accounts(project.id);
  const a = list.find((x) => x.customerId === id && (x.loginCustomerId ?? null) === login) ?? list.find((x) => x.customerId === id);
  if (!a) throw new HttpError(400, 'The connected Google account can’t reach that Ads account');
  await query(
    `UPDATE google_ads_connections SET customer_id = $2, login_customer_id = $3, account_name = $4, currency = $5, time_zone = $6, test_account = $7, error = NULL
      WHERE project_id = $1`,
    [project.id, a.customerId, a.loginCustomerId, a.name, a.currency, a.timeZone, a.testAccount],
  );
  forgetAds(project.id);
  return setup(project, email);
}

/** DELETE /google-ads: plans, the change log and the settings stay. */
export async function disconnect(pid: string): Promise<void> {
  await query('DELETE FROM google_ads_connections WHERE project_id = $1', [pid]);
  forgetToken(cacheKey(pid));
  forgetAds(pid);
}

// ---------------------------------------------------------------- campaign tagging

/** What WGO adds to landing page URLs so visits can be matched to campaigns. */
export const TAGS: Array<[string, string]> = [['utm_source', 'google'], ['utm_medium', 'cpc'], ['utm_campaign', '{campaignid}']];

/** The account's suffix with the tags it lacks added (keys it already sets are left alone). */
export function withTags(suffix: string | null): string {
  const parts = (suffix ?? '').replace(/^[?&]+/, '').split('&').filter(Boolean);
  const keys = new Set(parts.map((p) => p.split('=')[0].toLowerCase()));
  for (const [k, v] of TAGS) if (!keys.has(k)) parts.push(`${k}=${v}`);
  return parts.join('&');
}

export const setsCampaign = (suffix: string | null | undefined) => /(^|[?&])utm_campaign=/i.test(suffix ?? '');

/** POST /google-ads/tagging: add utm_source/medium/campaign to the account's final URL suffix. */
export async function addTagging(project: Project, email: string): Promise<AdsSetup> {
  const c = await connectedAccount(project.id);
  await withAds(c, async (api, t) => {
    const [row] = await api.search<{ customer?: { finalUrlSuffix?: string } }>(t, 'SELECT customer.final_url_suffix FROM customer');
    const cur = row?.customer?.finalUrlSuffix ?? null;
    const next = withTags(cur);
    if (next !== (cur ?? '')) await api.setFinalUrlSuffix(t, next);
  });
  forgetAds(project.id);
  return setup(project, email);
}
