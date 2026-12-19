import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { authenticateShare, sharedDashboard, sharedTileData } from '../lib/dashboardShares';
import { handleError, header, HttpError, json } from '../lib/http';

/**
 * Public dashboard links (lib/dashboardShares.ts), authenticated with the token from the link instead of Cognito.
 * The token opens one dashboard; these two routes are all it reaches:
 *
 *   GET /share/v1/dashboard        the dashboard's name, saved range and filters, and tiles
 *   GET /share/v1/tiles/{tileId}   one tile's data, from its saved query
 *
 * Query strings are ignored: the range and filters are the dashboard's own.
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  try {
    if (event.requestContext.http.method !== 'GET') throw new HttpError(405, 'Method not allowed');
    const [s, v, resource, id, ...extra] = event.rawPath.split('/').filter(Boolean);
    if (s !== 'share' || v !== 'v1') throw new HttpError(404, 'Not found');
    const auth = await authenticateShare(header(event, 'authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1]);
    let result: unknown;
    if (resource === 'dashboard' && !id) result = await sharedDashboard(auth);
    else if (resource === 'tiles' && id && !extra.length) result = await sharedTileData(auth, decodeURIComponent(id));
    else throw new HttpError(404, 'Not found');
    return json(200, result, { 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex' });
  } catch (err) {
    return handleError(err);
  }
}
