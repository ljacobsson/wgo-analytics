import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { GoogleScopeError } from '../lib/google';
import * as ADS from '../lib/googleAds/connection';
import * as GSC from '../lib/searchConsole';

/**
 * GET /google/callback: Google redirects here after "Sign in with Google", for Search Console (back to the Search
 * page, which then asks for the property) or for Google Ads (its state starts with "ads."; back to the Google Ads
 * page's Setup tab, which then asks for the Ads account). One callback, as the OAuth client has one redirect URL.
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const q = event.queryStringParameters ?? {};
  const state = q.state ?? '';
  const ads = ADS.isAdsState(state);
  let pid: string, dashboard: string;
  try {
    const st = ads ? await ADS.callbackState(state) : await GSC.callbackState(state);
    pid = st.pid;
    dashboard = st.returnTo ?? '';
  } catch {
    return { statusCode: 400, headers: { 'content-type': 'text/plain' }, body: 'This Google link is invalid or expired. Start again from WGO.' };
  }
  const page = ads ? 'google-ads?tab=setup&googleads=' : 'search?google=';
  const back = (result: string) => ({ statusCode: 302, headers: { location: `${dashboard}/#/p/${pid}/${page}${encodeURIComponent(result)}` }, body: '' });
  if (q.error || !q.code) return back(q.error === 'access_denied' ? 'cancelled' : 'error');
  try {
    await (ads ? ADS.completeOAuth : GSC.completeOAuth)(q.code, state, event.requestContext.domainName);
    return back('connected');
  } catch (err) {
    console.error(`google sign-in for ${ads ? 'Google Ads' : 'Search Console'} failed`, err);
    return back(err instanceof GoogleScopeError ? 'scopes' : 'error');
  }
}
