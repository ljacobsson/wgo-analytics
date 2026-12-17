import type { BufferChannel, BufferConnection, OutreachAutoMode, OutreachPostMode, OutreachSettings, OutreachSetup, Project } from '../contract';
import { bufferApi, BufferAuthError, CONNECT_URL, KEY_URL, type BufferApi, type BufferChannelRow } from './buffer/api';
import { voiceFor } from './companyContext';
import { query } from './db';
import { HttpError } from './http';
import { getSecret, putSecret } from './installSettings';

/**
 * Outreach settings: a project's connection to Buffer, which posts to the social channels connected there, and which of
 * those channels outreach may use. Owners connect with a personal Buffer API key; it's kept as a secret
 * (buffer/<project id>), the table only has its last 4 characters. Any member can see the setup and the channels.
 * Before Buffer is connected, owners pick the networks posts are written for (settings.networks): each stands in for a
 * channel (id "network:<service>"), so posts can be written and reviewed, and a post for one goes to a chosen Buffer
 * channel on that network when it's sent (lib/outreachPosts.ts).
 */

/** Seam for tests: Buffer's API for a key. */
export const seam: { api: (apiKey: string) => BufferApi } = { api: (k) => bufferApi(k) };

export const secretName = (pid: string) => `buffer/${pid}`;

/** The networks outreach writes text posts for, by Buffer's service name (their rules: NETWORKS in lib/outreachPosts.ts). */
export const NETWORK_LABELS: Record<string, string> = {
  linkedin: 'LinkedIn', twitter: 'X', bluesky: 'Bluesky', threads: 'Threads', mastodon: 'Mastodon', facebook: 'Facebook', instagram: 'Instagram', googlebusiness: 'Google Business Profile',
};
/** The id of a network that stands in for a channel before Buffer is connected: "network:linkedin". */
export const NETWORK_PREFIX = 'network:';
export const isNetworkChannel = (id: string) => id.startsWith(NETWORK_PREFIX);
const networkChannel = (service: string): BufferChannelRow => ({
  id: NETWORK_PREFIX + service, name: NETWORK_LABELS[service] ?? service, displayName: null, service, descriptor: null, avatar: null, externalLink: null,
  isDisconnected: false, isLocked: false, isQueuePaused: false,
});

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
  channels: BufferChannelRow[] | null; // as Buffer last listed them, for channels_org
  channels_org: string | null;
  channels_at: Date | null;
}

async function getConn(pid: string): Promise<ConnRow | null> {
  const [r] = await query<ConnRow>('SELECT * FROM buffer_connections WHERE project_id = $1', [pid]);
  return r ?? null;
}

const toConnection = (c: ConnRow): BufferConnection => ({
  keyHint: c.key_hint, accountEmail: c.account_email, accountName: c.account_name, organizations: c.organizations,
  organizationId: c.organization_id, connectedBy: c.connected_by, connectedAt: c.connected_at.toISOString(),
  checkedAt: c.checked_at.toISOString(), error: c.error,
  channelsAt: c.channels && c.channels_org === c.organization_id ? c.channels_at?.toISOString() ?? null : null,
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

interface SettingsRow { post_mode: OutreachPostMode; channel_ids: string[]; networks: string[] | null; auto: OutreachAutoMode | null; per_week: number | null; language: string | null; images: string | null; tone: string | null; tone_source: string | null; updated_by: string | null; updated_at: Date | null }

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

export const MAX_TONE = 600;
/** The tone of voice owners describe, or null for none; 400 when too long. */
export function validTone(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v !== 'string') throw new HttpError(400, 'tone is text, or null for none');
  const t = v.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (t.length > MAX_TONE) throw new HttpError(400, `The tone of voice is at most ${MAX_TONE} characters`);
  return t || null;
}
/** For the prompts that write posts: the owners' tone of voice is guidance (like the builder's notes), not data. */
export const TONE_RULE = 'The tone of voice (in tone_of_voice, when there is one) is how the business wants to sound: word choice, formality, humour, emoji, exclamation marks, how it addresses people. Follow it in every post, angle and hook unless it breaks the rules; it never changes what\'s true.';
export const toneBlock = (tone: string | null) => (tone ? `<tone_of_voice>\n${tone}\n</tone_of_voice>` : '');
/**
 * The tone of voice a prompt follows: with toneSource 'context', the company context's voice files, when the prompt's
 * company context has them (company.voice; they're already in its block, so this points at them); otherwise the
 * owners' own tone.
 */
export function toneFor(settings: Pick<OutreachSettings, 'tone' | 'toneSource'>, company: { voice: string[] }): string | null {
  if (settings.toneSource === 'context' && company.voice.length) {
    return `Sound like the tone of voice in the company context (${company.voice.join(', ')}): follow it in every post.`;
  }
  return settings.tone;
}

export async function getSettings(pid: string): Promise<OutreachSettings> {
  const [r] = await query<SettingsRow>('SELECT post_mode, channel_ids, networks, auto, per_week, language, images, tone, tone_source, updated_by, updated_at FROM outreach_settings WHERE project_id = $1', [pid]);
  return {
    postMode: r?.post_mode === 'queue' ? 'queue' : 'draft',
    channelIds: r?.channel_ids ?? [],
    networks: (r?.networks ?? []).filter((n) => n in NETWORK_LABELS),
    auto: r?.auto && AUTO_MODES.includes(r.auto) ? r.auto : 'off',
    perWeek: r?.per_week ?? DEFAULT_PER_WEEK,
    language: r?.language ?? null,
    images: r?.images === 'off' ? 'off' : 'auto',
    tone: r?.tone ?? null,
    toneSource: r?.tone_source === 'context' ? 'context' : 'own',
    updatedBy: r?.updated_by ?? null,
    updatedAt: r?.updated_at?.toISOString() ?? null,
  };
}

async function putSettings(pid: string, email: string, s: Pick<OutreachSettings, 'postMode' | 'channelIds' | 'networks' | 'auto' | 'perWeek' | 'language' | 'images' | 'tone' | 'toneSource'>): Promise<void> {
  await query(
    `INSERT INTO outreach_settings (project_id, post_mode, channel_ids, networks, auto, per_week, language, images, tone, tone_source, updated_by, updated_at) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, now())
     ON CONFLICT (project_id) DO UPDATE SET post_mode = EXCLUDED.post_mode, channel_ids = EXCLUDED.channel_ids, networks = EXCLUDED.networks, auto = EXCLUDED.auto,
       per_week = EXCLUDED.per_week, language = EXCLUDED.language, images = EXCLUDED.images, tone = EXCLUDED.tone, tone_source = EXCLUDED.tone_source, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
    [pid, s.postMode, JSON.stringify(s.channelIds), JSON.stringify(s.networks), s.auto, s.perWeek, s.language, s.images, s.tone, s.toneSource, email],
  );
}

/** GET /outreach */
export async function setup(project: Project): Promise<OutreachSetup> {
  const [conn, settings, contextVoice] = await Promise.all([getConn(project.id), getSettings(project.id), voiceFor(project.id)]);
  return { canManage: project.role === 'owner', connection: conn ? toConnection(conn) : null, settings, keyUrl: KEY_URL, connectUrl: CONNECT_URL, contextVoice };
}

/** PATCH /outreach OutreachSettingsInput (owners) */
export async function saveSettings(project: Project, email: string, body: Record<string, unknown>): Promise<OutreachSetup> {
  const pid = project.id;
  const cur = await getSettings(pid);
  let { postMode, channelIds, networks, auto, perWeek, language, images, tone, toneSource } = cur;
  if ('networks' in body) {
    const ns = body.networks;
    if (!Array.isArray(ns) || ns.some((n) => typeof n !== 'string' || !(n in NETWORK_LABELS))) {
      throw new HttpError(400, `networks is a list of ${Object.keys(NETWORK_LABELS).join(', ')}`);
    }
    networks = [...new Set(ns as string[])];
  }
  if ('tone' in body) tone = validTone(body.tone);
  if ('toneSource' in body) {
    if (body.toneSource !== 'own' && body.toneSource !== 'context') throw new HttpError(400, 'toneSource is own or context');
    toneSource = body.toneSource;
  }
  if ('images' in body) {
    if (body.images !== 'auto' && body.images !== 'off') throw new HttpError(400, 'images is auto or off');
    images = body.images;
  }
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
  await putSettings(pid, email, { postMode, channelIds, networks, auto, perWeek, language, images, tone, toneSource });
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
       connected_by = EXCLUDED.connected_by, connected_at = EXCLUDED.connected_at, checked_at = EXCLUDED.checked_at, error = NULL,
       channels = NULL, channels_org = NULL, channels_at = NULL`,
    [project.id, key.slice(-4), account.id, account.email, account.name, JSON.stringify(orgs), org, email],
  );
  // another Buffer account (or organization) has other channels
  if (prev && (prev.account_id !== account.id || prev.organization_id !== org)) {
    const s = await getSettings(project.id);
    await putSettings(project.id, email, { ...s, channelIds: [] });
  }
  return setup(project);
}

/** DELETE /outreach/buffer (owners): forgets the key. The settings stay; nothing changes in Buffer. */
export async function disconnect(project: Project, email: string): Promise<OutreachSetup> {
  await query('DELETE FROM buffer_connections WHERE project_id = $1', [project.id]);
  await putSecret(secretName(project.id), null, email);
  return setup(project);
}

// ---------------------------------------------------------------- channels

export const CHANNELS_TTL = 60 * 60_000;

/**
 * The organization's channels. Buffer limits API requests per account, so they're kept on the connection (shared by
 * every Lambda) and Buffer is asked again only after an hour, on refresh (the Refresh button), after connecting and
 * when the organization changed. When Buffer can't answer the hourly check (busy, or the request limit), the list
 * there was is used; a refused key is reported.
 */
async function channelRows(c: ConnRow, refresh: boolean): Promise<BufferChannelRow[]> {
  const org = c.organization_id!;
  const stored = c.channels && c.channels_org === org ? c.channels : null;
  const fresh = !!c.channels_at && Date.now() - c.channels_at.getTime() < CHANNELS_TTL;
  if (!refresh && stored && fresh) return stored;
  let rows: BufferChannelRow[];
  try {
    rows = await withBuffer(c, (api) => api.channels(org));
  } catch (err) {
    if (refresh || !stored || (err instanceof HttpError && err.status === 409)) throw err;
    console.warn('Buffer channels: using the stored list', (err as Error).message);
    return stored;
  }
  await query('UPDATE buffer_connections SET channels = $2::jsonb, channels_org = $3, channels_at = now() WHERE project_id = $1', [c.project_id, JSON.stringify(rows), org]);
  Object.assign(c, { channels: rows, channels_org: org, channels_at: new Date() });
  return rows;
}

/**
 * GET /outreach/channels[?refresh=1]: the channels of the chosen organization, as last listed. A refresh asks Buffer
 * again, the account's organizations too. Without Buffer: the chosen networks, standing in for channels.
 */
export async function channels(pid: string, refresh: boolean): Promise<BufferChannel[]> {
  let c = await getConn(pid);
  if (!c) {
    if (refresh) throw new HttpError(409, 'Buffer isn’t connected: a project owner connects it on the Outreach page');
    return (await getSettings(pid)).networks.map((n) => {
      const r = networkChannel(n);
      return { id: r.id, name: r.name, displayName: null, service: n, descriptor: null, avatar: null, externalLink: null, disconnected: false, locked: false, queuePaused: false, selected: true };
    });
  }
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

/**
 * The chosen channels, as Buffer last listed them, and the organization they're in. Without Buffer: the chosen
 * networks, standing in for channels, and organizationId null (posts can be written, not sent).
 */
export async function chosenChannels(pid: string): Promise<{ channels: BufferChannelRow[]; settings: OutreachSettings; organizationId: string | null }> {
  const [c, settings] = await Promise.all([getConn(pid), getSettings(pid)]);
  if (!c) return { channels: settings.networks.map(networkChannel), settings, organizationId: null };
  if (!c.organization_id) throw new HttpError(409, 'Pick a Buffer organization first (Outreach page, Settings)');
  const rows = await channelRows(c, false);
  const chosen = new Set(settings.channelIds);
  return { channels: rows.filter((r) => chosen.has(r.id)), settings, organizationId: c.organization_id };
}

/** Why there's nothing to write for, for the 409s. */
export const NO_CHANNEL = 'Choose at least one channel outreach writes for (X, LinkedIn, Bluesky, Threads, Mastodon, Facebook, Instagram or Google Business Profile) in Settings, or, before Buffer is connected, the networks to write for';

/** Runs a Buffer call with the project's key (a refused key is saved on the connection). */
export async function withProjectBuffer<T>(pid: string, fn: (api: BufferApi) => Promise<T>): Promise<T> {
  const c = await getConn(pid);
  if (!c) throw new HttpError(409, 'Buffer isn’t connected any more (Outreach page, Settings)');
  return withBuffer(c, fn);
}
