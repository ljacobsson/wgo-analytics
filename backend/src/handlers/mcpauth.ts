import type { CloudFormationCustomResourceEvent, Context } from 'aws-lambda';
import {
  CognitoIdentityProviderClient, CreateUserPoolClientCommand, DeleteUserPoolClientCommand, DescribeUserPoolClientCommand,
  DescribeUserPoolCommand, ListUserPoolClientsCommand, ResourceNotFoundException, UpdateUserPoolClientCommand, UpdateUserPoolCommand,
  type DcrConfigurationType, type UpdateUserPoolClientRequest, type UpdateUserPoolRequest, type UserPoolClientType, type UserPoolType,
} from '@aws-sdk/client-cognito-identity-provider';
import { query } from '../lib/db';
import { getSecret, getSetting, putSecret, setSetting, type McpSetting } from '../lib/installSettings';

/**
 * Cognito's MCP auth for the user pool: dynamic client registration (DCR, which CloudFormation has no property for
 * yet) and the app clients AI assistants registered. This is the only code with permission to change the pool.
 *
 * Registration is authenticated, never open: only WGO's /mcp/register (lib/mcp/http.ts) registers clients, with an
 * initial access token from the *registrar*, a confidential app client this function creates while MCP is on. It
 * holds the aws.cognito/dcr/register scope and only the client credentials grant; its secret is kept in Secrets
 * Manager (<stack>/mcp-registrar). Registering at Cognito's own /oauth2/register without a token gets 401.
 *
 * Invoked:
 * - as a CloudFormation custom resource on every deploy: applies the admins' choice saved in install_settings ('mcp').
 *   MCP is on unless an admin turned it off. It also saves the pool id and allowed scopes for the actions below;
 * - by the API ({ action: 'set', enabled }) when an admin flips the install's switch on the MCP page;
 * - by the MCP server and the API for one client: 'lockClient' after WGO registered it (only the OAuth flow, no
 *   password or custom sign-in), 'describeClient' (name and callback URLs of a client registered before WGO did the
 *   registering) and 'deleteClient' (its last approval was revoked);
 * - every day ({ action: 'sweep' }): deletes registered clients nobody approved (lib/mcpGrants.ts) after a while.
 *
 * UpdateUserPool resets every setting it isn't given to its default, so the current configuration is read
 * first and sent back unchanged with only DcrConfiguration replaced. CloudFormation's own UserPool updates
 * may in turn drop DcrConfiguration, so the template re-runs this whenever the pool's configuration changes.
 *
 * Properties: UserPoolId, AllowedScopes (string[]).
 */

export const REGISTER_SCOPE = 'aws.cognito/dcr/register';
const REGISTRAR_SECRET = 'mcp-registrar';
/** How long a registered client may wait for its first approval: WGO's own registrations, and older ones. */
export const UNAPPROVED_HOURS = { wgo: 24, legacy: 14 * 24 } as const;
const MAX_DELETES_PER_SWEEP = 100;

const cognito = new CognitoIdentityProviderClient({});

/** UpdateUserPool fields that DescribeUserPool returns under the same name (PoolName is `Name` there). */
const COPIED = [
  'Policies', 'DeletionProtection', 'LambdaConfig', 'AutoVerifiedAttributes', 'SmsVerificationMessage', 'EmailVerificationMessage',
  'EmailVerificationSubject', 'VerificationMessageTemplate', 'SmsAuthenticationMessage', 'UserAttributeUpdateSettings', 'MfaConfiguration',
  'DeviceConfiguration', 'EmailConfiguration', 'SmsConfiguration', 'UserPoolTags', 'AdminCreateUserConfig', 'UserPoolAddOns',
  'AccountRecoverySetting', 'UserPoolTier', 'KeyConfiguration', 'IssuerConfiguration', 'AcrConfiguration',
] as const satisfies ReadonlyArray<keyof UpdateUserPoolRequest & keyof UserPoolType>;

export function updateRequest(pool: UserPoolType, dcr: DcrConfigurationType): UpdateUserPoolRequest {
  const req: UpdateUserPoolRequest = { UserPoolId: pool.Id, PoolName: pool.Name, DcrConfiguration: dcr };
  for (const key of COPIED) if (pool[key] !== undefined) (req as unknown as Record<string, unknown>)[key] = pool[key];
  // Describe reports the deprecated single-version trigger next to its successor; sending both is rejected
  // when they disagree, and PreTokenGenerationConfig carries everything.
  if (req.LambdaConfig?.PreTokenGenerationConfig) req.LambdaConfig = { ...req.LambdaConfig, PreTokenGeneration: undefined };
  return req;
}

export function dcrConfig(enabled: boolean, allowedScopes: string[]): DcrConfigurationType {
  if (!enabled) return { EnableStatus: 'Disabled' };
  return {
    EnableStatus: 'Enabled',
    // only with an initial access token, which only the registrar gets (WGO's /mcp/register registers for clients)
    OpenDcrEnabled: false,
    AuthenticatedGrantTypes: ['code'],
    AllowedScopes: allowedScopes,
  };
}

// ---------------------------------------------------------------- the registrar client

interface Registrar { clientId: string; clientSecret: string; userPoolId: string }

async function describeClient(userPoolId: string, clientId: string): Promise<UserPoolClientType | null> {
  try {
    return (await cognito.send(new DescribeUserPoolClientCommand({ UserPoolId: userPoolId, ClientId: clientId }))).UserPoolClient ?? null;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return null;
    throw err;
  }
}

async function savedRegistrar(): Promise<Registrar | null> {
  const raw = await getSecret(REGISTRAR_SECRET, true);
  return raw ? (JSON.parse(raw) as Registrar) : null;
}

/** The registrar client exists in this pool with the register scope, and its secret is saved (DCR must be on). */
async function ensureRegistrar(userPoolId: string): Promise<void> {
  const saved = await savedRegistrar();
  if (saved?.userPoolId === userPoolId) {
    const c = await describeClient(userPoolId, saved.clientId);
    if (c?.AllowedOAuthScopes?.includes(REGISTER_SCOPE)) return;
    if (c) await cognito.send(new DeleteUserPoolClientCommand({ UserPoolId: userPoolId, ClientId: saved.clientId }));
  }
  const { UserPoolClient: c } = await cognito.send(new CreateUserPoolClientCommand({
    UserPoolId: userPoolId,
    ClientName: 'wgo-mcp-registrar',
    GenerateSecret: true,
    AllowedOAuthFlows: ['client_credentials'],
    AllowedOAuthScopes: [REGISTER_SCOPE],
    AllowedOAuthFlowsUserPoolClient: true,
    // an initial access token registers any number of clients until it expires: as short as Cognito allows
    AccessTokenValidity: 5,
    TokenValidityUnits: { AccessToken: 'minutes' },
    ExplicitAuthFlows: ['ALLOW_REFRESH_TOKEN_AUTH'],
    EnableTokenRevocation: true,
  }));
  if (!c?.ClientId || !c.ClientSecret) throw new Error('Cognito created the registrar client without a secret');
  await putSecret(REGISTRAR_SECRET, JSON.stringify({ clientId: c.ClientId, clientSecret: c.ClientSecret, userPoolId } satisfies Registrar), 'mcp-auth', 'WGO MCP registrar client (Cognito authenticated registration)');
}

/** Removes the registrar of this pool (before DCR goes off: while it is off, clients can't hold the register scope). */
async function removeRegistrar(userPoolId: string): Promise<void> {
  const saved = await savedRegistrar();
  if (!saved || saved.userPoolId !== userPoolId) return; // a replaced pool's: the new pool's registrar stays
  try {
    await cognito.send(new DeleteUserPoolClientCommand({ UserPoolId: userPoolId, ClientId: saved.clientId }));
  } catch (err) {
    if (!(err instanceof ResourceNotFoundException)) throw err;
  }
  await putSecret(REGISTRAR_SECRET, null, 'mcp-auth');
}

/** DCR on (authenticated) with the registrar, or the registrar gone and DCR off. */
async function applyMcp(userPoolId: string, enabled: boolean, scopes: string[]): Promise<void> {
  if (enabled) {
    await apply(userPoolId, dcrConfig(true, scopes));
    await ensureRegistrar(userPoolId);
  } else {
    await removeRegistrar(userPoolId);
    await apply(userPoolId, dcrConfig(false, []));
  }
}

// ---------------------------------------------------------------- registered clients

/** UpdateUserPoolClient fields that DescribeUserPoolClient returns: everything is sent back, or Cognito resets it. */
const CLIENT_COPIED = [
  'ClientName', 'RefreshTokenValidity', 'AccessTokenValidity', 'IdTokenValidity', 'TokenValidityUnits', 'ReadAttributes',
  'WriteAttributes', 'SupportedIdentityProviders', 'CallbackURLs', 'LogoutURLs', 'DefaultRedirectURI', 'AllowedOAuthFlows',
  'AllowedOAuthScopes', 'AllowedOAuthFlowsUserPoolClient', 'AnalyticsConfiguration', 'PreventUserExistenceErrors',
  'EnableTokenRevocation', 'EnablePropagateAdditionalUserContextData', 'AuthSessionValidity', 'RefreshTokenRotation',
] as const satisfies ReadonlyArray<keyof UpdateUserPoolClientRequest & keyof UserPoolClientType>;

/** A registered client limited to the OAuth flow and its refresh tokens: no InitiateAuth with passwords or custom auth. */
export function lockRequest(c: UserPoolClientType): UpdateUserPoolClientRequest {
  const req: UpdateUserPoolClientRequest = { UserPoolId: c.UserPoolId, ClientId: c.ClientId, ExplicitAuthFlows: ['ALLOW_REFRESH_TOKEN_AUTH'] };
  for (const key of CLIENT_COPIED) if (c[key] !== undefined) (req as unknown as Record<string, unknown>)[key] = c[key];
  // a registered client can't hold the register scope (Cognito rejects the update)
  if (req.AllowedOAuthScopes) req.AllowedOAuthScopes = req.AllowedOAuthScopes.filter((s) => s !== REGISTER_SCOPE);
  return req;
}

/** Only clients AI assistants registered: never the dashboard's or the registrar. */
async function registeredClient(userPoolId: string, clientId: string): Promise<UserPoolClientType | null> {
  const c = await describeClient(userPoolId, clientId);
  return c?.ClientType === 'DCR' ? c : null;
}

async function poolId(): Promise<string> {
  const s = await getSetting<McpSetting>('mcp');
  if (!s?.userPoolId) throw new Error('MCP auth was never deployed: deploy the stack again');
  return s.userPoolId;
}

async function lockClient(clientId: string): Promise<{ ok: true }> {
  const pool = await poolId();
  const c = await registeredClient(pool, clientId);
  if (!c) throw new Error(`No registered client ${clientId}`);
  await cognito.send(new UpdateUserPoolClientCommand(lockRequest(c)));
  return { ok: true };
}

async function describeRegistered(clientId: string): Promise<{ name: string | null; callbackUrls: string[] } | { missing: true }> {
  const c = await registeredClient(await poolId(), clientId);
  return c ? { name: c.ClientName ?? null, callbackUrls: c.CallbackURLs ?? [] } : { missing: true };
}

async function deleteClient(clientId: string): Promise<{ ok: true }> {
  const pool = await poolId();
  if (await registeredClient(pool, clientId)) await cognito.send(new DeleteUserPoolClientCommand({ UserPoolId: pool, ClientId: clientId }));
  return { ok: true };
}

/** Which registered clients to delete: nobody approved them, and they've had long enough. */
export function staleClients(rows: { client_id: string; source: string; created_at: Date }[], approved: Set<string>, now: Date): string[] {
  return rows
    .filter((r) => !approved.has(r.client_id))
    .filter((r) => now.getTime() - r.created_at.getTime() > (r.source === 'wgo' ? UNAPPROVED_HOURS.wgo : UNAPPROVED_HOURS.legacy) * 3_600_000)
    .map((r) => r.client_id);
}

/**
 * Daily: registered clients that nobody approved go after a day (a week or two for those from before WGO did the
 * registering), so registrations that never reached the consent page don't use up the pool's client quota.
 */
async function sweep(now = new Date()): Promise<{ deleted: number }> {
  const s = await getSetting<McpSetting>('mcp');
  if (!s?.userPoolId) return { deleted: 0 };
  const inPool: string[] = [];
  let next: string | undefined;
  do {
    const r = await cognito.send(new ListUserPoolClientsCommand({ UserPoolId: s.userPoolId, ClientType: 'DCR', MaxResults: 60, NextToken: next }));
    for (const c of r.UserPoolClients ?? []) if (c.ClientId) inPool.push(c.ClientId);
    next = r.NextToken;
  } while (next);
  const known = new Map((await query<{ client_id: string; source: string; created_at: Date }>('SELECT client_id, source, created_at FROM mcp_clients')).map((r) => [r.client_id, r]));
  for (const id of inPool) {
    if (known.has(id)) continue;
    await query(`INSERT INTO mcp_clients (client_id, source) VALUES ($1, 'legacy') ON CONFLICT (client_id) DO NOTHING`, [id]);
    known.set(id, { client_id: id, source: 'legacy', created_at: now });
  }
  const approved = new Set((await query<{ client_id: string }>('SELECT DISTINCT client_id FROM mcp_grants')).map((r) => r.client_id));
  const pool = new Set(inPool);
  const stale = staleClients([...known.values()].filter((r) => pool.has(r.client_id)), approved, now).slice(0, MAX_DELETES_PER_SWEEP);
  for (const id of stale) {
    await cognito.send(new DeleteUserPoolClientCommand({ UserPoolId: s.userPoolId, ClientId: id })).catch((err) => {
      if (!(err instanceof ResourceNotFoundException)) throw err;
    });
    await query('DELETE FROM mcp_clients WHERE client_id = $1', [id]);
  }
  // clients deleted elsewhere (the console, a replaced pool): their rows and approvals are of no use
  for (const id of known.keys()) {
    if (pool.has(id)) continue;
    await query('DELETE FROM mcp_grants WHERE client_id = $1', [id]);
    await query('DELETE FROM mcp_clients WHERE client_id = $1', [id]);
  }
  await query(`DELETE FROM mcp_registrations WHERE hour < now() - interval '1 day'`);
  if (stale.length) console.log(`deleted ${stale.length} unapproved MCP clients`);
  return { deleted: stale.length };
}

async function apply(userPoolId: string, dcr: DcrConfigurationType): Promise<void> {
  const { UserPool } = await cognito.send(new DescribeUserPoolCommand({ UserPoolId: userPoolId }));
  if (!UserPool) throw new Error(`User pool ${userPoolId} not found`);
  await cognito.send(new UpdateUserPoolCommand(updateRequest(UserPool, dcr)));
}

// ---------------------------------------------------------------- the install's switch

/** The switch on the MCP page: apply it to the pool, then remember it as the admins' choice. */
async function setFromApi(enabled: boolean): Promise<{ enabled: boolean }> {
  const s = await getSetting<McpSetting>('mcp');
  if (!s?.userPoolId) throw new Error('MCP auth was never deployed: deploy the stack again');
  await applyMcp(s.userPoolId, enabled, s.scopes ?? []);
  await setSetting('mcp', { ...s, enabled, chosen: true }, 'dashboard');
  return { enabled };
}

/**
 * What a deploy applies: an admin's choice, else on. A saved setting only ever written by deploys (updated_by 'deploy',
 * from when MCP started off because Cognito's registration was open) is the old default, not a choice.
 */
export function deployedEnabled(saved: McpSetting | null, updatedBy: string | null): boolean {
  if (!saved) return true;
  if (saved.chosen || (updatedBy && updatedBy !== 'deploy')) return saved.enabled === true;
  return true;
}

async function deployedState(props: { UserPoolId: string; AllowedScopes?: string[] }): Promise<boolean> {
  try {
    const [row] = await query<{ value: McpSetting; updated_by: string }>(`SELECT value, updated_by FROM install_settings WHERE key = 'mcp'`);
    const enabled = deployedEnabled(row?.value ?? null, row?.updated_by ?? null);
    const chosen = !!row && (row.value.chosen || row.updated_by !== 'deploy');
    await setSetting('mcp', { enabled, userPoolId: props.UserPoolId, scopes: props.AllowedScopes ?? [], ...(chosen ? { chosen: true } : {}) }, chosen ? 'dashboard' : 'deploy');
    return enabled;
  } catch (err) {
    console.warn('could not read or save the MCP setting, turning MCP auth on', err);
    return true;
  }
}

type Action =
  | { action: 'set'; enabled: boolean }
  | { action: 'lockClient' | 'describeClient' | 'deleteClient'; clientId: string }
  | { action: 'sweep' };

export async function handler(event: CloudFormationCustomResourceEvent | Action, context: Context): Promise<unknown> {
  if ('action' in event) {
    switch (event.action) {
      case 'set': return setFromApi(event.enabled === true);
      case 'lockClient': return lockClient(String(event.clientId));
      case 'describeClient': return describeRegistered(String(event.clientId));
      case 'deleteClient': return deleteClient(String(event.clientId));
      case 'sweep': return sweep();
      default: throw new Error(`Unknown action ${String((event as { action: unknown }).action)}`);
    }
  }
  const props = event.ResourceProperties as unknown as { UserPoolId: string; AllowedScopes?: string[] };
  let status: 'SUCCESS' | 'FAILED' = 'SUCCESS';
  let reason = '';
  try {
    if (event.RequestType === 'Delete') {
      // Best effort: the pool may already be gone (stack deletion, or a replaced pool), and a failed Delete
      // would leave the stack stuck.
      await applyMcp(props.UserPoolId, false, []).catch((err) => {
        if (!(err instanceof ResourceNotFoundException)) console.warn('could not disable DCR:', err);
      });
    } else {
      const enabled = await deployedState(props);
      console.log(`DCR ${enabled ? 'enabled (authenticated)' : 'disabled'} on ${props.UserPoolId}`, props.AllowedScopes);
      await applyMcp(props.UserPoolId, enabled, props.AllowedScopes ?? []);
    }
  } catch (err) {
    console.error(err);
    status = 'FAILED';
    reason = String((err as Error).message ?? err).slice(0, 500);
  }

  const body = JSON.stringify({
    Status: status,
    Reason: reason || `See CloudWatch log stream ${context.logStreamName}`,
    // one physical resource per pool: a replaced pool makes CloudFormation delete (disable) the old one
    PhysicalResourceId: `${props.UserPoolId}-mcp-auth`,
    StackId: event.StackId,
    RequestId: event.RequestId,
    LogicalResourceId: event.LogicalResourceId,
  });
  await fetch(event.ResponseURL, { method: 'PUT', body, headers: { 'content-type': '', 'content-length': String(Buffer.byteLength(body)) } });
}
