import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { importRecords, parseImportBody, parseKeyFields } from '../lib/datasets';
import { handleError, header, HttpError, json, rawBody } from '../lib/http';
import { projectIdForImportKey } from '../lib/projects';

/**
 * Records from other systems (a CRM, an ERP, a script), authenticated by the project's import key instead of Cognito
 * (see the Datasets page). The key can only add and delete records: never read anything.
 *
 *   POST /import/v1/{dataset}[?key=id]   x-wgo-import-key: ik_… (or Authorization: Bearer ik_…, or ?token=ik_…)
 *     body: a record, a list of records, NDJSON, or {"records": [...], "delete": [...]}  -> 200 ImportResult
 *
 * A dataset that doesn't exist yet is created by its first request. See contract.ts (datasets).
 */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

function importKey(event: APIGatewayProxyEventV2): string | undefined {
  const auth = header(event, 'authorization');
  const bearer = auth && /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
  return header(event, 'x-wgo-import-key') || bearer || event.queryStringParameters?.token;
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const noStore = { 'cache-control': 'no-store' };
  try {
    const m = /^\/import\/v1\/([^/]+)\/?$/.exec(event.rawPath);
    if (!m) throw new HttpError(404, 'Not found: send records to /import/v1/{dataset}');
    if (event.requestContext.http.method !== 'POST') throw new HttpError(405, 'Method not allowed: POST records');
    const pid = await projectIdForImportKey(importKey(event));
    if (!pid) throw new HttpError(401, 'Missing or unknown import key (send header x-wgo-import-key)');
    const body = rawBody(event);
    if (body.length > MAX_BODY_BYTES) throw new HttpError(413, 'The body is over 5 MB: send the records in smaller requests');
    const parsed = parseImportBody(body.toString('utf8'), header(event, 'content-type'));
    const result = await importRecords(pid, { name: decodeURIComponent(m[1]) }, parsed, 'import key', {
      create: true, key: parseKeyFields(event.queryStringParameters?.key),
    });
    return json(200, result, noStore);
  } catch (err) {
    const res = handleError(err);
    return typeof res === 'object' ? { ...res, headers: { ...res.headers, ...noStore } } : res;
  }
}
