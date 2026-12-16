import type { SummaryDeck } from '../contract';
import { runSummary } from '../lib/summaries';
import { pdfFile } from '../lib/summaries/deck';

type RunRequest = { action?: 'run'; projectId: string; id: string };
type PdfRequest = { action: 'pdf'; projectId: string; projectName: string; id: string; runId: string };

/**
 * Invoked by lib/summaries:
 *  - asynchronously with one executive summary run (index.ts, dispatch): computes its report, keeps it, then notifies
 *    the triggers and emails the recipients. Never retried (MaximumRetryAttempts 0): a run that doesn't finish is
 *    marked failed by the monitor's sweep.
 *  - synchronously for a run's PDF (deck.ts, summaryPdf): prints the slides with Chromium, stores the file under
 *    exports/ and answers with its download link.
 */
export async function handler(req: RunRequest | PdfRequest): Promise<{ ok: true } | SummaryDeck> {
  if (req.action === 'pdf') return pdfFile({ id: req.projectId, name: req.projectName }, req.id, req.runId);
  await runSummary(req.projectId, req.id);
  return { ok: true };
}
