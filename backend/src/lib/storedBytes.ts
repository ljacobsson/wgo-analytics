/** The events writer's metrics (namespace and names): what lib/costSplit.ts browserShares reads. */
export const BYTES_NAMESPACE = 'WGO';
export const BYTES_METRICS = { events: 'EventBytes', recordings: 'RecordingBytes' } as const;

/**
 * The bytes of events and of recording chunks just stored, as CloudWatch metrics in Embedded Metric Format (a log
 * line; no API call). The Costs page divides what taking in browser data costs between the two by them
 * (lib/costSplit.ts browserShares). Only deployed: locally there is no function name.
 */
export function logStoredBytes(bodies: string[], fn = process.env.AWS_LAMBDA_FUNCTION_NAME): void {
  if (!fn || !bodies.length) return;
  let events = 0, recordings = 0;
  for (const b of bodies) {
    if (b.startsWith('{"replays"')) recordings += b.length;
    else events += b.length;
  }
  // straight to stdout: console.log would prefix the line, and CloudWatch reads EMF only from bare JSON
  process.stdout.write(JSON.stringify({
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{
        Namespace: BYTES_NAMESPACE,
        Dimensions: [['FunctionName']],
        Metrics: [{ Name: BYTES_METRICS.events, Unit: 'Bytes' }, { Name: BYTES_METRICS.recordings, Unit: 'Bytes' }],
      }],
    },
    FunctionName: fn,
    [BYTES_METRICS.events]: events,
    [BYTES_METRICS.recordings]: recordings,
  }) + '\n');
}
