import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { randomUUID } from 'node:crypto';
import type { Project, SummaryDeck, SummaryReport } from '../../contract';
import { shotKey } from '../competitors/shots';
import { HttpError } from '../http';
import { siteShots } from '../sites';
import { location } from '../store/files';
import { CARLITO } from './carlito';
import { deckHtml } from './html';
import { runForDeck } from './index';
import { renderPdf } from './pdf';
import { buildDeck } from './pptx';
import type { DeckInput, SlideImage } from './slides';

/** How long the download link works; the bucket expires exports/ after a day. */
const DECK_URL_TTL_SECONDS = 15 * 60;

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

/** The pixel size in a JPEG's frame header (SOFn), or null when it isn't a JPEG. */
export function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 8 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; } // fill byte
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; } // markers without a length
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] };
    i += 2 + ((b[i + 2] << 8) | b[i + 3]);
  }
  return null;
}

const slideImage = (b: Uint8Array | null): SlideImage | null => {
  const size = b && jpegSize(b);
  return size ? { data: `data:image/jpeg;base64,${Buffer.from(b).toString('base64')}`, ...size } : null;
};

/** The competitor report's screenshots the slides show (two per brief), by `${checkId}:${path}`; pruned ones are left out. */
async function reportShots(pid: string, report: SummaryReport): Promise<Record<string, SlideImage>> {
  const wanted = report.sections.flatMap((s) => s.brief?.shots.slice(0, 2) ?? []);
  const out: Record<string, SlideImage> = {};
  await Promise.all(wanted.map(async (x) => {
    const img = slideImage(await location().get(shotKey(pid, x.competitorId, x.checkId, x.path)).catch(() => null));
    if (img) out[`${x.checkId}:${x.path}`] = img;
  }));
  return out;
}

/** What a deck is drawn from: the run's stored report and the site's latest screenshots (for the cover). */
async function deckInput(project: Pick<Project, 'id' | 'name'>, id: string, runId: string): Promise<{ d: DeckInput; filename: string }> {
  const [{ summary, run }, shots] = await Promise.all([runForDeck(project.id, id, runId), siteShots(project.id).catch(() => null)]);
  const site = shots && { origin: shots.origin, desktop: slideImage(shots.desktop), mobile: slideImage(shots.mobile) };
  return {
    d: { projectName: project.name, summaryName: summary.name, report: run.report!, site, shots: await reportShots(project.id, run.report!) },
    filename: `${slug(project.name) || 'wgo'}-${slug(summary.name) || 'summary'}-${run.period.from.slice(0, 10)}`,
  };
}

/** A file handed over like a SQL export: a short-lived S3 link, or locally the file itself. */
async function handOver(pid: string, body: Uint8Array, filename: string, ext: 'pptx' | 'pdf'): Promise<SummaryDeck> {
  const loc = location();
  if (!loc.s3) return { url: null, content: Buffer.from(body).toString('base64'), filename };
  const key = `exports/project_id=${pid}/${randomUUID()}.${ext}`;
  await loc.put(key, body);
  return { url: await loc.presignGet(key, DECK_URL_TTL_SECONDS, filename), filename };
}

/**
 * POST …/summaries/{id}/runs/{runId}/pptx: the run's deck, built from its stored report now (so old runs get the
 * current slide design).
 */
export async function summaryDeck(project: Pick<Project, 'id' | 'name'>, id: string, runId: string): Promise<SummaryDeck> {
  const { d, filename } = await deckInput(project, id, runId);
  return handOver(project.id, await buildDeck(d), `${filename}.pptx`, 'pptx');
}

/** The same slides as a PDF, rendered where Chromium is: SummaryFunction ({ action: 'pdf' }), or locally with CHROME_PATH. */
export async function pdfFile(project: Pick<Project, 'id' | 'name'>, id: string, runId: string): Promise<SummaryDeck> {
  const { d, filename } = await deckInput(project, id, runId);
  return handOver(project.id, await renderPdf(deckHtml(d, CARLITO)), `${filename}.pdf`, 'pdf');
}

let lambda: LambdaClient | undefined;

/**
 * POST …/summaries/{id}/runs/{runId}/pdf. The API function has no browser, so SummaryFunction (with the Chromium
 * layer) renders and stores the file while the request waits; it answers with the download link.
 */
export async function summaryPdf(project: Pick<Project, 'id' | 'name'>, id: string, runId: string): Promise<SummaryDeck> {
  await runForDeck(project.id, id, runId); // 404 / 409 here, before starting a browser
  const fn = process.env.SUMMARY_FUNCTION;
  if (!fn) {
    if (!process.env.CHROME_PATH) throw new HttpError(501, 'PDFs need Chromium: set CHROME_PATH to a local Chrome or Chromium');
    return pdfFile(project, id, runId);
  }
  lambda ??= new LambdaClient({});
  const out = await lambda.send(new InvokeCommand({
    FunctionName: fn, InvocationType: 'RequestResponse',
    Payload: Buffer.from(JSON.stringify({ action: 'pdf', projectId: project.id, projectName: project.name, id, runId })),
  }));
  const text = out.Payload ? Buffer.from(out.Payload).toString('utf8') : '';
  if (out.FunctionError) {
    console.error('summary pdf failed', text);
    throw new HttpError(502, 'The PDF couldn’t be made; try again in a minute');
  }
  return JSON.parse(text) as SummaryDeck;
}
