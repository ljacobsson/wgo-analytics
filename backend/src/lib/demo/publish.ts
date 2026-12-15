import { randomBytes } from 'node:crypto';
import type { DemoPublicReport, DemoPublished } from '../../contract';
import { query } from '../db';
import { HttpError } from '../http';
import { buildReport, publicReport } from './report';
import { cardHtml, missingPage, reportPage } from './reportHtml';

/**
 * Publishing a demo's Website Experience Report (docs/instant-demo.md, phase 3). Reports are private until the
 * token holder publishes one, explicitly. Publishing stores a snapshot of the report's `observed` part (counts,
 * ratings, sanitized paths, findings written from numbers: nothing else) and its share card as PNG, both in
 * `demo_reports`, so the public page doesn't depend on the demo's project, which expires after a day. The token
 * holder can unpublish while the demo lasts; every published report is deleted after DEMO_REPORT_DAYS (30).
 */

export const reportDays = (env: NodeJS.ProcessEnv = process.env) => {
  const n = Number(env.DEMO_REPORT_DAYS);
  return Number.isFinite(n) && n >= 1 && n <= 365 ? n : 30;
};
const base = (env: NodeJS.ProcessEnv = process.env) => (env.DEMO_PUBLIC_URL || '').replace(/\/$/, '');
export const tryUrl = (env: NodeJS.ProcessEnv = process.env) => env.DEMO_INFO_URL || 'https://wgo-analytics.com/try/';
const ID_RE = /^[A-Za-z0-9_-]{12}$/;

interface Row { id: string; created_at: Date; expires_at: Date }
const published = (r: Row, env = process.env): DemoPublished => ({
  id: r.id, url: `${base(env)}/r/${r.id}`, imageUrl: `${base(env)}/r/${r.id}/card.png`, createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(),
});

/** The published report of the demo's latest run, if any. */
export async function publishedFor(projectId: string, now = new Date()): Promise<DemoPublished | null> {
  const [r] = await query<Row>('SELECT id, created_at, expires_at FROM demo_reports WHERE project_id = $1 AND expires_at > $2 ORDER BY created_at DESC LIMIT 1', [projectId, now]);
  return r ? published(r) : null;
}

/** Renders the share card: our own HTML, nothing loaded from anywhere, no scripts. */
export async function renderCard(report: DemoPublicReport): Promise<Buffer> {
  return renderPng(cardHtml(report));
}

/** A 1200x630 PNG of our own HTML: JavaScript off, every request but data: URLs aborted, a proxy that goes nowhere. */
export async function renderPng(html: string): Promise<Buffer> {
  const { launchBrowser } = await import('../screenshot');
  const { browser } = await launchBrowser({ width: 1200, height: 630, deviceScaleFactor: 1, isMobile: false, hasTouch: false, isLandscape: true }, { args: ['--proxy-server=127.0.0.1:9', '--proxy-bypass-list=<-loopback>'] });
  try {
    // the subset of puppeteer's Page this needs (lib/screenshot.ts types only what the crawlers use)
    const page = (await browser.newPage()) as unknown as {
      setJavaScriptEnabled(on: boolean): Promise<void>;
      setRequestInterception(on: boolean): Promise<void>;
      on(event: 'request', fn: (r: { url(): string; continue(): Promise<void>; abort(): Promise<void> }) => void): void;
      setContent(html: string, opts: { waitUntil: string; timeout: number }): Promise<void>;
      screenshot(opts: { type: 'png'; clip: { x: number; y: number; width: number; height: number } }): Promise<Uint8Array>;
    };
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', (r) => void (r.url().startsWith('data:') ? r.continue() : r.abort()));
    await page.setContent(html, { waitUntil: 'load', timeout: 10_000 });
    return Buffer.from(await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: 1200, height: 630 } }));
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** POST /demo/v1/report: publishes the demo's report (or returns the one already published). */
export async function publishReport(projectId: string, now = new Date(), render: typeof renderCard = renderCard): Promise<DemoPublished> {
  const existing = await publishedFor(projectId, now);
  if (existing) return existing;
  const report = await buildReport(projectId, now);
  if (!report.ready) throw new HttpError(409, 'The report is ready shortly after the visitors are done.');
  const [run] = await query<{ id: string }>('SELECT id FROM demo_runs WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1', [projectId]);
  const snapshot = publicReport(report.observed);
  const png = await render(snapshot);
  const id = randomBytes(9).toString('base64url');
  const expires = new Date(now.getTime() + reportDays() * 86_400_000);
  const [row] = await query<Row>(
    `INSERT INTO demo_reports (id, run_id, project_id, host, report, card_png, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, created_at, expires_at`,
    [id, run.id, projectId, snapshot.host, JSON.stringify(snapshot), png.toString('base64'), now, expires],
  );
  return published(row);
}

/** DELETE /demo/v1/report */
export async function unpublishReport(projectId: string): Promise<{ ok: true }> {
  await query('DELETE FROM demo_reports WHERE project_id = $1', [projectId]);
  return { ok: true };
}

/** GET /r/{id} and /r/{id}/card.png (public). */
export async function publicReportResponse(id: string, what: 'page' | 'card', now = new Date()): Promise<{ status: number; type: string; body: string; base64?: boolean }> {
  const missing = { status: 404, type: 'text/html; charset=utf-8', body: missingPage(tryUrl()) };
  if (!ID_RE.test(id)) return missing;
  const [r] = await query<{ id: string; report: DemoPublicReport; card_png: string | null; created_at: Date; expires_at: Date }>(
    'SELECT id, report, card_png, created_at, expires_at FROM demo_reports WHERE id = $1 AND expires_at > $2', [id, now]);
  if (!r) return what === 'card' ? { status: 404, type: 'text/plain', body: 'Not found' } : missing;
  if (what === 'card') return r.card_png ? { status: 200, type: 'image/png', body: r.card_png, base64: true } : { status: 404, type: 'text/plain', body: 'Not found' };
  const p = published(r);
  // rebuilt from the stored snapshot through the same filter, so the page can only ever show public fields
  return { status: 200, type: 'text/html; charset=utf-8', body: reportPage(publicReport(r.report), { url: p.url, imageUrl: p.imageUrl, tryUrl: tryUrl() }) };
}
