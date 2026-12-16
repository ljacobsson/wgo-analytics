import { randomUUID } from 'node:crypto';
import type { Project, SummaryDeck } from '../../contract';
import { location } from '../store/files';
import { runForDeck } from './index';
import { buildDeck } from './pptx';

/** How long the download link works; the bucket expires exports/ after a day. */
const DECK_URL_TTL_SECONDS = 15 * 60;

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

/**
 * POST …/summaries/{id}/runs/{runId}/pptx: the run's deck, built from its stored report now (so old runs get the
 * current slide design), handed over like a SQL export: a short-lived S3 link, or locally the file itself.
 */
export async function summaryDeck(project: Pick<Project, 'id' | 'name'>, id: string, runId: string): Promise<SummaryDeck> {
  const { summary, run } = await runForDeck(project.id, id, runId);
  const body = await buildDeck({ projectName: project.name, summaryName: summary.name, report: run.report! });
  const filename = `${slug(project.name) || 'wgo'}-${slug(summary.name) || 'summary'}-${run.period.from.slice(0, 10)}.pptx`;
  const loc = location();
  if (!loc.s3) return { url: null, content: Buffer.from(body).toString('base64'), filename };
  const key = `exports/project_id=${project.id}/${randomUUID()}.pptx`;
  await loc.put(key, body);
  return { url: await loc.presignGet(key, DECK_URL_TTL_SECONDS, filename), filename };
}
