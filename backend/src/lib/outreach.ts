import type { BufferChannel, BufferConnection, OutreachAutoMode, OutreachPostMode, OutreachSettings, OutreachSetup, Project } from '../contract';
import { bufferApi, BufferAuthError, CONNECT_URL, KEY_URL, type BufferApi, type BufferChannelRow } from './buffer/api';
import { query } from './db';
import { HttpError } from './http';
import { getSecret, putSecret } from './installSettings';

/**
 * Outreach settings: a project's connection to Buffer, which posts to the social channels connected there, and which of
 * those channels outreach may use. Owners connect with a personal Buffer API key; it's kept as a secret
 * (buffer/<project id>), the table only has its last 4 characters. Any member can see the setup and the channels.
 */

/** Seam for tests: Buffer's API for a key. */
export const seam: { api: (apiKey: string) => BufferApi } = { api: (k) => bufferApi(k) };

export const secretName = (pid: string) => `buffer/${pid}`;

interface ConnRow {
  project_id: string;
  key_hint: string;
  account_id: string;
  account_email: string | null;
  account_name: string | null;
  organizations: Array<{ id: string; name: string }>;
  organization_id: string | null;
  connected_by: string;
  connected_at: Date;
  checked_at: Date;
  error: string | null;
}

async function getConn(pid: string): Promise<ConnRow | null> {
  const [r] = await query<ConnRow>('SELECT * FROM buffer_connections WHERE project_id = $1', [pid]);
  return r ?? null;
}

const toConnection = (c: ConnRow): BufferConnection => ({
  keyHint: c.key_hint, accountEmail: c.account_email, accountName: c.account_name, organizations: c.organizations,
  organizationId: c.organization_id, connectedBy: c.connected_by, connectedAt: c.connected_at.toISOString(),
  checkedAt: c.checked_at.toISOString(), error: c.error,
});

/** Runs a Buffer call with the project's key; a refused key is saved on the connection (and shown), the next success clears it. */
async function withBuffer<T>(c: ConnRow, fn: (api: BufferApi) => Promise<T>): Promise<T> {
  const key = await getSecret(secretName(c.project_id));
  if (!key) {
    const msg = 'The Buffer API key is missing. Connect Buffer again.';
    await query('UPDATE buffer_connections SET error = $2 WHERE project_id = $1', [c.project_id, msg]);
    throw new HttpError(409, msg);
  }
  try {
    const out = await fn(seam.api(key));
    if (c.error) await query('UPDATE buffer_connections SET error = NULL WHERE project_id = $1', [c.project_id]);
    return out;
  } catch (err) {
    if (err instanceof BufferAuthError) {
      await query('UPDATE buffer_connections SET error = $2 WHERE project_id = $1', [c.project_id, err.message]);
      throw new HttpError(409, err.message);
    }
    throw err;
  }
}

// ---------------------------------------------------------------- settings

interface SettingsRow { post_mode: OutreachPostMode; channel_ids: string[]; auto: OutreachAutoMode | null; per_week: number | null; language: string | null; updated_by: string | null; updated_at: Date | null }

export const DEFAULT_PER_WEEK = 3, MAX_PER_WEEK = 14;
const AUTO_MODES: OutreachAutoMode[] = ['off', 'review', 'buffer'];

const names = new Intl.DisplayNames(['en'], { type: 'language' });
/** A language tag ("sv", "en-GB") in its canonical form, or null for automatic; 400 for anything else. */
export function validLanguage(v: unknown): string | null {
  if (v == null || v === '') return null;
  let tag: string | undefined;
  try { [tag] = typeof v === 'string' && v.length <= 35 ? Intl.getCanonicalLocales(v.trim()) : []; } catch { tag = undefined; }
  if (!tag || names.of(tag) === tag) throw new HttpError(400, 'language is a language tag, like "sv" or "en-GB", or null for automatic');
  return tag;
}
/** "Swedish (sv)", for the model. */
export const languageName = (tag: string) => `${names.of(tag) ?? tag} (${tag})`;

export async function getSettings(pid: string): Promise<OutreachSettings> {
  const [r] = await query<SettingsRow>('SELECT post_mode, channel_ids, auto, per_week, language, updated_by, updated_at FROM outreach_settings WHERE project_id = $1', [pid]);
  return {
    postMode: r?.post_mode === 'queue' ? 'queue' : 'draft',
    channelIds: r?.channel_ids ?? [],
    auto: r?.auto && AUTO_MODES.includes(r.auto) ? r.auto : 'off',
    perWeek: r?.per_week ?? DEFAULT_PER_WEEK,
    language: r?.language ?? null,
    updatedBy: r?.updated_by ?? null,
    updatedAt: r?.updated_at?.toISOString() ?? null,
  };
}

async function putSettings(pid: string, email: string, s: Pick<OutreachSettings, 'postMode' | 'channelIds' | 'auto' | 'perWeek' | 'language'>): Promise<void> {
  await query(
    `INSERT INTO outreach_settings (project_id, post_mode, channel_ids, auto, per_week, language, updated_by, updated_at) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, now())
     ON CONFLICT (project_id) DO UPDATE SET post_mode = EXCLUDED.post_mode, channel_ids = EXCLUDED.channel_ids, auto = EXCLUDED.auto,
       per_week = EXCLUDED.per_week, language = EXCLUDED.language, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
    [pid, s.postMode, JSON.stringify(s.channelIds), s.auto, s.perWeek, s.language, email],
  );
}

/** GET /outreach */
export async function setup(project: Project): Promise<OutreachSetup> {
  const [conn, settings] = await Promise.all([getConn(project.id), getSettings(project.id)]);
  return { canManage: project.role === 'owner', connection: conn ? toConnection(conn) : null, settings, keyUrl: KEY_URL, connectUrl: CONNECT_URL };
}

/** PATCH /outreach OutreachSettingsInput (owners) */
export async function saveSettings(project: Project, email: string, body: Record<string, unknown>): Promise<OutreachSetup> {
  const pid = project.id;
  const cur = await getSettings(pid);
  let { postMode, channelIds, auto, perWeek, language } = cur;
  if ('language' in body) language = validLanguage(body.language);
  if ('postMode' in body) {
    if (body.postMode !== 'draft' && body.postMode !== 'queue') throw new HttpError(400, 'postMode is draft or queue');
    postMode = body.postMode;
  }
  if ('auto' in body) {
    if (!AUTO_MODES.includes(body.auto as OutreachAutoMode)) throw new HttpError(400, 'auto is off, review or buffer');
    auto = body.auto as OutreachAutoMode;
  }
  if ('perWeek' in body) {
    const n = body.perWeek;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_PER_WEEK) throw new HttpError(400, `perWeek is a whole number from 1 to ${MAX_PER_WEEK}`);
    perWeek = n;
  }
  const conn = await getConn(pid);
  if ('organizationId' in body) {
    if (!conn) throw new HttpError(409, 'Connect Buffer first');
    const org = body.organizationId;
    if (typeof org !== 'string' || !conn.organizations.some((o) => o.id === org)) throw new HttpError(400, 'That Buffer organization isn’t in the connected account');
    if (org !== conn.organization_id) {
      await query('UPDATE buffer_connections SET organization_id = $2 WHERE project_id = $1', [pid, org]);
      forgetChannels(pid);
      channelIds = []; // channels belong to an organization
      conn.organization_id = org;
    }
  }
  if ('channelIds' in body) {
    const ids = body.channelIds;
    if (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string') || ids.length > 100) throw new HttpError(400, 'channelIds is a list of Buffer channel ids');
    if (ids.length) {
      if (!conn?.organization_id) throw new HttpError(409, 'Connect Buffer and pick an organization first');
      const known = new Map((await channelRows(conn, false)).map((c) => [c.id, c]));
      const unknown = (ids as string[]).filter((id) => !known.has(id));
      if (unknown.length) throw new HttpError(400, 'One of those channels isn’t in the Buffer organization (any more). Refresh the list.');
    }
    channelIds = [...new Set(ids as string[])];
  }
  await putSettings(pid, email, { postMode, channelIds, auto, perWeek, language });
  return setup(project);
}

// ---------------------------------------------------------------- connecting

function validKey(v: unknown): string {
  const k = typeof v === 'string' ? v.trim() : '';
  if (!k) throw new HttpError(400, 'Paste a Buffer API key');
  if (k.length < 8 || k.length > 1000 || /\s/.test(k)) throw new HttpError(400, 'That doesn’t look like a Buffer API key');
  return k;
}

/** PUT /outreach/buffer {apiKey} (owners): checks the key with Buffer, then saves it. Reconnecting keeps the chosen organization when the account still has it. */
export async function connect(project: Project, email: string, body: { apiKey?: unknown }): Promise<OutreachSetup> {
  const key = validKey(body.apiKey);
  let account;
  try {
    account = await seam.api(key).account();
  } catch (err) {
    if (err instanceof BufferAuthError) throw new HttpError(400, 'Buffer didn’t accept that API key. Copy it again from Buffer (Settings, API).');
    throw err;
  }
  const prev = await getConn(project.id);
  const orgs = account.organizations;
  const org = prev?.organization_id && orgs.some((o) => o.id === prev.organization_id) ? prev.organization_id : orgs[0]?.id ?? null;
  await putSecret(secretName(project.id), key, email, `WGO outreach: Buffer API key for project ${project.id}`);
  await query(
    `INSERT INTO buffer_connections (project_id, key_hint, account_id, account_email, account_name, organizations, organization_id, connected_by, connected_at, checked_at, error)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, now(), now(), NULL)
     ON CONFLICT (project_id) DO UPDATE SET key_hint = EXCLUDED.key_hint, account_id = EXCLUDED.account_id, account_email = EXCLUDED.account_email,
       account_name = EXCLUDED.account_name, organizations = EXCLUDED.organizations, organization_id = EXCLUDED.organization_id,
       connected_by = EXCLUDED.connected_by, connected_at = EXCLUDED.connected_at, checked_at = EXCLUDED.checked_at, error = NULL`,
    [project.id, key.slice(-4), account.id, account.email, account.name, JSON.stringify(orgs), org, email],
  );
  // another Buffer account (or organization) has other channels
  if (prev && (prev.account_id !== account.id || prev.organization_id !== org)) {
    const s = await getSettings(project.id);
    await putSettings(project.id, email, { ...s, channelIds: [] });
  }
  forgetChannels(project.id);
  return setup(project);
}

/** DELETE /outreach/buffer (owners): forgets the key. The settings stay; nothing changes in Buffer. */
export async function disconnect(project: Project, email: string): Promise<OutreachSetup> {
  await query('DELETE FROM buffer_connections WHERE project_id = $1', [project.id]);
  await putSecret(secretName(project.id), null, email);
  forgetChannels(project.id);
  return setup(project);
}

// ---------------------------------------------------------------- channels

const CHANNELS_TTL = 60_000;
const channelCache = new Map<string, { org: string; rows: BufferChannelRow[]; exp: number }>();
const forgetChannels = (pid: string) => channelCache.delete(pid);

async function channelRows(c: ConnRow, refresh: boolean): Promise<BufferChannelRow[]> {
  const org = c.organization_id!;
  const hit = channelCache.get(c.project_id);
  if (!refresh && hit && hit.org === org && hit.exp > Date.now()) return hit.rows;
  const rows = await withBuffer(c, (api) => api.channels(org));
  channelCache.set(c.project_id, { org, rows, exp: Date.now() + CHANNELS_TTL });
  return rows;
}

/** GET /outreach/channels[?refresh=1]: the channels of the chosen organization. A refresh also reads the account's organizations again. */
export async function channels(pid: string, refresh: boolean): Promise<BufferChannel[]> {
  let c = await getConn(pid);
  if (!c) throw new HttpError(409, 'Buffer isn’t connected: a project owner connects it on the Outreach page');
  if (refresh) {
    const account = await withBuffer(c, (api) => api.account());
    const org = c.organization_id && account.organizations.some((o) => o.id === c!.organization_id) ? c.organization_id : account.organizations[0]?.id ?? null;
    await query(
      'UPDATE buffer_connections SET organizations = $2::jsonb, organization_id = $3, account_email = $4, account_name = $5, checked_at = now(), error = NULL WHERE project_id = $1',
      [pid, JSON.stringify(account.organizations), org, account.email, account.name],
    );
    c = { ...c, organizations: account.organizations, organization_id: org, error: null };
  }
  if (!c.organization_id) return [];
  const [rows, settings] = await Promise.all([channelRows(c, refresh), getSettings(pid)]);
  const selected = new Set(settings.channelIds);
  return rows.map((r) => ({
    id: r.id, name: r.name, displayName: r.displayName, service: r.service, descriptor: r.descriptor, avatar: r.avatar, externalLink: r.externalLink,
    disconnected: r.isDisconnected, locked: r.isLocked, queuePaused: r.isQueuePaused, selected: selected.has(r.id),
  }));
}

// ---------------------------------------------------------------- for suggested posts (lib/outreachPosts.ts)

/** The connection and the chosen channels as Buffer has them now (read through the one-minute cache). */
export async function chosenChannels(pid: string): Promise<{ channels: BufferChannelRow[]; settings: OutreachSettings }> {
  const c = await getConn(pid);
  if (!c) throw new HttpError(409, 'Connect Buffer first (Outreach page, Settings)');
  if (!c.organization_id) throw new HttpError(409, 'Pick a Buffer organization first (Outreach page, Settings)');
  const [rows, settings] = await Promise.all([channelRows(c, false), getSettings(pid)]);
  const chosen = new Set(settings.channelIds);
  return { channels: rows.filter((r) => chosen.has(r.id)), settings };
}

/** Runs a Buffer call with the project's key (a refused key is saved on the connection). */
export async function withProjectBuffer<T>(pid: string, fn: (api: BufferApi) => Promise<T>): Promise<T> {
  const c = await getConn(pid);
  if (!c) throw new HttpError(409, 'Buffer isn’t connected any more (Outreach page, Settings)');
  return withBuffer(c, fn);
}
