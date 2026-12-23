import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { allowlistMessage, emailAllowed } from '../lib/allowlist';
import { handleError, HttpError, json, jsonBody } from '../lib/http';
import * as CA from '../lib/clickAliases';
import * as TOPO from '../lib/topology';
import { isAdmin, requireAdmin } from '../lib/admins';
import * as DST from '../lib/destinations';
import * as ER from '../lib/erasures';
import * as B from '../lib/budgets';
import { navBadges } from '../lib/navBadges';
import * as C from '../lib/costs';
import * as U from '../lib/uptime';
import * as LH from '../lib/lighthouse';
import * as D from '../lib/devices';
import * as FX from '../lib/fixes';
import * as FXC from '../lib/fixConfig';
import * as INS from '../lib/install';
import * as AIS from '../lib/aiSearch/install';
import * as AISS from '../lib/aiSearch/settings';
import * as AIP from '../lib/aiSearch/prompts';
import * as AIR from '../lib/aiSearch/runs';
import * as AIM from '../lib/aiSearch/metrics';
import * as AISG from '../lib/aiSearch/suggest';
import * as AIA from '../lib/aiSearch/analysis';
import * as AIO from '../lib/aiSearch/opportunities';
import * as AICS from '../lib/aiSearch/competitorScan';
import * as AIAF from '../lib/aiSearch/autofill';
import * as AICC from '../lib/aiSearch/competitorCrawl';
import * as GH from '../lib/github';
import * as CTX from '../lib/companyContext';
import { SCRATCHPAD } from '../contract';
import * as DEV from '../lib/devSessions';
import { dispatchSession } from '../lib/devSessions/runs';
import * as DB from '../lib/dashboards';
import * as SH from '../lib/dashboardShares';
import * as SUM from '../lib/summaries';
import { summaryDeck, summaryPdf } from '../lib/summaries/deck';
import * as G from '../lib/goals';
import * as GF from '../lib/funnel';
import * as K from '../lib/kiosks';
import * as P from '../lib/projects';
import * as R from '../lib/recordings';
import { READ_ROUTES } from '../lib/readRoutes';
import * as S from '../lib/slack';
import * as SITE from '../lib/sites';
import * as SR from '../lib/siteReviews';
import * as T from '../lib/triggers';
import * as SUP from '../lib/suppressions';
import * as M from '../lib/monitor';
import * as V from '../lib/views';
import * as SQL from '../lib/sql';
import * as DS from '../lib/datasets';
import * as SV from '../lib/surveys';
import * as FF from '../lib/flags';
import * as FS from '../lib/flagStats';
import * as GG from '../lib/google';
import * as GSC from '../lib/searchConsole';
import { referrers as searchReferrers } from '../lib/referringSites';
import * as ADS from '../lib/googleAds/connection';
import * as OUT from '../lib/outreach';
import * as OUTB from '../lib/outreachBuilder';
import * as OUTI from '../lib/outreachImages';
import * as OUTP from '../lib/outreachPosts';
import * as OUTS from '../lib/outreachStats';
import * as ADP from '../lib/googleAds/plans';
import * as ADR from '../lib/googleAds/report';
import { workspacesOn } from '../lib/tenancy';
import * as CW from '../lib/competitors';
import * as CWS from '../lib/competitors/suggest';
import * as CWC from '../lib/competitors/compare';
import * as CWSH from '../lib/competitors/shots';
import * as WS from '../lib/workspaces';
import * as MG from '../lib/mcpGrants';
import * as WAI from '../lib/workspaceAi';
import * as PL from '../lib/platform';

type Q = Record<string, string | undefined>;

const projectName = (body: { name?: unknown }) => {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 100) throw new HttpError(400, 'Project name must be 1-100 characters');
  return name;
};

/** GET dev-sessions' query, for one project's sessions and for all of them. */
const devQuery = (q: Q): DEV.ListQuery => ({
  q: q.q, status: q.status, agent: q.agent, mine: q.mine === '1', attention: q.attention === '1', since: q.since, until: q.until, cursor: q.cursor,
  limit: q.limit ? Number(q.limit) : undefined,
});

async function route(method: string, parts: string[], q: Q, email: string, event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<unknown> {
  // parts: ['api', ...]; for /api/devices/{id}, `pid` holds the device id
  const [, resource, pid, sub, ...rest] = parts;

  if (resource === 'me' && method === 'GET') {
    const [projects, admin, features] = await Promise.all([P.listProjects(email), isAdmin(email), INS.features()]);
    if (!workspacesOn()) return { email, projects, admin, features };
    const [workspaces, invites] = await Promise.all([WS.listWorkspaces(email), WS.pendingInvites(email)]);
    return { email, projects, admin, features, workspaces, invites };
  }
  // Workspaces mode (lib/workspaces.ts checks it is on): workspaces, their members and invites (`pid` is the workspace id)
  if (resource === 'workspaces') {
    const wid = pid, [target] = rest;
    if (!wid && method === 'GET') return WS.listWorkspaces(email);
    if (!wid && method === 'POST') {
      const body = jsonBody<{ name?: unknown; acceptTerms?: unknown }>(event);
      return WS.createWorkspace(email, WS.workspaceName(body.name), body.acceptTerms === true);
    }
    if (wid && !sub && method === 'GET') return WS.getWorkspace(email, wid);
    if (wid && !sub && method === 'PATCH') return WS.renameWorkspace(email, wid, WS.workspaceName(jsonBody<{ name?: unknown }>(event).name));
    if (wid && !sub && method === 'DELETE') { await WS.deleteWorkspace(email, wid); return { ok: true }; }
    if (wid && sub === 'members' && !target && method === 'GET') return WS.listMembers(email, wid);
    if (wid && sub === 'members' && target && method === 'PATCH') return WS.setMemberRole(email, wid, decodeURIComponent(target), jsonBody<{ role?: unknown }>(event).role);
    if (wid && sub === 'members' && target && method === 'DELETE') { await WS.removeMember(email, wid, decodeURIComponent(target)); return { ok: true }; }
    if (wid && sub === 'invites' && !target && method === 'POST') return WS.invite(email, wid, jsonBody(event), T.dashboardOrigin(event.headers?.origin));
    if (wid && sub === 'invites' && target && method === 'DELETE') { await WS.revokeInvite(email, wid, target); return { ok: true }; }
    if (wid && sub === 'billing-link' && method === 'POST') return PL.billingLink(email, wid);
    if (wid && sub === 'mcp' && !target && method === 'PATCH') return WS.setWorkspaceMcp(email, wid, jsonBody<{ enabled?: unknown }>(event).enabled);
    // the workspace's own AI: keys and model (lib/workspaceAi.ts), and its AI search providers (lib/aiSearch/install.ts)
    if (wid && sub === 'ai') {
      const [what, provider] = rest;
      if (!what && method === 'GET') return WAI.getWorkspaceAi(email, wid);
      if (what === 'keys' && provider && method === 'PUT') return WAI.saveWorkspaceKey(email, wid, provider, jsonBody(event));
      if (what === 'keys' && provider && method === 'DELETE') return WAI.deleteWorkspaceKey(email, wid, provider);
      if (what === 'model' && !provider && method === 'PATCH') return WAI.saveModel(email, wid, jsonBody(event));
      throw new HttpError(405, 'Method not allowed');
    }
    if (wid && sub === 'ai-search') {
      if (!workspacesOn()) throw new HttpError(404, 'Not found');
      const [what, provider, action] = rest;
      if (!what && method === 'GET') return AIS.getInstall(email, Date.now(), wid);
      if (what === 'providers' && provider && !action && method === 'PUT') return AIS.saveProvider(email, provider, jsonBody(event), Date.now(), wid);
      if (what === 'providers' && provider && !action && method === 'DELETE') return AIS.deleteProvider(email, provider, wid);
      if (what === 'providers' && provider && action === 'test' && method === 'POST') return AIS.testProvider(email, provider, jsonBody(event), wid);
      throw new HttpError(405, 'Method not allowed');
    }
    throw new HttpError(405, 'Method not allowed');
  }
  // AI assistants (lib/mcpGrants.ts): the consent page, and approvals (`pid`: authorize, consent or grants; `sub`: a client id)
  if (resource === 'mcp') {
    if (pid === 'authorize' && method === 'GET') return MG.authorizeInfo(email, event.rawQueryString ?? '');
    if (pid === 'consent' && method === 'POST') {
      const username = event.requestContext.authorizer?.jwt?.claims?.['cognito:username'];
      return MG.consent(email, typeof username === 'string' ? username : email, jsonBody(event));
    }
    if (pid === 'grants' && !sub && method === 'GET') return MG.listGrants(email, q.workspace || undefined);
    if (pid === 'grants' && sub && method === 'DELETE') {
      await MG.revokeGrant(email, decodeURIComponent(sub), { workspace: q.workspace || undefined, who: q.email || undefined });
      return { ok: true };
    }
    throw new HttpError(405, 'Method not allowed');
  }
  // the caller's own invites (`pid` is the invite id)
  if (resource === 'invites' && pid) {
    if (sub === 'accept' && method === 'POST') return WS.acceptInvite(email, pid);
    if (!sub && method === 'DELETE') { await WS.declineInvite(email, pid); return { ok: true }; }
    throw new HttpError(405, 'Method not allowed');
  }
  // your own trigger destinations (`pid` holds the destination id)
  if (resource === 'destinations') {
    const [id, action] = [pid, sub];
    const me = { level: 'account', email } as const;
    if (!id && method === 'GET') return DST.listAccountDestinations(email);
    if (!id && method === 'POST') return DST.createDestination(me, email, jsonBody(event));
    if (id && action === 'test' && method === 'POST') return DST.testDestination(me, id, null);
    if (id && !action && method === 'PATCH') return DST.updateDestination(me, email, id, jsonBody(event));
    if (id && !action && method === 'DELETE') { await DST.deleteDestination(me, id); return { ok: true }; }
    throw new HttpError(405, 'Method not allowed');
  }
  // the GitHub Agent's GitHub App (created once by an admin; `pid` is only where the callback returns to)
  if (resource === 'github' && method === 'GET') {
    if (!pid) return GH.appStatus(email);
    if (pid === 'manifest') {
      if (!q.pid) throw new HttpError(400, 'pid is required');
      await P.getProject(email, q.pid);
      return GH.manifestForm(email, q.pid, event.requestContext.domainName, T.dashboardOrigin(event.headers?.origin), q.org || undefined);
    }
    throw new HttpError(404, 'Not found');
  }
  // install-wide switches for admins (lib/install.ts): MCP and the install's Slack app
  if (resource === 'install') {
    const domain = event.requestContext.domainName, dashboard = T.dashboardOrigin(event.headers?.origin);
    if (!pid && method === 'GET') return INS.getInstall(email, domain, dashboard);
    if (pid === 'mcp' && method === 'PATCH') return INS.setMcp(email, jsonBody<{ enabled?: unknown }>(event).enabled, domain, dashboard);
    if (pid === 'slack' && method === 'PUT') return INS.setSlackApp(email, jsonBody(event), domain, dashboard);
    if (pid === 'slack' && method === 'DELETE') return INS.deleteSlackApp(email, domain, dashboard);
    // the install's Google OAuth client, for "Sign in with Google" on the Search page
    // the install's Google Ads developer token (lib/googleAds/connection.ts checks that the caller is an admin)
    if (pid === 'google-ads') {
      if (method === 'GET') return ADS.appSettings(email);
      if (method === 'PUT') return ADS.saveDeveloperToken(email, jsonBody(event));
      if (method === 'DELETE') return ADS.deleteDeveloperToken(email);
      throw new HttpError(405, 'Method not allowed');
    }
    // AI search (lib/aiSearch/install.ts checks that the caller is an admin): the switch, provider keys and budgets
    if (pid === 'ai-search') {
      const [provider, action] = rest;
      if (!sub && method === 'GET') return AIS.getInstall(email);
      if (!sub && method === 'PATCH') return AIS.setEnabled(email, jsonBody<{ enabled?: unknown }>(event).enabled);
      if (sub === 'providers' && provider && !action && method === 'PUT') return AIS.saveProvider(email, provider, jsonBody(event));
      if (sub === 'providers' && provider && !action && method === 'DELETE') return AIS.deleteProvider(email, provider);
      if (sub === 'providers' && provider && action === 'test' && method === 'POST') return AIS.testProvider(email, provider, jsonBody(event));
      throw new HttpError(405, 'Method not allowed');
    }
    // Workspaces mode: the platform's admins (ADMIN_EMAILS) see every workspace and set limits, like the platform API
    if (pid === 'workspaces') {
      await requireAdmin(email);
      const [wid] = [sub];
      if (!wid && method === 'GET') return PL.listPlatformWorkspaces();
      if (wid && method === 'GET') return PL.getPlatformWorkspace(wid);
      if (wid && method === 'PATCH') return PL.patchPlatformWorkspace(wid, jsonBody(event), email);
      throw new HttpError(405, 'Method not allowed');
    }
    if (pid === 'workspace-defaults') {
      await requireAdmin(email);
      if (method === 'GET') return PL.getDefaults();
      if (method === 'PUT') return PL.putDefaults(jsonBody(event), email);
      throw new HttpError(405, 'Method not allowed');
    }
    if (pid === 'google') {
      await requireAdmin(email);
      if (method === 'PATCH') await GG.saveGoogleApp(jsonBody(event), email);
      else if (method === 'DELETE') await GG.deleteGoogleApp(email);
      else if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      return { ...(await GG.googleAppSettings()), redirectUrl: GG.redirectUrl(domain) };
    }
    throw new HttpError(405, 'Method not allowed');
  }
  // the GitHub Agent's model for every project (admins only, checked in lib/fixConfig.ts)
  if (resource === 'fix-agent' && !pid) {
    if (method === 'GET') return FXC.getAdmin(email);
    if (method === 'PATCH') return FXC.saveAdmin(email, jsonBody(event));
    throw new HttpError(405, 'Method not allowed');
  }
  if (resource === 'devices') {
    if (!pid && method === 'GET') return D.listDevices(email);
    if (!pid && method === 'POST') return D.createDevice(email, jsonBody<{ name?: unknown }>(event).name);
    if (pid && method === 'DELETE') {
      await D.revokeDevice(email, pid);
      return { ok: true };
    }
    throw new HttpError(405, 'Method not allowed');
  }
  if (resource === 'costs' && pid === 'budgets') { // admins only, checked in lib/budgets.ts
    const [id, action] = [sub, rest[0]];
    if (!id && method === 'GET') return B.listBudgets(email);
    if (!id && method === 'POST') return B.createBudget(email, jsonBody(event));
    if (id && action === 'resume' && method === 'POST') return B.resumeBudget(email, id);
    if (id && !action && method === 'PATCH') return B.updateBudget(email, id, jsonBody(event));
    if (id && !action && method === 'DELETE') { await B.deleteBudget(email, id); return { ok: true }; }
    throw new HttpError(405, 'Method not allowed');
  }
  if (resource === 'costs') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    await requireAdmin(email);
    const projects = await P.listProjects(email);
    // `pid` only adds that project's share; it must be one of the caller's own projects
    const own = q.pid;
    if (own && !projects.some((p) => p.id === own)) throw new HttpError(404, 'Project not found');
    return C.getCosts(own);
  }
  // development sessions of every project the caller can open and their Scratchpad (the Agent workspace's "Everything")
  if (resource === 'dev-sessions' && !pid && method === 'GET') {
    const projects = await P.listProjects(email);
    return DEV.listSessions(q.project ? projects.filter((p) => p.id === q.project) : [...projects, DEV.scratchpad(email)], email, devQuery(q));
  }
  if (resource !== 'projects') throw new HttpError(404, 'Not found');

  if (!pid) {
    if (method === 'GET') return P.listProjects(email);
    if (method === 'POST') {
      const body = jsonBody<{ name?: unknown; workspaceId?: unknown }>(event);
      return P.createProject(email, projectName(body), typeof body.workspaceId === 'string' ? body.workspaceId : undefined);
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (!sub) {
    if (method === 'GET') return P.getProject(email, pid);
    if (method === 'PATCH') {
      const body = jsonBody<{ name?: unknown; retentionDays?: unknown; devTraffic?: unknown }>(event);
      if (body.retentionDays !== undefined) await P.setRetention(email, pid, body.retentionDays);
      if (body.devTraffic !== undefined) await P.setDevTraffic(email, pid, body.devTraffic);
      const settingsOnly = body.retentionDays !== undefined || body.devTraffic !== undefined;
      if (body.name !== undefined || !settingsOnly) return P.renameProject(email, pid, projectName(body));
      return P.getProject(email, pid);
    }
    if (method === 'DELETE') {
      await P.deleteProject(email, pid);
      return { ok: true };
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'rotate-key' && method === 'POST') return P.rotateKey(email, pid);
  // source map upload key (CI secret): owners only
  if (sub === 'upload-key' && method === 'GET') return P.getUploadKey(email, pid);
  if (sub === 'rotate-upload-key' && method === 'POST') return P.rotateUploadKey(email, pid);
  // server key for the privacy API, and GDPR requests: owners only
  if (sub === 'server-key' && method === 'GET') return P.getServerKey(email, pid);
  if (sub === 'rotate-server-key' && method === 'POST') return P.rotateServerKey(email, pid);
  if (sub === 'import-key' && method === 'GET') return P.getImportKey(email, pid);
  if (sub === 'rotate-import-key' && method === 'POST') return P.rotateImportKey(email, pid);
  if (sub === 'erasures') {
    await P.requireOwner(email, pid);
    if (!rest[0] && method === 'GET') return ER.listErasures(pid);
    if (!rest[0] && method === 'POST') return ER.createErasure(pid, jsonBody(event), email);
    if (rest[0] && method === 'GET') return ER.getErasure(pid, rest[0]);
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'members') {
    if (method === 'GET') return P.listMembers(email, pid);
    if (method === 'POST') return P.addMember(email, pid, String(jsonBody<{ email?: string }>(event).email ?? ''));
    if (method === 'DELETE' && rest[0]) {
      await P.removeMember(email, pid, decodeURIComponent(rest[0]));
      return { ok: true };
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'kiosks') {
    await P.getProject(email, pid); // authorization: caller must be a member
    const [id, action] = rest;
    if (!id && method === 'GET') return K.listKiosks(pid);
    if (!id && method === 'POST') return K.createKiosk(pid, email, jsonBody(event));
    if (id && action === 'rotate' && method === 'POST') return K.rotateKioskToken(pid, id);
    if (id && !action && method === 'PATCH') return K.updateKiosk(pid, id, jsonBody(event));
    if (id && !action && method === 'DELETE') { await K.deleteKiosk(pid, id); return { ok: true }; }
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'uptime') {
    await P.getProject(email, pid); // authorization: caller must be a member
    const [id, action] = rest;
    if (!id && method === 'GET') return U.listChecks(pid, U.parseWindow(q));
    if (!id && method === 'POST') return U.createCheck(pid, email, jsonBody(event));
    if (id && action === 'run' && method === 'POST') return U.runNow(pid, id);
    if (id && action === 'results' && method === 'GET') return U.results(pid, id, U.parseWindow(q));
    if (id && !action && method === 'PATCH') return U.updateCheck(pid, id, jsonBody(event));
    if (id && !action && method === 'DELETE') { await U.deleteCheck(pid, id); return { ok: true }; }
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'lighthouse') {
    // members read and ask for runs; owners change settings and pins
    const [what, id] = rest;
    if (!what && method === 'GET') { await P.getProject(email, pid); return LH.overview(pid, LH.parseFormFactor(q.formFactor)); }
    if (what === 'settings' && !id && method === 'PATCH') { await P.requireOwner(email, pid); return LH.saveSettings(pid, email, jsonBody(event)); }
    if (what === 'pages' && !id && method === 'POST') { await P.requireOwner(email, pid); return LH.addPin(pid, email, jsonBody(event)); }
    if (what === 'pages' && id && method === 'DELETE') { await P.requireOwner(email, pid); await LH.deletePin(pid, id); return { ok: true }; }
    if (what === 'pages' && id && method === 'GET') { await P.getProject(email, pid); return LH.pageDetail(pid, id, q); }
    if (what === 'run' && !id && method === 'POST') { await P.getProject(email, pid); return LH.requestRun(pid, jsonBody(event)); }
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'views') {
    await P.getProject(email, pid); // authorization: caller must be a member
    const [id] = rest;
    if (!id && method === 'GET') return V.listViews(pid);
    if (!id && method === 'POST') return V.createView(pid, email, jsonBody(event));
    if (id && method === 'PATCH') return V.updateView(pid, id, jsonBody(event));
    if (id && method === 'DELETE') { await V.deleteView(pid, id); return { ok: true }; }
    throw new HttpError(405, 'Method not allowed');
  }

  // executive summaries: any member sees, runs and edits them
  if (sub === 'summaries') {
    const project = await P.getProject(email, pid); // authorization: caller must be a member
    const [id, action, runId, what] = rest;
    const origin = event.headers?.origin;
    if (!id && method === 'GET') return SUM.listSummaries(pid);
    if (!id && method === 'POST') return SUM.createSummary(pid, email, jsonBody(event), origin);
    if (id === 'sources' && !action && method === 'GET') return SUM.sources(pid);
    if (id === 'preview' && !action && method === 'POST') return SUM.preview(pid, jsonBody(event));
    if (id && !action && method === 'GET') return SUM.getSummary(pid, id);
    if (id && !action && method === 'PATCH') return SUM.updateSummary(pid, id, jsonBody(event), origin);
    if (id && !action && method === 'DELETE') { await SUM.deleteSummary(pid, id); return { ok: true }; }
    if (id && action === 'runs' && !runId && method === 'GET') return SUM.listRuns(pid, id);
    if (id && action === 'runs' && !runId && method === 'POST') return SUM.startRun(pid, id, email, 'manual');
    if (id && action === 'runs' && runId && !what && method === 'GET') return SUM.getRun(pid, id, runId);
    if (id && action === 'runs' && runId && what === 'pptx' && method === 'POST') return summaryDeck(project, id, runId);
    if (id && action === 'runs' && runId && what === 'pdf' && method === 'POST') return summaryPdf(project, id, runId);
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'dashboards') {
    await P.getProject(email, pid); // authorization: caller must be a member
    const [id, action] = rest;
    if (!id && method === 'GET') return DB.listDashboards(pid);
    if (!id && method === 'POST') return DB.createDashboard(pid, email, jsonBody(event));
    if (id && !action && method === 'GET') return DB.getDashboard(pid, id);
    if (id && !action && method === 'PATCH') return DB.updateDashboard(pid, id, jsonBody(event));
    if (id && !action && method === 'DELETE') { await DB.deleteDashboard(pid, id); return { ok: true }; }
    if (id && action === 'duplicate' && method === 'POST') return DB.duplicateDashboard(pid, id, email);
    if (id && action === 'tiles' && method === 'POST') return DB.addTile(pid, id, jsonBody(event));
    if (id && action === 'tiles' && rest[2] && rest[3] === 'data' && method === 'GET') return DB.tileData(pid, id, rest[2], q);
    // the public link (lib/dashboardShares.ts)
    if (id && action === 'share' && !rest[2] && method === 'GET') return SH.getShare(pid, id);
    if (id && action === 'share' && !rest[2] && method === 'POST') return SH.createShare(pid, id, email);
    if (id && action === 'share' && !rest[2] && method === 'DELETE') { await SH.deleteShare(pid, id); return { ok: true }; }
    throw new HttpError(405, 'Method not allowed');
  }

  // how the architecture map splits databases, queues and RPC services into nodes; any member can change it
  if (sub === 'topology-groups') {
    await P.getProject(email, pid); // authorization: caller must be a member
    if (method === 'GET') return TOPO.topologyGroups(pid, q);
    if (method === 'PUT') return TOPO.setTopologyGroup(pid, email, jsonBody(event), q);
    throw new HttpError(405, 'Method not allowed');
  }

  // nodes hidden from the architecture map until they're discovered again; any member can hide one
  if (sub === 'topology-hidden') {
    await P.getProject(email, pid); // authorization: caller must be a member
    if (method === 'PUT') return TOPO.setTopologyHidden(pid, email, jsonBody(event));
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'click-aliases') {
    await P.getProject(email, pid); // authorization: caller must be a member
    if (method === 'GET') return CA.listAliases(pid);
    if (method === 'POST') return CA.setAlias(pid, email, jsonBody(event));
    if (method === 'DELETE') { await CA.deleteAlias(pid, q.selector); return { ok: true }; }
    throw new HttpError(405, 'Method not allowed');
  }

  // the project's public website and its daily homepage screenshot (the All projects page)
  if (sub === 'site' && method === 'GET') {
    await P.getProject(email, pid); // authorization: caller must be a member
    if (!rest[0]) return SITE.getSite(pid);
    if (rest[0] === 'image' && !rest[1]) return SITE.getSiteImage(pid, q.day);
    throw new HttpError(404, 'Not found');
  }

  // whether a cost budget stopped collection for this project (shown as a banner to every member)
  if (sub === 'collection' && method === 'GET') {
    await P.getProject(email, pid);
    return { paused: await B.collectionPaused(pid) };
  }

  // the menu's indicators: what's new on each page since the caller last opened it, and uptime checks that are down
  if (sub === 'nav-badges' && method === 'GET') {
    await P.getProject(email, pid);
    return navBadges(pid, q, Date.now(), email);
  }

  if (sub === 'error-suppressions') {
    await P.getProject(email, pid); // authorization: caller must be a member
    const [id] = rest;
    if (!id && method === 'GET') return SUP.listSuppressions(pid);
    if (!id && method === 'POST') return SUP.createSuppression(pid, email, jsonBody(event));
    if (id && method === 'DELETE') { await SUP.deleteSuppression(pid, id); return { ok: true }; }
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'goals') {
    await P.getProject(email, pid); // authorization: caller must be a member
    const [id, action] = rest;
    if (!id && method === 'GET') return G.listGoals(pid);
    if (!id && method === 'POST') return G.createGoal(pid, email, jsonBody(event));
    if (id && action === 'funnel' && method === 'GET') return GF.goalFunnel(pid, id, q);
    if (id && !action && method === 'PATCH') return G.updateGoal(pid, id, jsonBody(event));
    if (id && !action && method === 'DELETE') { await G.deleteGoal(pid, id); return { ok: true }; }
    throw new HttpError(405, 'Method not allowed');
  }

  // feature flags and experiments the SDK applies to the project's site (lib/flags.ts, lib/flagStats.ts): any member, like surveys
  if (sub === 'flags') {
    await P.getProject(email, pid); // authorization: caller must be a member
    const [id, action] = rest;
    if (!id && method === 'GET') return FF.listFlags(pid, q.kind);
    if (!id && method === 'POST') return FF.createFlag(pid, email, jsonBody(event));
    if (id && !action && method === 'GET') return FF.getFlag(pid, id);
    if (id && !action && method === 'PATCH') return FF.updateFlag(pid, id, email, jsonBody(event));
    if (id && !action && method === 'DELETE') { await FF.deleteFlag(pid, id); return { ok: true }; }
    if (id && action === 'usage' && method === 'GET') return FS.flagUsage(pid, id, q);
    if (id && action === 'results' && method === 'GET') return FS.experimentResults(pid, id, q);
    if (id && action === 'editor' && method === 'POST') return FF.editorLink(pid, id, email, jsonBody(event));
    if (id && action === 'ship' && method === 'POST') return FF.shipExperiment(pid, id, email, jsonBody(event));
    throw new HttpError(405, 'Method not allowed');
  }
  if (sub === 'flag-attributes' && method === 'GET') {
    await P.getProject(email, pid);
    return FF.listAttributes(pid);
  }

  // surveys the SDK shows on the project's site (lib/surveys.ts): any member, like goals
  if (sub === 'surveys') {
    await P.getProject(email, pid); // authorization: caller must be a member
    const [id, action] = rest;
    if (!id && method === 'GET') return SV.listSurveys(pid);
    if (!id && method === 'POST') return SV.createSurvey(pid, email, jsonBody(event));
    if (id && !action && method === 'GET') return SV.getSurvey(pid, id);
    if (id && !action && method === 'PATCH') return SV.updateSurvey(pid, id, jsonBody(event));
    if (id && !action && method === 'DELETE') { await SV.deleteSurvey(pid, id); return { ok: true }; }
    if (id && action === 'results' && method === 'GET') return SV.surveyResults(pid, id, q);
    if (id && action === 'responses' && method === 'GET') return SV.surveyResponses(pid, id, q);
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'triggers' || sub === 'integrations' || sub === 'slack' || sub === 'destinations') {
    const project = await P.getProject(email, pid); // authorization: caller must be a member
    const [id, action] = rest;
    if (sub === 'triggers') {
      if (!id && method === 'GET') return T.listTriggers(pid);
      if (!id && method === 'POST') return T.createTrigger(pid, email, jsonBody(event), event.headers?.origin);
      if (id === 'preview' && !action && method === 'POST') return M.previewTrigger(pid, jsonBody(event));
      if (id && action === 'test' && method === 'POST') return T.testTrigger(pid, id, jsonBody(event));
      if (id && !action && method === 'PATCH') return T.updateTrigger(pid, email, id, jsonBody(event), event.headers?.origin);
      if (id && !action && method === 'DELETE') { await T.deleteTrigger(pid, id); return { ok: true }; }
    }
    if (sub === 'destinations') {
      const here = { level: 'project', pid } as const;
      if (!id && method === 'GET') return DST.listProjectDestinations(pid, email);
      if (!id && method === 'POST') return DST.createDestination(here, email, jsonBody(event));
      if (id && action === 'test' && method === 'POST') return DST.testDestination(here, id, project.name);
      if (id && !action && method === 'PATCH') return DST.updateDestination(here, email, id, jsonBody(event));
      if (id && !action && method === 'DELETE') { await DST.deleteDestination(here, id); return { ok: true }; }
    }
    if (sub === 'integrations') {
      if (!id && method === 'GET') return S.listIntegrations(pid);
      if (id && method === 'DELETE') { await S.deleteIntegration(pid, id); return { ok: true }; }
    }
    if (sub === 'slack') {
      const domain = event.requestContext.domainName;
      if (!id && method === 'GET') return S.setupStatus(pid, domain, email);
      // connect a workspace with a bot token: for the project (any member) or for yourself
      if (id === 'workspaces' && !action && method === 'POST') {
        const b = jsonBody<{ token?: unknown; level?: unknown }>(event);
        return S.connectWithToken(pid, email, b.token, b.level === 'account' ? 'account' : 'project');
      }
      // workspaces/{wid}[/channels]: the project's or your own
      if (id === 'workspaces' && action) {
        const more = rest[2];
        if (more === 'channels' && method === 'GET') return S.listChannels(pid, email, action);
        if (more === 'channels' && method === 'POST') return S.addChannel(pid, email, action, jsonBody<{ channelId?: unknown }>(event).channelId);
        if (!more && method === 'DELETE') { await S.disconnectWorkspace(pid, email, action); return S.setupStatus(pid, domain, email); }
      }
      if (id === 'install' && method === 'GET') return { url: await S.installUrl(pid, email, domain, T.dashboardOrigin(event.headers?.origin), q.level === 'account' ? 'account' : 'project') };
    }
    throw new HttpError(405, 'Method not allowed');
  }

  // GitHub Agent: owners connect the repository and decide when it runs; any member can start a run once it's on
  // Google Search Console (lib/searchConsole.ts): owners connect it and pick the property; any member reads the report
  // Google Ads (lib/googleAds/*): owners connect it, set the budget and apply changes; any member reads and makes plans
  if (sub === 'google-ads') {
    const project = await P.getProject(email, pid); // authorization: caller must be a member
    const [what, id, action] = rest;
    if (!what && method === 'GET') return ADS.setup(project, email);
    if (what === 'report' && method === 'GET') return ADR.report(pid, q);
    if (what === 'plans' && !id && method === 'GET') return ADP.listPlans(pid);
    if (what === 'plans' && !id && method === 'POST') return ADP.startPlan(pid, email, 'manual');
    if (what === 'plans' && id && !action && method === 'GET') return ADP.getPlan(pid, id);
    if (what === 'plans' && id && action === 'cancel' && method === 'POST') return ADP.cancelPlan(pid, id);
    if (project.role !== 'owner') throw new HttpError(403, 'Only project owners can do that');
    if (!what && method === 'PATCH') return ADS.pickAccount(project, email, jsonBody(event));
    if (!what && method === 'DELETE') { await ADS.disconnect(pid); return { ok: true }; }
    if (what === 'install-url' && method === 'GET') return { url: await ADS.installUrl(pid, email, event.requestContext.domainName, T.dashboardOrigin(event.headers?.origin)) };
    if (what === 'accounts' && method === 'GET') return ADS.accounts(pid);
    if (what === 'settings' && method === 'PATCH') return ADS.saveSettings(project, email, jsonBody(event));
    if (what === 'tagging' && method === 'POST') return ADS.addTagging(project, email);
    if (what === 'changes' && id && method === 'POST') {
      if (action === 'apply') return ADP.applyChange(pid, email, id);
      if (action === 'undo') return ADP.undoChange(pid, email, id);
      if (action === 'dismiss') return ADP.dismissChange(pid, id);
    }
    throw new HttpError(405, 'Method not allowed');
  }

  // Competitor watch (lib/competitors/): any member reads the competitors and reports; owners change what's watched and start checks
  if (sub === 'competitors') {
    const project = await P.getProject(email, pid); // authorization: caller must be a member
    const owner = project.role === 'owner';
    const [what, id, action] = rest;
    if (!what && method === 'GET') return CW.getState(pid, owner);
    if (what === 'reports' && id && method === 'GET') return CW.getReport(pid, id);
    if (what === 'checks' && id && action === 'shot' && method === 'GET') return CWSH.getShot(pid, id, q.path);
    if (what && !['reports', 'suggestions', 'settings', 'topics', 'comparisons', 'checks'].includes(what) && !id && method === 'GET') return CW.getCompetitor(pid, what);
    if (!owner) throw new HttpError(403, 'Only project owners can do that');
    if (!what && method === 'POST') return CW.addCompetitor(pid, email, jsonBody(event));
    if (what === 'settings' && !id && method === 'PATCH') return CW.saveSettings(pid, email, jsonBody(event));
    if (what === 'reports' && !id && method === 'POST') return CW.startReport(pid, email, 'manual', jsonBody(event));
    if (what === 'suggestions' && !id && method === 'POST') return CWS.startSuggestions(pid, email);
    if (what === 'topics' && !id && method === 'PUT') return CWC.saveTopics(pid, email, jsonBody(event));
    if (what === 'comparisons' && !id && method === 'POST') {
      await CWC.startComparison(pid, email, 'manual', jsonBody(event));
      return CW.getState(pid, true);
    }
    if (what === 'suggestions' && id && action === 'accept' && method === 'POST') return CWS.acceptSuggestion(pid, id, email);
    if (what === 'suggestions' && id && action === 'dismiss' && method === 'POST') return CWS.dismissSuggestion(pid, id);
    if (what && !id && method === 'PATCH') return CW.updateCompetitor(pid, what, jsonBody(event));
    if (what && !id && method === 'DELETE') return CW.removeCompetitor(pid, what);
    throw new HttpError(405, 'Method not allowed');
  }

  // Outreach (lib/outreach.ts): owners connect Buffer and pick the channels; any member sees the setup and channels
  if (sub === 'outreach') {
    const project = await P.getProject(email, pid); // authorization: caller must be a member
    const [what, id, action] = rest;
    if (!what && method === 'GET') return OUT.setup(project);
    if (what === 'channels' && method === 'GET') return OUT.channels(pid, q.refresh === '1');
    if (what === 'posts' && !id && method === 'GET') return OUTP.getState(pid);
    if (what === 'performance' && !id && method === 'GET') return OUTS.performance(pid);
    if (what === 'posts' && id === 'suggest' && method === 'POST') return OUTP.startBatch(pid, email);
    if (what === 'pages' && method === 'GET') return OUTB.pagesOverview(pid);
    if (what === 'angles' && method === 'POST') return OUTB.startAngles(pid, email, jsonBody(event));
    if (what === 'compose' && method === 'POST') return OUTB.startCompose(pid, email, jsonBody(event));
    if (what === 'batches' && id && method === 'GET') return OUTP.getBatch(pid, id);
    if (what === 'posts' && id && action === 'image' && method === 'GET') return OUTI.imageData(pid, id);
    if (project.role !== 'owner') throw new HttpError(403, 'Only project owners can do that');
    if (what === 'posts' && id && action === 'image') {
      if (method === 'POST') await OUTI.requestImage(pid, id, jsonBody(event));
      else if (method === 'PUT') await OUTI.uploadImage(pid, id, jsonBody(event));
      else if (method === 'DELETE') await OUTI.removeImage(pid, id);
      else throw new HttpError(405, 'Method not allowed');
      return OUTP.getPost(pid, id);
    }
    if (what === 'posts' && id && !action && method === 'PATCH') return OUTP.editPost(pid, id, email, jsonBody(event));
    if (what === 'posts' && id && action === 'send' && method === 'POST') return OUTP.sendPost(pid, id, email, jsonBody<{ channelId?: unknown }>(event) ?? {});
    if (what === 'posts' && id && action === 'dismiss' && method === 'POST') return OUTP.dismissPost(pid, id, email);
    if (!what && method === 'PATCH') return OUT.saveSettings(project, email, jsonBody(event));
    if (what === 'buffer' && method === 'PUT') return OUT.connect(project, email, jsonBody(event));
    if (what === 'buffer' && method === 'DELETE') return OUT.disconnect(project, email);
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'search') {
    const project = await P.getProject(email, pid); // authorization: caller must be a member
    const [what] = rest;
    const owner = () => { if (project.role !== 'owner') throw new HttpError(403, 'Only project owners can do that'); };
    if (!what && method === 'GET') return GSC.setup(project, email);
    if (what === 'report' && method === 'GET') return GSC.report(pid, q);
    if (what === 'queries' && method === 'GET') return GSC.pageQueries(pid, q);
    if (what === 'referrers' && method === 'GET') return searchReferrers(pid, q);
    if (what === 'sync' && method === 'POST') return GSC.syncNow(project, email);
    owner();
    if (!what && method === 'PATCH') return GSC.pickSite(project, email, jsonBody(event));
    if (!what && method === 'DELETE') { await GSC.disconnect(pid); return { ok: true }; }
    if (what === 'sites' && method === 'GET') return GSC.sites(pid);
    if (what === 'service-account' && method === 'POST') return GSC.connectServiceAccount(project, email, jsonBody<{ key?: unknown }>(event).key);
    if (what === 'install-url' && method === 'GET') return { url: await GSC.installUrl(pid, email, event.requestContext.domainName, T.dashboardOrigin(event.headers?.origin)) };
    throw new HttpError(405, 'Method not allowed');
  }

  if (sub === 'fix-settings') {
    const [what] = rest;
    if (!what && method === 'GET') { await P.getProject(email, pid); return FX.getSettings(pid); }
    await P.requireOwner(email, pid);
    if (!what && method === 'PATCH') return FX.saveSettings(pid, email, jsonBody(event), T.dashboardOrigin(event.headers?.origin));
    if (what === 'install-url' && method === 'GET') return { url: await GH.installUrl(pid, email, T.dashboardOrigin(event.headers?.origin)) };
    if (what === 'repos' && method === 'GET') return FX.repos(pid);
    throw new HttpError(405, 'Method not allowed');
  }
  // Company context (lib/companyContext/): any member reads it and proposes changes (pull requests); owners choose
  // the repository, add the starter files and commit directly
  if (sub === 'company-context') {
    const project = await P.getProject(email, pid); // authorization: caller must be a member
    const [what] = rest;
    if (!what && method === 'GET') return CTX.getState(project, q.refresh === '1');
    if (what === 'file' && method === 'GET') return CTX.readFile(pid, q.path);
    if (what === 'file' && method === 'PUT') return CTX.writeFile(project, jsonBody(event), 'dashboard');
    if (project.role !== 'owner') throw new HttpError(403, 'Only project owners can do that');
    if (!what && method === 'PATCH') return CTX.saveSource(project, email, jsonBody(event));
    if (what === 'starter' && method === 'POST') return CTX.addStarter(project);
    throw new HttpError(405, 'Method not allowed');
  }
  // Agent workspace (lib/devSessions/): a private development session is its creator's alone; a shared one any member
  // reads, adds to and dispatches, and project owners delete
  if (sub === 'dev-sessions') {
    // authorization: caller must be a member; `scratchpad` is always the caller's own
    const own = parts[2] === SCRATCHPAD.id;
    const project = own ? { ...DEV.scratchpad(email), role: 'owner' } : await P.getProject(email, parts[2]);
    const pid = project.id;
    const [id, action] = rest;
    const me = { email, agent: null };
    if (!id && method === 'GET') return DEV.listSessions([project], email, devQuery(q));
    if (own && id && action === 'move' && method === 'POST') { // before the access check: asking again finishes a move
      const to = await P.getProject(email, String(jsonBody<{ projectId?: unknown }>(event).projectId ?? ''));
      await DEV.moveToProject(id, me, to);
      return DEV.getSession(to.id, to.name, id);
    }
    if (!id && method === 'POST') {
      const made = await DEV.createSession(pid, me, jsonBody(event));
      return DEV.getSession(pid, project.name, made.id);
    }
    const row = id ? await DEV.requireAccess(pid, id, email) : null; // 404 for a session private to someone else
    if (id && !action && method === 'GET') return DEV.getSession(pid, project.name, id);
    if (id && !action && method === 'PATCH') {
      await DEV.updateSession(pid, id, me, jsonBody(event));
      return DEV.getSession(pid, project.name, id);
    }
    if (id && !action && method === 'DELETE') {
      if (project.role !== 'owner' && row?.visibility === 'project') throw new HttpError(403, 'Only project owners can delete a shared session. You can archive it');
      await DEV.deleteSession(pid, id);
      return { ok: true };
    }
    const num = (v: string | undefined) => (v ? Number(v) : undefined);
    if (id && action === 'timeline' && method === 'GET') return DEV.timeline(pid, id, { before: num(q.before), after: num(q.after), limit: num(q.limit), kinds: q.kind?.split(',').filter(Boolean) });
    if (id && action === 'dispatch' && method === 'POST') return dispatchSession(pid, id, me, jsonBody(event));
    throw new HttpError(405, 'Method not allowed');
  }
  if (sub === 'fixes') {
    await P.getProject(email, pid); // authorization: caller must be a member
    const [id, action] = rest;
    if (!id && method === 'GET') return FX.listRuns(pid, q);
    if (id === 'for' && !action && method === 'GET') return FX.targetInfo(pid, q);
    if (!id && method === 'POST') return FX.startRun(pid, email, jsonBody(event));
    if (id && !action && method === 'GET') return FX.getRun(pid, id);
    if (id && action === 'cancel' && method === 'POST') return FX.cancelRun(pid, id);
    throw new HttpError(405, 'Method not allowed');
  }

  // Site reviews (lib/siteReviews.ts): owners change the settings; any member crawls, starts reviews and triages findings
  if (sub === 'site-review') {
    const [what, id, action] = rest;
    if (what === 'settings' && !id && method === 'PATCH') { await P.requireOwner(email, pid); return SR.saveSettings(pid, email, jsonBody(event)); }
    await P.getProject(email, pid); // authorization: caller must be a member
    if (what === 'settings' && !id && method === 'GET') return SR.getSettings(pid);
    if (what === 'crawl' && !id && method === 'GET') return SR.getCrawl(pid);
    if (what === 'crawl' && !id && method === 'POST') return SR.startCrawl(pid, email, jsonBody(event));
    if (what === 'reviews' && !id && method === 'GET') return SR.listReviews(pid, q);
    if (what === 'reviews' && !id && method === 'POST') return SR.startReview(pid, email, 'manual');
    if (what === 'reviews' && id && !action && method === 'GET') return SR.getReview(pid, id);
    if (what === 'reviews' && id && action === 'cancel' && method === 'POST') return SR.cancelReview(pid, id);
    if (what === 'findings' && !id && method === 'GET') return SR.listFindings(pid, q);
    if (what === 'findings' && !id && method === 'PATCH') return SR.updateFindings(pid, email, jsonBody(event));
    throw new HttpError(405, 'Method not allowed');
  }

  // AI search (lib/aiSearch/): owners change the settings and questions and start runs (they cost API credits),
  // members read them
  if (sub === 'ai-search') {
    const [what, id, action] = rest;
    if (method !== 'GET') {
      await P.requireOwner(email, pid);
      if (what === 'settings' && !id && method === 'PATCH') return AISS.saveSettings(pid, email, jsonBody(event));
      if (what === 'prompts' && !id && method === 'POST') return AIP.createPrompt(pid, email, jsonBody(event));
      if (what === 'prompts' && id && method === 'PATCH') return AIP.updatePrompt(pid, id, jsonBody(event));
      if (what === 'prompts' && id && method === 'DELETE') { await AIP.deletePrompt(pid, id); return { ok: true }; }
      if (what === 'runs' && !id && method === 'POST') return AIR.startRun(pid, email, 'manual', { promptIds: (jsonBody(event) as { promptIds?: unknown } | null)?.promptIds });
      if (what === 'runs' && id && action === 'cancel' && method === 'POST') return AIR.cancelRun(pid, id);
      if (what === 'suggestions' && !id && method === 'POST') return AISG.startSuggestions(pid, email, jsonBody(event) as { count?: unknown } | null);
      if (what === 'suggestions' && id && action === 'accept' && method === 'POST') return AISG.acceptSuggestion(pid, id, email, jsonBody(event) as Record<string, unknown> | null);
      if (what === 'suggestions' && id && action === 'reject' && method === 'POST') return AISG.rejectSuggestion(pid, id, jsonBody(event) as Record<string, unknown> | null);
      if (what === 'analyses' && !id && method === 'POST') return AIA.startAnalysis(pid, email, jsonBody(event) as Record<string, unknown> | null);
      if (what === 'opportunities' && id === 'check' && !action && method === 'POST') return AIO.checkNow(pid);
      if (what === 'competitor-suggestions' && id && action === 'accept' && method === 'POST') return AICS.acceptCompetitorSuggestion(pid, id, email);
      if (what === 'competitor-suggestions' && id && action === 'dismiss' && method === 'POST') return AICS.dismissCompetitorSuggestion(pid, id, email);
      if (what === 'autofill' && !id && method === 'POST') return AIAF.startAutofill(pid, email, jsonBody(event));
      if (what === 'competitor-crawls' && !id && method === 'POST') return AICC.startCompetitorCrawl(pid, email, jsonBody(event) as Record<string, unknown> | null);
      throw new HttpError(405, 'Method not allowed');
    }
    await P.getProject(email, pid); // authorization: caller must be a member
    if (what === 'settings' && !id) return AISS.getSettings(pid);
    if (what === 'prompts' && !id) return AIP.listPrompts(pid);
    if (what === 'runs' && id === 'estimate') return AIR.estimate(pid, q);
    if (what === 'runs' && !id) return AIR.listRuns(pid, q);
    if (what === 'runs' && id && !action) return AIR.getRun(pid, id);
    if (what === 'responses' && !id) return AIM.responses(pid, q);
    if (what === 'visibility' && !id) return AIM.visibility(pid, q);
    if (what === 'citations' && !id) return AIM.citations(pid, q);
    if (what === 'competitors' && !id) return AIM.competitors(pid, q);
    if (what === 'suggestions' && !id) return AISG.getState(pid, q);
    if (what === 'analyses' && id === 'estimate') return AIA.estimateAnalysis(pid, q);
    if (what === 'analyses' && !id) return AIA.listAnalyses(pid);
    if (what === 'opportunities' && id === 'status' && !action) return AIO.status(pid);
    if (what === 'competitor-suggestions' && !id) return AICS.getCompetitorSuggestions(pid);
    if (what === 'competitor-crawls' && !id) return AICC.listCompetitorCrawls(pid);
    if (what === 'autofill' && !id) return AIAF.getAutofill(pid);
    throw new HttpError(405, 'Method not allowed');
  }

  // the SQL editor (lib/sql.ts): any member, never on kiosks
  if (sub === 'sql') {
    const project = await P.getProject(email, pid); // authorization: caller must be a member
    if (!rest[0] && method === 'POST') return SQL.run(pid, jsonBody(event));
    if (rest[0] === 'export' && method === 'POST') return SQL.exportResult(pid, jsonBody(event), project.name);
    if (rest[0] === 'schema' && method === 'GET') return SQL.schema(pid);
    throw new HttpError(405, 'Method not allowed');
  }

  // datasets (lib/datasets/): any member reads them, creates and renames them and sends records; owners delete them
  if (sub === 'datasets') {
    const project = await P.getProject(email, pid); // authorization: caller must be a member
    const [id, action] = rest;
    if (!id && method === 'GET') return DS.listDatasets(pid);
    if (!id && method === 'POST') return DS.createDataset(pid, email, jsonBody(event));
    if (id && !action && method === 'GET') return DS.getDataset(pid, id);
    if (id && !action && method === 'PATCH') return DS.updateDataset(pid, id, jsonBody(event));
    if (id && action === 'records' && method === 'POST') return DS.importRecords(pid, { id }, DS.parseImportValue(jsonBody(event)), email);
    if (id && !action && method === 'DELETE') {
      if (project.role !== 'owner') throw new HttpError(403, 'Only project owners can delete a dataset');
      await DS.deleteDataset(pid, id);
      return { ok: true };
    }
    throw new HttpError(405, 'Method not allowed');
  }

  // session recordings: members watch them; only owners decide whether and how much is recorded. Not on kiosks.
  if (sub === 'recordings' && method === 'GET') {
    await P.getProject(email, pid);
    return rest[0] ? R.getRecording(pid, decodeURIComponent(rest[0]), q) : R.listRecordings(pid, q);
  }
  if (sub === 'recording-settings') {
    if (method === 'GET') { await P.getProject(email, pid); return R.getSettings(pid); }
    if (method === 'PATCH') { await P.requireOwner(email, pid); return R.saveSettings(pid, email, jsonBody(event)); }
    throw new HttpError(405, 'Method not allowed');
  }

  const read = READ_ROUTES[sub];
  if (read && method === 'GET') {
    await P.getProject(email, pid); // authorization: caller must be a member
    return read(pid, q, rest);
  }
  throw new HttpError(404, 'Not found');
}

export async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> {
  try {
    const claims = event.requestContext.authorizer?.jwt?.claims ?? {};
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
    if (!email) throw new HttpError(401, 'Token has no email claim (use the Cognito ID token)');
    // email allowlist: also covers accounts created before it was set, or whose email changed since
    if (!emailAllowed(email)) throw new HttpError(403, allowlistMessage());
    const parts = event.rawPath.split('/').filter(Boolean);
    const result = await route(event.requestContext.http.method, parts, event.queryStringParameters ?? {}, email, event);
    // reads may be reused by the browser for 5 s; these pages refetch right after a change (or show runs as they
    // go), and a cached copy would show the state from before it
    const live = parts[1] === 'dev-sessions' || parts[1] === 'projects' && ['dev-sessions', 'site-review', 'google-ads', 'lighthouse', 'ai-search', 'outreach', 'company-context', 'competitors'].includes(parts[3]);
    return json(200, result, { 'cache-control': live ? 'no-store' : 'private, max-age=5' });
  } catch (err) {
    return handleError(err);
  }
}
