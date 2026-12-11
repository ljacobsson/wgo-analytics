import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import type { SQSClient } from '@aws-sdk/client-sqs';
import { processAutofill } from '../lib/aiSearch/autofill';
import { processExecution, RetryLater } from '../lib/aiSearch/execute';

/**
 * AiSearchQueue's consumer: one execution per message ({projectId, executionId}), asked by lib/aiSearch/execute.ts, or
 * one Setup fill ({kind: 'autofill', projectId, autofillId}, lib/aiSearch/autofill.ts, not retried). A
 * provider that's busy or down returns the message to the queue after its retry-after or a backoff; anything else
 * that throws is redelivered after the queue's visibility timeout, and after 3 receives the message goes to the
 * dead-letter queue (the sweep then fails the execution). Errors are logged without keys (they're redacted).
 */

let sqs: SQSClient | null = null;

async function delay(receiptHandle: string, ms: number): Promise<void> {
  const url = process.env.AI_SEARCH_QUEUE_URL;
  if (!url) return;
  const { SQSClient, ChangeMessageVisibilityCommand } = await import('@aws-sdk/client-sqs');
  sqs ??= new SQSClient({});
  await sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: url, ReceiptHandle: receiptHandle, VisibilityTimeout: Math.min(Math.ceil(ms / 1000), 43_200) }));
}

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const failures: SQSBatchResponse['batchItemFailures'] = [];
  for (const r of event.Records) {
    let msg: { kind?: unknown; projectId?: unknown; executionId?: unknown; autofillId?: unknown };
    try {
      msg = JSON.parse(r.body);
    } catch {
      console.warn(JSON.stringify({ msg: 'dropping ai search message', reason: 'not JSON', messageId: r.messageId }));
      continue;
    }
    if (msg.kind === 'autofill' && typeof msg.projectId === 'string' && typeof msg.autofillId === 'string') {
      try {
        const status = await processAutofill(msg.projectId, msg.autofillId);
        if (status) console.log(JSON.stringify({ msg: 'ai search autofill', project: msg.projectId, autofill: msg.autofillId, status }));
      } catch (err) {
        console.error(JSON.stringify({ msg: 'ai search autofill failed', project: msg.projectId, autofill: msg.autofillId, error: String((err as Error)?.message ?? err) }));
      }
      continue;
    }
    if (typeof msg.projectId !== 'string' || typeof msg.executionId !== 'string') {
      console.warn(JSON.stringify({ msg: 'dropping ai search message', reason: 'no execution', messageId: r.messageId }));
      continue;
    }
    try {
      const status = await processExecution(msg.projectId, msg.executionId);
      if (status) console.log(JSON.stringify({ msg: 'ai search question', project: msg.projectId, execution: msg.executionId, status }));
    } catch (err) {
      failures.push({ itemIdentifier: r.messageId });
      if (err instanceof RetryLater) {
        console.log(JSON.stringify({ msg: 'ai search question retried later', project: msg.projectId, execution: msg.executionId, inMs: err.delayMs, reason: err.message }));
        await delay(r.receiptHandle, err.delayMs).catch((e) => console.warn(JSON.stringify({ msg: 'delaying the message failed', error: String(e) })));
      } else {
        console.error(JSON.stringify({ msg: 'ai search question failed', project: msg.projectId, execution: msg.executionId, error: String((err as Error)?.message ?? err) }));
      }
    }
  }
  return { batchItemFailures: failures };
}
