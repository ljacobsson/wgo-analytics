import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { publicReportResponse, publishReport, unpublishReport } from '../lib/demo/publish';
import { publicShareResponse, shareDemo, unshareDemo } from '../lib/demo/share';
import { demoConfig, recordProgress, startDemo, type ProgressBody } from '../lib/demos';
import { handleError, header, HttpError, json, jsonBody } from '../lib/http';
import { authenticateKiosk } from '../lib/kiosks';

/**
 * Instant Demo API (lib/demos.ts), public: only deployed on stacks with InstantDemo=true.
 *
 *   POST /demo/v1/runs                   {url}  -> 202 DemoStarted     anyone, within the rate limits
 *   POST /demo/v1/runs/{id}/progress     ProgressBody -> {ok: true}    the simulator, with the run's secret (x-demo-secret)
 *   POST /demo/v1/report                 -> DemoPublished              the demo's token holder (Authorization: Bearer)
 *   DELETE /demo/v1/report               -> {ok: true}                 same
 *   POST /demo/v1/share                  -> DemoShared                 same: a link that replays the run (lib/demo/share.ts)
 *   DELETE /demo/v1/share                -> {ok: true}                 same
 *   GET /r/{id}, GET /r/{id}/card.png    a published report's page and share card (public, cached by CloudFront)
 *   GET /s/{id}, GET /s/{id}/card.png    a shared replay's link preview, which forwards to the replay, and its card (same)
 *
 * The demo itself is then read through the kiosk API with the token DemoStarted returns (handlers/kiosk.ts).
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  try {
    const method = event.requestContext.http.method;
    const parts = event.rawPath.split('/').filter(Boolean);

    if (parts[0] === 'r' || parts[0] === 's') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      const [, id, file, ...more] = parts;
      if (!id || more.length || (file !== undefined && file !== 'card.png')) return page({ status: 404, type: 'text/plain', body: 'Not found' });
      const what = file ? 'card' : 'page';
      return page(parts[0] === 'r' ? await publicReportResponse(id, what) : await publicShareResponse(id, what));
    }

    const [d, v, resource, id, progress, ...rest] = parts;
    if (d !== 'demo' || v !== 'v1') throw new HttpError(404, 'Not found');

    if ((resource === 'report' || resource === 'share') && !id) {
      if (method !== 'POST' && method !== 'DELETE') throw new HttpError(405, 'Method not allowed');
      const token = header(event, 'authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
      if (!token) throw new HttpError(401, 'Missing token');
      const auth = await authenticateKiosk(token);
      if (!auth.demo) throw new HttpError(404, 'Not found');
      // a replay link is for watching: only the demo's own token publishes or shares
      if (auth.replay) throw new HttpError(403, 'Only the person who ran this demo can change it.');
      const result = resource === 'report'
        ? method === 'POST' ? await publishReport(auth.projectId) : await unpublishReport(auth.projectId)
        : method === 'POST' ? await shareDemo(auth.projectId) : await unshareDemo(auth.projectId, demoConfig().retentionHours);
      return json(200, result, { 'cache-control': 'no-store' });
    }

    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    if (resource !== 'runs' || rest.length) throw new HttpError(404, 'Not found');
    if (!id) {
      const body = jsonBody<{ url?: unknown }>(event);
      // the HTTP API's own view of the caller (requests come straight to it, not through CloudFront)
      const started = await startDemo(body?.url, event.requestContext.http.sourceIp);
      return json(202, started, { 'cache-control': 'no-store' });
    }
    if (progress !== 'progress') throw new HttpError(404, 'Not found');
    return json(200, await recordProgress(id, header(event, 'x-demo-secret'), jsonBody<ProgressBody>(event)));
  } catch (err) {
    const retryAfter = (err as { retryAfter?: number })?.retryAfter;
    if (err instanceof HttpError && retryAfter) return json(err.status, { error: err.message, retryAfter }, { 'retry-after': String(retryAfter) });
    return handleError(err);
  }
}

/** A public report response: no scripts, nothing loaded from elsewhere, not indexed, cached for a few minutes. */
function page(r: { status: number; type: string; body: string; base64?: boolean }): APIGatewayProxyResultV2 {
  return {
    statusCode: r.status,
    isBase64Encoded: !!r.base64,
    body: r.body,
    headers: {
      'content-type': r.type,
      'cache-control': r.status === 200 ? 'public, max-age=300' : 'public, max-age=60',
      'x-robots-tag': 'noindex',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'referrer-policy': 'strict-origin-when-cross-origin',
    },
  };
}
