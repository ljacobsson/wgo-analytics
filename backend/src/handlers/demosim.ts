import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import type { DemoJob, ProgressBody } from '../lib/demos';
import { DEFAULT_DURATION_MS, simulate, type SimulationEvent, type SimulationResult } from '../lib/demo/simulate';

/**
 * The Instant Demo's simulated visitors (lib/demo/simulate.ts), one run per SQS message. This function has no
 * access to WGO's data: its role grants nothing beyond its queue. The visitors' events go through the public
 * ingest endpoint (DEMO_ENDPOINT) with the demo project's write key, like any browser's, and progress goes to the
 * demo API (DEMO_API_URL) with the run's secret from the message. A message is never retried: `start` claims the
 * run once, so a redelivery stops right there.
 */

type Report = (body: ProgressBody) => Promise<unknown>;

const REPORT_EVERY_MS = 1_500;
const ARM_GB_SECOND_USD = 0.0000133334;
const REQUEST_USD = 0.0000002;

/** What a run costs in Lambda compute (arm64), from its duration and the function's memory. 0 outside Lambda. */
export function runCost(ms: number, memoryMb = Number(process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE)): number {
  if (!Number.isFinite(memoryMb) || memoryMb <= 0) return 0;
  return (ms / 1000) * (memoryMb / 1024) * ARM_GB_SECOND_USD + REQUEST_USD;
}

/** How long the visitors browse: 90 seconds (DEMO_DURATION_SECONDS for development, up to 200; the function's timeout is 240 s). */
export function runDuration(env: NodeJS.ProcessEnv = process.env): number {
  const s = Number(env.DEMO_DURATION_SECONDS);
  return Number.isFinite(s) && s > 0 ? Math.min(200, Math.max(20, s)) * 1000 : DEFAULT_DURATION_MS;
}

export async function runDemo(job: DemoJob, report: Report, env: NodeJS.ProcessEnv = process.env): Promise<SimulationResult | null> {
  const durationMs = runDuration(env);
  try {
    await report({ kind: 'start', durationMs });
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'demo run not started', id: job.id, error: String((err as Error)?.message ?? err) }));
    return null;
  }
  const t0 = Date.now();
  let pending: SimulationEvent[] = [];
  let sending: Promise<void> | null = null;
  const send = async () => {
    if (!pending.length) return;
    const events = pending;
    pending = [];
    await report({ kind: 'events', events }).catch((err) => console.warn('demo progress', err));
  };
  const timer = setInterval(() => { sending ??= send().finally(() => { sending = null; }); }, REPORT_EVERY_MS);
  let result: SimulationResult | null = null;
  let shot: Promise<unknown> = Promise.resolve();
  try {
    result = await simulate({
      url: job.url, writeKey: job.writeKey, run: job.id, visitors: job.visitors, durationMs,
      endpoint: env.DEMO_ENDPOINT ?? '', infoUrl: env.DEMO_INFO_URL || 'https://wgo-analytics.com/try/',
      // development only: the dev server's endpoint is on localhost, which the proxy otherwise refuses
      trustEndpoint: env.DEMO_TRUST_ENDPOINT === '1' && !env.AWS_LAMBDA_FUNCTION_NAME,
      onEvent: (e) => {
        // the start page's screenshot goes on its own (it's large), the rest with the next progress report
        if (e.type === 'screenshot') shot = report({ kind: 'screenshot', jpeg: e.jpeg }).catch((err) => console.warn('demo screenshot', err));
        else if (pending.length < 1000) pending.push(e);
      },
    });
  } catch (err) {
    console.error('demo simulation failed', err);
  } finally {
    clearInterval(timer);
    await sending;
    await send();
    await shot;
  }
  const costUsd = runCost(Date.now() - t0);
  await report({ kind: 'finish', outcome: result?.outcome ?? 'failed', error: result?.error ?? (result ? null : 'The simulation failed.'), costUsd, result })
    .catch((err) => console.error('demo finish report failed', err));
  console.log(JSON.stringify({ msg: 'demo run', id: job.id, outcome: result?.outcome, durationMs: result?.durationMs, bytes: result?.network.bytes, costUsd }));
  return result;
}

/** Reports to the demo API over HTTPS. */
export function httpReporter(apiUrl: string, job: DemoJob): Report {
  return async (body) => {
    const res = await fetch(`${apiUrl.replace(/\/+$/, '')}/demo/v1/runs/${job.id}/progress`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-demo-secret': job.secret }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`progress: HTTP ${res.status}`);
  };
}

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  for (const record of event.Records) {
    let job: DemoJob;
    try {
      job = JSON.parse(record.body) as DemoJob;
    } catch {
      console.warn('demo: unreadable message', record.messageId);
      continue;
    }
    await runDemo(job, httpReporter(process.env.DEMO_API_URL ?? '', job));
  }
  return { batchItemFailures: [] };
}
