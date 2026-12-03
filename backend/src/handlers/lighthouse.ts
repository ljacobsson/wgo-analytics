import type { Context } from 'aws-lambda';
import { runDue } from '../lib/lighthouse';
import { openAuditor } from '../lib/lighthouse/audit';

/**
 * Scheduled every 15 minutes, and started by Run now (one at a time): Lighthouse audits of the pages that are due
 * (lib/lighthouse.ts), one after another. With nothing due it costs two queries and never starts the browser.
 */
export async function handler(_event: unknown, context: Context): Promise<{ audited: number; failed: number }> {
  // no new page after this: one page on both devices can take up to 4 minutes (2 × AUDIT_TIMEOUT_MS)
  const deadline = Date.now() + Math.min(context.getRemainingTimeInMillis() - 300_000, 10 * 60_000);
  const result = await runDue(deadline, openAuditor);
  if (result.audited || result.failed) console.log(JSON.stringify(result));
  return result;
}
