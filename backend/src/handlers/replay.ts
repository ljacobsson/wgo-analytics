import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { handleError, HttpError, json, jsonBody } from '../lib/http';
import { publicConfig, startRecording } from '../lib/recordings';
import { fetchFont } from '../lib/replayFonts';

/**
 * Session recording endpoints for the browser SDK, authenticated by the project's write key (public, like
 * /ingest). See lib/recordings.ts.
 *
 *   GET  /replay/config?k=wk_…      what to record; cached for a minute (browser and CloudFront)
 *   POST /replay/start  {k, s, a, r}  a recording slot for session `s`: {"ok": true|false}
 *   GET  /replay/font?u=…          a recorded site's web font, with CORS, for the player (lib/replayFonts.ts)
 *
 * The SDK posts text/plain, so browsers send it without a CORS preflight.
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  try {
    const method = event.requestContext.http.method;
    if (event.rawPath === '/replay/config' && method === 'GET') {
      return json(200, await publicConfig(event.queryStringParameters?.k), { 'cache-control': 'public, max-age=60' });
    }
    if (event.rawPath === '/replay/start' && method === 'POST') {
      return json(200, await startRecording(jsonBody(event)), { 'cache-control': 'no-store' });
    }
    if (event.rawPath === '/replay/font' && method === 'GET') {
      const f = await fetchFont(event.queryStringParameters?.u);
      return {
        statusCode: 200, isBase64Encoded: true, body: f.bytes.toString('base64'),
        headers: { 'content-type': f.type, 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=86400, immutable', 'x-content-type-options': 'nosniff' },
      };
    }
    throw new HttpError(404, 'Not found');
  } catch (err) {
    // a failed font is cached briefly too: a page asks for it again on every snapshot
    if (event.rawPath === '/replay/font') {
      const r = handleError(err) as Exclude<APIGatewayProxyResultV2, string>;
      return { ...r, headers: { ...r.headers, 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' } };
    }
    return handleError(err);
  }
}
