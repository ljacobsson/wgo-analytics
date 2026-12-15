import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { getDashboard, tileData } from '../lib/dashboards';
import { demoState } from '../lib/demos';
import { buildReport } from '../lib/demo/report';
import { publishedFor } from '../lib/demo/publish';
import { authenticateKiosk, kioskState } from '../lib/kiosks';
import { getRecording, listRecordings } from '../lib/recordings';
import { goalFunnel } from '../lib/funnel';
import { listGoals } from '../lib/goals';
import { handleError, header, HttpError, json } from '../lib/http';
import { READ_ROUTES } from '../lib/readRoutes';

/**
 * API for kiosk screens, authenticated with the kiosk token from the kiosk URL instead of Cognito
 * (a wall display has nobody to sign in). The token pins the project; only read-only analytics are served.
 *
 *   GET /kiosk/v1/state?w=1920&h=1080
 *   GET /kiosk/v1/{stats|clicks|pages|…}[/…]     same as /api/projects/{pid}/… for the kiosk's project
 *   GET /kiosk/v1/dashboards/{id}                a custom dashboard of the kiosk's project
 *   GET /kiosk/v1/dashboards/{id}/tiles/{tileId}/data   the result of one of its SQL tiles
 *
 * An Instant Demo's token (lib/demos.ts) also reads GET /kiosk/v1/demo, the recordings, its goals and their funnels,
 * and synthetic traffic.
 */
export function kioskToken(event: APIGatewayProxyEventV2): string | undefined {
  return header(event, 'authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  try {
    if (event.requestContext.http.method !== 'GET') throw new HttpError(405, 'Method not allowed');
    const auth = await authenticateKiosk(kioskToken(event));
    const [k, v, resource, ...rest] = event.rawPath.split('/').filter(Boolean);
    if (k !== 'kiosk' || v !== 'v1' || !resource) throw new HttpError(404, 'Not found');
    // an Instant Demo holds only synthetic traffic, which analytics leave out unless asked: always ask
    const q = auth.demo ? { ...event.queryStringParameters, bots: '1' } : event.queryStringParameters ?? {};

    let result: unknown;
    if (auth.demo && resource === 'demo' && !rest.length) result = await demoState(auth.projectId, new Date(), process.env, auth.replay ? 'replay' : 'owner');
    else if (auth.demo && resource === 'demo' && rest.length === 1 && rest[0] === 'report') {
      const [report, published] = await Promise.all([buildReport(auth.projectId), publishedFor(auth.projectId)]);
      result = { ...report, published };
    }
    // recordings are never on kiosks (a wall display of real visitors' sessions), but a demo's are its point
    else if (auth.demo && resource === 'recordings' && !rest.length) result = await listRecordings(auth.projectId, q);
    else if (auth.demo && resource === 'recordings' && rest.length === 1) result = await getRecording(auth.projectId, rest[0], q);
    // a demo's funnel (the goal its run got, lib/demos.ts demoGoal)
    else if (auth.demo && resource === 'goals' && !rest.length) result = await listGoals(auth.projectId);
    else if (auth.demo && resource === 'goals' && rest.length === 2 && rest[1] === 'funnel') result = await goalFunnel(auth.projectId, rest[0], q);
    else if (resource === 'state' && !rest.length) result = await kioskState(auth, q);
    else if (resource === 'dashboards' && rest.length === 1) result = await getDashboard(auth.projectId, rest[0]);
    else if (resource === 'dashboards' && rest.length === 4 && rest[1] === 'tiles' && rest[3] === 'data') result = await tileData(auth.projectId, rest[0], rest[2], q);
    else if (Object.hasOwn(READ_ROUTES, resource)) result = await READ_ROUTES[resource](auth.projectId, q, rest);
    else throw new HttpError(404, 'Not found');
    return json(200, result, { 'cache-control': 'private, no-store' });
  } catch (err) {
    return handleError(err);
  }
}
