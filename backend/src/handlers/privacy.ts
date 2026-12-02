import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { createErasure, getErasure } from '../lib/erasures';
import { handleError, header, HttpError, json, jsonBody } from '../lib/http';
import { projectIdForServerKey } from '../lib/projects';

/**
 * The privacy API for a project's own backend, authenticated by the project's server key (Settings → Personal data)
 * instead of Cognito. The key is a secret: never ship it in client code.
 *
 *   POST /privacy/erasures       x-wgo-server-key: sk_…   {"userId": "…", "mode": "delete" | "deidentify"}
 *     -> 202 ErasureRequest   (or {"anonId": "…"} for a visitor who never identified)
 *   GET  /privacy/erasures/{id}  x-wgo-server-key: sk_…
 *     -> ErasureRequest        (status pending | done | failed)
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  try {
    const m = /^\/privacy\/erasures(?:\/([^/]+))?\/?$/.exec(event.rawPath);
    if (!m) throw new HttpError(404, 'Not found');
    const method = event.requestContext.http.method;
    const pid = await projectIdForServerKey(header(event, 'x-wgo-server-key'));
    if (!pid) throw new HttpError(401, 'Missing or unknown server key (send header x-wgo-server-key)');
    const noStore = { 'cache-control': 'no-store' };
    if (!m[1] && method === 'POST') return json(202, await createErasure(pid, jsonBody(event), 'server key'), noStore);
    if (m[1] && method === 'GET') return json(200, await getErasure(pid, m[1]), noStore);
    throw new HttpError(405, 'Method not allowed');
  } catch (err) {
    return handleError(err);
  }
}
