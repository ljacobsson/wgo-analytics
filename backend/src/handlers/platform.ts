import type { APIGatewayProxyEventV2WithIAMAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { handleError, HttpError, json, jsonBody } from '../lib/http';
import * as PL from '../lib/platform';

/**
 * The platform API (Workspaces mode, lib/platform.ts): /platform/... with API Gateway's IAM authorizer, so only
 * principals of this AWS account with execute-api:Invoke on it can call it (SigV4-signed requests). Every call is
 * logged with its caller.
 */
export async function handler(event: APIGatewayProxyEventV2WithIAMAuthorizer): Promise<APIGatewayProxyResultV2> {
  const caller = event.requestContext.authorizer?.iam?.userArn ?? 'unknown';
  try {
    const method = event.requestContext.http.method;
    const [, , resource, id, ...rest] = event.rawPath.split('/'); // ['', 'platform', resource, id]
    console.log(JSON.stringify({ msg: 'platform call', caller, method, path: event.rawPath }));
    if (rest.length) throw new HttpError(404, 'Not found');
    let body: unknown;
    if (resource === 'workspaces' && !id && method === 'GET') body = await PL.listPlatformWorkspaces();
    else if (resource === 'workspaces' && id && method === 'GET') body = await PL.getPlatformWorkspace(id);
    else if (resource === 'workspaces' && id && method === 'PATCH') body = await PL.patchPlatformWorkspace(id, jsonBody(event), caller);
    else if (resource === 'defaults' && !id && method === 'GET') body = await PL.getDefaults();
    else if (resource === 'defaults' && !id && method === 'PUT') body = await PL.putDefaults(jsonBody(event), caller);
    else if (resource === 'handoff' && id && method === 'GET') body = await PL.resolveHandoff(decodeURIComponent(id));
    else throw new HttpError(404, 'Not found');
    return json(200, body);
  } catch (err) {
    return handleError(err);
  }
}
