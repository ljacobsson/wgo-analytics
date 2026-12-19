import { randomBytes } from 'node:crypto';
import type { DashboardConfig, DashboardShare, DashboardTile, QuerySpec, SharedDashboard, SharedTileData } from '../contract';
import { getDashboard, TILE_RANGES } from './dashboards';
import { query } from './db';
import { HttpError } from './http';
import * as QY from './query';
import * as SQL from './sql';

/**
 * Public dashboard links: one dashboard, readable by anyone with the link, without signing in. The token in the
 * link is the only credential, and it opens nothing but that dashboard:
 *
 * - the viewer never sends a query, range or filter: the server runs the tiles' saved queries over the dashboard's
 *   saved range and filters (a tile's own range where it has one), and answers per tile id;
 * - what the page gets back is what the dashboard shows: tile titles, measures and results. SQL tiles' query text,
 *   who made the dashboard and the project are left out;
 * - the link is looked up on every request, so turning it off or replacing it works at once, and deleting the
 *   dashboard (or its project) removes it.
 *
 * Kiosk tokens (lib/kiosks.ts) are a different thing: they read the project's whole analytics.
 */

const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const TOKEN_RE = /^dsh_[A-Za-z0-9]{40}$/;
const RANGE_MS: Record<(typeof TILE_RANGES)[number], number> = { '15m': 15 * 60e3, '1h': 3600e3, '24h': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3 };
const DEFAULT_RANGE = '24h';
/** Rows a SQL tile's chart gets (as in lib/dashboards.ts tileData) */
const SQL_TILE_ROWS = 5000;
/** Results are reused for a minute per container: a busy public page doesn't rerun every query per viewer. */
const RESULT_MS = 60_000;
const TOUCH_EVERY_MS = 10 * 60_000;

export function generateShareToken(): string {
  // 40 chars over a 62-symbol alphabet ≈ 238 bits; the modulo bias is irrelevant at this length
  let out = 'dsh_';
  for (const b of randomBytes(40)) out += ALPHABET[b % ALPHABET.length];
  return out;
}

// ---------------------------------------------------------------- management (project members)

interface ShareRow { token: string; created_by: string; created_at: Date; last_viewed_at: Date | null }
const toShare = (r: ShareRow): DashboardShare => ({
  token: r.token, createdBy: r.created_by, createdAt: r.created_at.toISOString(), lastViewedAt: r.last_viewed_at?.toISOString() ?? null,
});

export async function getShare(pid: string, dashboardId: string): Promise<DashboardShare | null> {
  await getDashboard(pid, dashboardId); // 404 for a dashboard that isn't there
  const [row] = await query<ShareRow>('SELECT token, created_by, created_at, last_viewed_at FROM dashboard_shares WHERE project_id = $1 AND dashboard_id = $2', [pid, dashboardId]);
  return row ? toShare(row) : null;
}

/** Turn the public link on, or replace it with a new one (the old link stops working). */
export async function createShare(pid: string, dashboardId: string, email: string): Promise<DashboardShare> {
  await getDashboard(pid, dashboardId);
  const [row] = await query<ShareRow>(
    `INSERT INTO dashboard_shares (project_id, dashboard_id, token, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (project_id, dashboard_id) DO UPDATE SET token = EXCLUDED.token, created_by = EXCLUDED.created_by, created_at = now(), last_viewed_at = NULL
     RETURNING token, created_by, created_at, last_viewed_at`,
    [pid, dashboardId, generateShareToken(), email],
  );
  return toShare(row);
}

export async function deleteShare(pid: string, dashboardId: string): Promise<void> {
  await getDashboard(pid, dashboardId);
  await query('DELETE FROM dashboard_shares WHERE project_id = $1 AND dashboard_id = $2', [pid, dashboardId]);
}

// ---------------------------------------------------------------- the public page (share token)

export interface ShareAuth {
  token: string;
  projectId: string;
  dashboardId: string;
  name: string;
  config: DashboardConfig;
  updatedAt: Date;
  lastViewedAt: Date | null;
}

export async function authenticateShare(token: string | undefined): Promise<ShareAuth> {
  if (!token || !TOKEN_RE.test(token)) throw new HttpError(401, 'This link is not valid.');
  const [row] = await query<{ project_id: string; dashboard_id: string; name: string; config: DashboardConfig; updated_at: Date; last_viewed_at: Date | null; expires_at: Date | null }>(
    `SELECT s.project_id, s.dashboard_id, d.name, d.config, d.updated_at, s.last_viewed_at, p.expires_at
       FROM dashboard_shares s
       JOIN dashboards d ON d.project_id = s.project_id AND d.id = s.dashboard_id
       JOIN projects p ON p.id = s.project_id
      WHERE s.token = $1`,
    [token],
  );
  if (!row || (row.expires_at && row.expires_at.getTime() <= Date.now())) throw new HttpError(401, 'This link was turned off or replaced.');
  return { token, projectId: row.project_id, dashboardId: row.dashboard_id, name: row.name, config: row.config, updatedAt: row.updated_at, lastViewedAt: row.last_viewed_at };
}

/** A tile as the public page gets it: everything it needs to draw, without a SQL tile's query text. */
export function publicTile(t: DashboardTile): DashboardTile {
  return t.sql ? { ...t, sql: { ...t.sql, query: '' } } : t;
}

/** GET /share/v1/dashboard */
export async function sharedDashboard(auth: ShareAuth): Promise<SharedDashboard> {
  if (!auth.lastViewedAt || Date.now() - auth.lastViewedAt.getTime() > TOUCH_EVERY_MS) {
    await query('UPDATE dashboard_shares SET last_viewed_at = now() WHERE token = $1', [auth.token]).catch((e) => console.warn('share touch failed', e));
  }
  const c = auth.config;
  return {
    name: auth.name,
    range: c.range ?? DEFAULT_RANGE,
    ...(c.filters?.length ? { filters: c.filters } : {}),
    tiles: c.tiles.map(publicTile),
    updatedAt: auth.updatedAt.toISOString(),
  };
}

/** The query a tile runs for its chart type: the same as the dashboard page's (dashboard/src/dashboards/Tile.tsx tileSpec). */
export function tileSpec(t: DashboardTile): QuerySpec | null {
  if (t.viz === 'text' || t.sql || !t.measures.length) return null;
  const measures = t.measures.map(({ source, agg, field, metric, filters }) => ({ source, agg, ...(field ? { field } : {}), ...(metric ? { metric } : {}), ...(filters?.length ? { filters } : {}) }));
  const groupBy = measures.length === 1 && t.groupBy ? t.groupBy : undefined;
  switch (t.viz) {
    case 'number': return { shape: 'series', measures, compare: true };
    case 'top': return groupBy ? { shape: 'top', measures: measures.slice(0, 1), groupBy, limit: t.limit ?? 10 } : null;
    case 'table': return groupBy ? { shape: 'top', measures, groupBy, limit: t.limit ?? 10 } : { shape: 'total', measures, compare: true };
    default: return { shape: 'series', measures, ...(groupBy ? { groupBy, limit: t.limit ?? 5 } : {}) };
  }
}

/** The window a tile shows: its own range, or the dashboard's, ending now (to the minute, so results can be reused). */
export function tileWindow(t: DashboardTile, c: DashboardConfig, now = Date.now()): { from: Date; to: Date } {
  const preset = (t.range ?? c.range ?? DEFAULT_RANGE) as keyof typeof RANGE_MS;
  const ms = RANGE_MS[preset] ?? RANGE_MS[DEFAULT_RANGE];
  const to = new Date(Math.floor(now / 60e3) * 60e3);
  return { from: new Date(to.getTime() - ms), to };
}

const results = new Map<string, { exp: number; value: Promise<SharedTileData> }>();

/** GET /share/v1/tiles/{tileId} */
export function sharedTileData(auth: ShareAuth, tileId: string, now = Date.now()): Promise<SharedTileData> {
  const tile = auth.config.tiles.find((t) => t.id === tileId);
  if (!tile || tile.viz === 'text') throw new HttpError(404, 'No such tile on this dashboard');
  const w = tileWindow(tile, auth.config, now);
  const key = `${auth.projectId}|${auth.dashboardId}|${auth.updatedAt.getTime()}|${tileId}|${w.to.getTime()}`;
  const hit = results.get(key);
  if (hit && hit.exp > now) return hit.value;
  const value = runTile(auth, tile, w);
  results.set(key, { exp: now + RESULT_MS, value });
  value.catch(() => results.delete(key));
  for (const [k, v] of results) if (v.exp <= now || results.size > 500) results.delete(k);
  return value;
}

async function runTile(auth: ShareAuth, tile: DashboardTile, w: { from: Date; to: Date }): Promise<SharedTileData> {
  const window = { from: w.from.toISOString(), to: w.to.toISOString() };
  if (tile.sql) {
    try {
      const r = await SQL.run(auth.projectId, { sql: tile.sql.query, ...window, limit: SQL_TILE_ROWS });
      // only the rows: not how long it took or how much it read
      return { ...window, sql: { columns: r.columns, rows: r.rows, truncated: r.truncated, elapsedMs: 0, scanned: { files: 0, bytes: 0 } } };
    } catch (e) {
      // the database's message can quote the query; the page only learns that it failed
      if (e instanceof HttpError && e.status < 500) throw new HttpError(422, 'This tile’s query failed.');
      throw e;
    }
  }
  const spec = tileSpec(tile);
  if (!spec) throw new HttpError(404, 'This tile has nothing to show');
  // everything here comes from the saved dashboard; nothing from the request
  const result = await QY.query(auth.projectId, { q: JSON.stringify(spec), ...window, ...(auth.config.filters?.length ? { filters: JSON.stringify(auth.config.filters) } : {}) });
  return { ...window, result };
}
