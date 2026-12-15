import { randomBytes } from 'node:crypto';
import type { DemoShared } from '../../contract';
import { query } from '../db';
import { HttpError } from '../http';
import { createKiosk, deleteKiosk } from '../kiosks';
import { rawQuery } from '../store/duck';
import { renderPng } from './publish';
import { buildReport } from './report';
import { replayCardHtml, sharePage, type ReplayCard } from './shareHtml';

/**
 * Sharing a demo as a replay (docs/instant-demo.md). The owner's token is a kiosk token; sharing creates a second
 * kiosk on the demo's project, recorded in `demo_shares`, whose token reads the same demo but changes nothing (it
 * can't share, unshare or publish). The dashboard plays the run back to whoever opens the link: the run's own events,
 * in the order they arrived, then the finished dashboard.
 *
 * A shared demo is kept SHARE_DAYS after its run started, the time its recordings are kept (RECORDING_RETENTION_DAYS),
 * instead of the usual day. Unsharing deletes the replay kiosk and brings the expiry back to the day, or now when
 * that has passed.
 *
 * The link people pass around is the share's public page, `/s/<id>` next to the published reports' `/r/<id>`: link
 * previews never see what comes after `#`, so that page carries the preview's tags and a card of the run
 * (`/s/<id>/card.png`), then sends people on to the replay. The card is drawn on its first request and kept in
 * `demo_shares.card_png` once the run's last events are stored.
 */

export const SHARE_DAYS = 30;
const DEMO_OWNER = 'instant-demo@wgo.invalid'; // lib/demos.ts (which imports this module)
// the dashboard, served from DEMO_PUBLIC_URL like the published reports; DEMO_DASHBOARD_URL where it isn't (development)
const base = (env: NodeJS.ProcessEnv = process.env) => (env.DEMO_DASHBOARD_URL || env.DEMO_PUBLIC_URL || '').replace(/\/$/, '');
const replayUrl = (token: string, env = process.env) => `${base(env)}/#/demo/${token}`;
// the share's public page and card, served by the demo API behind DEMO_PUBLIC_URL (handlers/demo.ts)
const pageUrl = (id: string, env = process.env) => `${(env.DEMO_PUBLIC_URL || '').replace(/\/$/, '')}/s/${id}`;
const newId = () => randomBytes(9).toString('base64url');
const ID_RE = /^[A-Za-z0-9_-]{12}$/;

interface ShareRow { id: string | null; project_id: string; kiosk_id: string; token: string; created_at: Date; expires_at: Date }
const SELECT = `SELECT s.id, s.project_id, s.kiosk_id, k.token, s.created_at, p.expires_at
       FROM demo_shares s JOIN kiosks k ON k.project_id = s.project_id AND k.id = s.kiosk_id JOIN projects p ON p.id = s.project_id`;

async function shareRow(projectId: string): Promise<ShareRow | undefined> {
  const [r] = await query<ShareRow>(`${SELECT} WHERE s.project_id = $1 ORDER BY s.created_at LIMIT 1`, [projectId]);
  if (r && !r.id) {
    // shared before shares had public pages
    r.id = newId();
    await query('UPDATE demo_shares SET id = $3 WHERE project_id = $1 AND kiosk_id = $2 AND id IS NULL', [r.project_id, r.kiosk_id, r.id]);
  }
  return r;
}

const shared = (r: ShareRow, env = process.env): DemoShared => ({
  url: pageUrl(r.id!, env), imageUrl: `${pageUrl(r.id!, env)}/card.png`, createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(),
});

/** The demo's replay link, if the owner shared it. */
export async function sharedFor(projectId: string, env: NodeJS.ProcessEnv = process.env): Promise<DemoShared | null> {
  const r = await shareRow(projectId);
  return r ? shared(r, env) : null;
}

/** POST /demo/v1/share: shares the demo's finished run (or returns the link already shared). */
export async function shareDemo(projectId: string, env: NodeJS.ProcessEnv = process.env): Promise<DemoShared> {
  const existing = await shareRow(projectId);
  if (existing) return shared(existing, env);
  const [run] = await query<{ status: string; first_data_at: Date | null; created_at: Date }>(
    'SELECT status, first_data_at, created_at FROM demo_runs WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1', [projectId]);
  if (!run) throw new HttpError(404, 'This project is not a demo');
  if (run.status === 'queued' || run.status === 'running') throw new HttpError(409, 'The replay can be shared once the visitors are done.');
  if (!run.first_data_at) throw new HttpError(409, 'This demo recorded nothing to replay.');

  const kiosk = await createKiosk(projectId, DEMO_OWNER, { name: 'Shared replay' });
  await query('INSERT INTO demo_shares (project_id, kiosk_id, id) VALUES ($1, $2, $3)', [projectId, kiosk.id, newId()]);
  await query('UPDATE projects SET expires_at = greatest(expires_at, $2) WHERE id = $1', [projectId, new Date(run.created_at.getTime() + SHARE_DAYS * 86_400_000)]);
  // two requests at once can both get here: keep the first share, drop the other one's kiosk
  const first = (await shareRow(projectId))!;
  if (first.kiosk_id !== kiosk.id) await dropShare(projectId, kiosk.id);
  return shared(first, env);
}

/** DELETE /demo/v1/share: the replay link stops working, and the demo expires as an unshared one would. */
export async function unshareDemo(projectId: string, retentionHours: number, now = new Date()): Promise<{ ok: true }> {
  const rows = await query<{ kiosk_id: string }>('SELECT kiosk_id FROM demo_shares WHERE project_id = $1', [projectId]);
  if (!rows.length) return { ok: true };
  for (const r of rows) await dropShare(projectId, r.kiosk_id);
  const [run] = await query<{ created_at: Date }>('SELECT created_at FROM demo_runs WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1', [projectId]);
  if (run) {
    const usual = Math.max(run.created_at.getTime() + retentionHours * 3600_000, now.getTime());
    await query('UPDATE projects SET expires_at = least(expires_at, $2) WHERE id = $1', [projectId, new Date(usual)]);
  }
  return { ok: true };
}

async function dropShare(projectId: string, kioskId: string) {
  await query('DELETE FROM demo_shares WHERE project_id = $1 AND kiosk_id = $2', [projectId, kioskId]);
  await deleteKiosk(projectId, kioskId).catch((e) => {
    if (!(e instanceof HttpError && e.status === 404)) throw e;
  });
}

type Response = { status: number; type: string; body: string; base64?: boolean };
const notFound: Response = { status: 404, type: 'text/plain', body: 'Not found' };

/** GET /s/{id} and /s/{id}/card.png (public): the shared link's preview, then on to the replay. */
export async function publicShareResponse(id: string, what: 'page' | 'card', now = new Date(), render: (html: string) => Promise<Buffer> = renderPng): Promise<Response> {
  if (!ID_RE.test(id)) return notFound;
  const [r] = await query<ShareRow & { card_png: string | null }>(`${SELECT.replace('s.id,', 's.id, s.card_png,')} WHERE s.id = $1 AND p.expires_at > $2`, [id, now]);
  if (!r) return notFound;
  if (what === 'card' && r.card_png) return { status: 200, type: 'image/png', body: r.card_png, base64: true };

  const report = await buildReport(r.project_id, now);
  const o = report.observed;
  if (what === 'page') {
    const url = pageUrl(id);
    return { status: 200, type: 'text/html; charset=utf-8', body: sharePage(o, { url, imageUrl: `${url}/card.png`, target: replayUrl(r.token) }) };
  }
  const longest = [...report.simulated].sort((a, b) => b.pages.length - a.pages.length)[0];
  const card: ReplayCard = {
    host: o.host, measuredAt: o.measuredAt, sessions: o.sessions, pageviews: o.pageviews, clicks: o.clicks, pagesExplored: o.pagesExplored,
    bars: await bars(r.project_id), path: (longest?.pages ?? []).filter((p) => !p.includes('…')), screenshot: await screenshot(r.project_id),
  };
  const png = (await render(replayCardHtml(card))).toString('base64');
  // until the run's last events are stored the card can still change: draw it again next time
  if (report.ready) await query('UPDATE demo_shares SET card_png = $2 WHERE id = $1', [id, png]);
  return { status: 200, type: 'image/png', body: png, base64: true };
}

const screenshot = async (projectId: string) => (await query<{ screenshot: string | null }>(
  'SELECT screenshot FROM demo_runs WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1', [projectId]))[0]?.screenshot ?? null;

const BARS = 28;

/** The run's visitor actions over its length, per slice, by kind: the card's chart (vitals and scrolls left out). */
async function bars(projectId: string): Promise<ReplayCard['bars']> {
  const out = Array.from({ length: BARS }, () => ({ pageview: 0, click: 0, other: 0 }));
  const [run] = await query<{ first_data_at: Date | null; finished_at: Date | null }>(
    'SELECT first_data_at, finished_at FROM demo_runs WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1', [projectId]);
  if (!run?.first_data_at) return out;
  const from = new Date(run.first_data_at.getTime() - 1000), to = new Date(Math.max((run.finished_at ?? new Date()).getTime(), from.getTime() + 60_000));
  const rows = await rawQuery<{ ts: Date | string; type: string }>(projectId, { from, to },
    `SELECT ts, type FROM events WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND type IN ('pageview', 'click', 'custom', 'error', 'http_error') LIMIT 20000`,
    [projectId, from, to]).catch(() => []);
  const span = to.getTime() - from.getTime();
  for (const e of rows) {
    const i = Math.min(BARS - 1, Math.max(0, Math.floor(((new Date(e.ts).getTime() - from.getTime()) / span) * BARS)));
    if (e.type === 'pageview') out[i].pageview++;
    else if (e.type === 'click') out[i].click++;
    else out[i].other++;
  }
  return out;
}
