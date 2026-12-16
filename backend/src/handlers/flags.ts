import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { editorAttributes, editorGet, editorSave, publicFlags } from '../lib/flags';
import { handleError, header, HttpError, json, jsonBody } from '../lib/http';

/**
 * Feature flag endpoints for the browser SDK (lib/flags.ts).
 *
 *   GET  /flags/config?k=wk_…        the project's active flags and experiments, and the visitor's country (CloudFront
 *                                    adds it); cached for a minute per write key, Origin and country
 *   GET  /editor/flag?t=…            the visual editor (wgo-editor.js): the flag its token is for
 *   POST /editor/flag?t=…            saves the editor's changes {variants: [{key, changes}], pages?}
 *   POST /editor/attributes?t=…      attribute names the editor saw on the site {names}
 *
 * The SDK posts text/plain, so browsers send it without a CORS preflight. The editor's token is short-lived and
 * signed (lib/flags.ts editorToken): it is the authentication.
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  try {
    const method = event.requestContext.http.method;
    const q = event.queryStringParameters ?? {};
    const noStore = { 'cache-control': 'no-store' };
    if (event.rawPath === '/flags/config' && method === 'GET') {
      return json(200, await publicFlags(q.k, header(event, 'cloudfront-viewer-country')), { 'cache-control': 'public, max-age=60' });
    }
    if (event.rawPath === '/editor/flag' && method === 'GET') return json(200, await editorGet(q.t), noStore);
    if (event.rawPath === '/editor/flag' && method === 'POST') return json(200, await editorSave(q.t, jsonBody(event)), noStore);
    if (event.rawPath === '/editor/attributes' && method === 'POST') return json(200, await editorAttributes(q.t, jsonBody(event)), noStore);
    throw new HttpError(404, 'Not found');
  } catch (err) {
    return handleError(err);
  }
}
