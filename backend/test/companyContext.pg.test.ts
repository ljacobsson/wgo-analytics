/**
 * Company context against PostgreSQL (own schema) with an in-memory GitHub repository: what has to be set up first
 * (the GitHub Agent's app, installed), choosing the repository, an empty repository's starter files, reading and
 * caching the files, writing them (owners commit; members, a pull-request project and a protected branch get pull
 * requests), GitHub failing, the MCP tools, and what outreach's prompt gets from it.
 *
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres npx vitest run test/companyContext.pg.test.ts
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CompanyContextState, CompanyContextWriteResult } from '../src/contract';

vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class { async send() { return {}; } },
  InvokeCommand: class { constructor(public input: unknown) {} },
}));

const BASE = process.env.DATABASE_URL;
const d = BASE ? describe : describe.skip;
const SCHEMA = 'company_context_test';
const OWNER = 'owner@example.com', MEMBER = 'member@example.com';

d('Company context (PostgreSQL)', async () => {
  if (!BASE) return;
  const url = new URL(BASE);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  process.env.DATABASE_URL = url.toString();
  process.env.STORE_URL = (await import('node:fs')).mkdtempSync(`${(await import('node:os')).tmpdir()}/wgo-ctx-`);
  delete process.env.SECRET_PREFIX;

  const { query, execute, closeDb } = await import('../src/lib/db');
  const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
  const api = (await import('../src/handlers/api')).handler;
  const CTX = await import('../src/lib/companyContext');
  const { GithubError, forgetGithubApp } = await import('../src/lib/github');
  const { saveInstallation } = await import('../src/lib/fixes');
  const { forgetSettings } = await import('../src/lib/installSettings');
  const { mcpFetch } = await import('../src/lib/mcp/http');
  const OUTP = await import('../src/lib/outreachPosts');

  // ---- an in-memory repository on GitHub: branch main, blobs by content, a switch for protection and failures
  const git = {
    empty: true, protect: false, down: false, n: 0,
    files: new Map<string, string>(),
    blobs: new Map<string, string>(),
    commits: [] as Array<{ branch: string; message: string; paths: string[] }>,
    branches: [] as Array<{ branch: string; message: string; changes: Array<{ path: string; content: string | null }> }>,
    prs: [] as Array<{ title: string; body: string; head: string; base: string; draft?: boolean }>,
    opened: [] as string[],
  };
  const apply = (changes: Array<{ path: string; content: string | null }>) => {
    for (const c of changes) if (c.content === null) git.files.delete(c.path); else git.files.set(c.path, c.content);
    git.n++;
  };
  const fail = () => { if (git.down) throw new GithubError(502, 'GitHub 503: Service unavailable', 503); };
  CTX.seam.listRepos = async () => [{ fullName: 'acme/Brand' }, { fullName: 'acme/shop' }];
  CTX.seam.openRepo = async (_id, name) => {
    git.opened.push(name);
    return {
      defaultBranch: async () => { fail(); return 'main'; },
      head: async (b) => {
        fail();
        if (git.empty || b !== 'main') throw new GithubError(400, 'GitHub 404: Branch not found', 404);
        return { sha: `c${git.n}`, tree: `t${git.n}` };
      },
      tree: async () => ({
        files: [...git.files].map(([path, content]) => { const sha = `b${git.blobs.size}`; git.blobs.set(sha, content); return { path, sha, size: Buffer.byteLength(content) }; }),
        truncated: false,
      }),
      blob: async (sha) => git.blobs.get(sha)!,
      commitTo: async (branch, message, changes) => {
        if (git.protect) throw new GithubError(400, 'GitHub 422: Changes must be made through a pull request.', 422);
        apply(changes);
        git.commits.push({ branch, message, paths: changes.map((c) => c.path) });
        return `c${git.n}`;
      },
      commit: async (_base, branch, message, changes) => { git.branches.push({ branch, message, changes }); return 'cpr1'; },
      openPr: async (p, draft) => { git.prs.push({ ...p, draft }); return { number: git.prs.length, url: `https://github.com/acme/Brand/pull/${git.prs.length}` }; },
      putFile: async (path, content) => { git.empty = false; apply([{ path, content }]); git.commits.push({ branch: 'main', message: 'first', paths: [path] }); },
    };
  };

  let pid = '';
  const ev = (method: string, path: string, body?: string, q?: Record<string, string>, email = OWNER) => ({
    rawPath: path, headers: { origin: 'https://wgo.example.com' }, queryStringParameters: q, body, isBase64Encoded: false,
    requestContext: { http: { method }, domainName: 'api.example.com', authorizer: { jwt: { claims: { email } } } },
  }) as unknown as APIGatewayProxyEventV2;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (method: string, path: string, body?: object, q?: Record<string, string>, email = OWNER): Promise<{ status: number; body: any }> => {
    const res = (await api(ev(method, path, body && JSON.stringify(body), q, email) as never)) as APIGatewayProxyStructuredResultV2;
    return { status: res.statusCode!, body: JSON.parse(res.body as string) };
  };
  const ctx = (sub = '') => `/api/projects/${pid}/company-context${sub}`;
  const ORIGIN = 'http://localhost:8787';
  const callTool = async (name: string, args: Record<string, unknown>, email = OWNER) => {
    const res = await mcpFetch(new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), { publicOrigin: ORIGIN, auth: null, devEmail: email });
    const body = await res.text();
    const msg = JSON.parse(body.startsWith('{') ? body : body.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
    const result = msg.result as { content: Array<{ text: string }>; isError?: boolean };
    let json: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
    try { json = JSON.parse(result.content[0].text); } catch { /* an error message */ }
    return { isError: !!result.isError, text: result.content[0].text, json };
  };
  /** As if the last check was long ago, so the next read asks GitHub. */
  const stale = () => execute(`UPDATE company_context SET checked_at = now() - interval '1 hour' WHERE project_id = $1`, [pid]);

  beforeAll(async () => {
    const admin = new Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
    pid = (await call('POST', '/api/projects', { name: 'Acme' })).body.id;
    expect((await call('POST', `/api/projects/${pid}/members`, { email: MEMBER })).status).toBe(200);
    await query(`INSERT INTO ai_search_settings (project_id, brand, description, segments, competitors) VALUES ($1, 'Acme', 'Acme makes accounting software for freelancers. It files VAT for you.', 'Freelancers in Sweden', $2::jsonb)`,
      [pid, JSON.stringify([{ name: 'BigLedger', aliases: [] }])]);
  });
  afterAll(async () => closeDb());

  it('needs the GitHub Agent set up and installed first, and says so', async () => {
    const s = (await call('GET', ctx(), undefined, undefined, MEMBER)).body as CompanyContextState;
    expect(s).toMatchObject({ canManage: false, source: null, sync: null, files: [], github: { agentOn: false, appReady: false, installed: false } });
    expect(s.guide).toContain('claims.md');
    const r = await call('PATCH', ctx(), { repo: 'acme/Brand' });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/Set up the GitHub Agent for this project first/);
    expect((await callTool('get_company_context', { projectId: pid })).text).toMatch(/no company context yet/);

    expect((await call('PATCH', '/api/fix-agent', { enabled: true })).status).toBe(200); // the first project's owner is an admin
    forgetSettings();
    await query(`INSERT INTO github_app (id, app_id, slug, client_id, client_secret, private_key, html_url, created_by) VALUES ('app', 1, 'wgo-test', 'c', 's', 'k', 'https://github.com/apps/wgo-test', $1)`, [OWNER]);
    forgetGithubApp();
    expect((await call('PATCH', ctx(), { repo: 'acme/Brand' })).status).toBe(409); // not installed for the project yet
    await saveInstallation(pid, OWNER, 42, 'acme');
    expect((await call('GET', ctx())).body.github).toEqual({ agentOn: true, appReady: true, installed: true, account: 'acme' });
  });

  it('owners choose a repository the app can see; an empty one is fine', async () => {
    expect((await call('PATCH', ctx(), { repo: 'acme/Brand' }, undefined, MEMBER)).status).toBe(403);
    expect((await call('PATCH', ctx(), { repo: 'acme/secret' })).body.error).toMatch(/can’t see acme\/secret/);
    expect((await call('PATCH', ctx(), { repo: 'acme/brand', rootPath: '../x' })).status).toBe(400);
    expect((await call('PATCH', ctx(), { repo: 'acme/brand', writeMode: 'push' })).status).toBe(400);
    const r = await call('PATCH', ctx(), { repo: 'acme/brand' });
    expect(r.status).toBe(200);
    const s = r.body as CompanyContextState;
    expect(s.source).toMatchObject({ repo: 'acme/Brand', branch: null, rootPath: null, writeMode: 'commit', updatedBy: OWNER });
    expect(s.sync).toMatchObject({ branch: 'main', sha: null, error: null });
    expect(s.files).toEqual([]);
    expect(s.missing.map((m) => m.rel)).toEqual(['company.md', 'positioning.md', 'claims.md', 'brand/voice.md', 'brand/visual.md', 'glossary.md', 'audiences/', 'products/']);
    expect(s.repoUrl).toBe('https://github.com/acme/Brand/tree/main');
    // nothing to write to yet
    expect((await call('PUT', ctx('/file'), { path: 'company.md', content: '# Acme' })).body.error).toMatch(/repository is empty/);
  });

  it('starter files make the first commit, filled in with what WGO knows; only once', async () => {
    expect((await call('POST', ctx('/starter'), undefined, undefined, MEMBER)).status).toBe(403);
    const r = await call('POST', ctx('/starter'));
    expect(r.status).toBe(200);
    const w = r.body as CompanyContextWriteResult;
    expect(w.mode).toBe('commit');
    expect(git.commits[0]).toMatchObject({ message: 'first', paths: ['README.md'] });
    expect(git.commits[1].message).toBe('Add company context starter files');
    expect(git.commits[1].paths).toEqual(expect.arrayContaining(['company.md', 'claims.md', 'brand/voice.md', 'competitors/bigledger.md']));
    expect(git.files.get('company.md')).toContain('Acme makes accounting software for freelancers.');
    const s = w.state;
    expect(s.files.map((f) => f.rel)).not.toContain('README.md');
    const company = s.files.find((f) => f.rel === 'company.md')!;
    expect(company).toMatchObject({ kind: 'company', used: true, empty: false, always: true });
    expect(s.files.find((f) => f.rel === 'claims.md')).toMatchObject({ empty: true, used: false });
    expect(s.files.find((f) => f.rel === 'products/example-product.md')).toMatchObject({ status: 'draft', used: false, pages: ['/pricing'] });
    expect(s.missing.map((m) => m.rel)).toEqual(['audiences/', 'products/']); // only drafts there
    expect((await call('POST', ctx('/starter'))).body.error).toMatch(/Every starter file is there already/);
  });

  it('owners commit a file; members read it as it is in the repository', async () => {
    const r = await call('PUT', ctx('/file'), {
      path: 'products/pro.md',
      content: '---\nsummary: The plan for teams\npages: [/pro, /pricing]\nkeywords: [teams]\n---\n# Pro\n\nPro is for teams of 2 to 50. 249 kr a month.<!-- check price -->',
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ mode: 'commit', paths: ['products/pro.md'], prNumber: null, reason: null });
    expect(r.body.url).toMatch(/^https:\/\/github.com\/acme\/Brand\/commit\/c\d+$/);
    expect(git.commits.at(-1)!.message).toBe('Add products/pro.md');
    expect(r.body.state.files.find((f: { rel: string }) => f.rel === 'products/pro.md')).toMatchObject({ kind: 'product', used: true, title: 'Pro', pages: ['/pro', '/pricing'] });
    const f = await call('GET', ctx('/file'), undefined, { path: 'products/pro.md' }, MEMBER);
    expect(f.body.content).toContain('<!-- check price -->');
    expect(f.body.url).toBe('https://github.com/acme/Brand/blob/main/products/pro.md');
    expect((await call('GET', ctx('/file'), undefined, { path: 'products/none.md' })).status).toBe(404);
    for (const path of ['../x.md', 'README.md', 'notes.txt', '.hidden/x.md', 'a/b/c/d/e.md']) {
      expect((await call('PUT', ctx('/file'), { path, content: 'x' })).status, path).toBe(400);
    }
  });

  it('members propose changes as pull requests; append adds to the end', async () => {
    const before = git.files.get('company.md');
    const r = await call('PUT', ctx('/file'), { path: 'company.md', content: '## Awards\n\nNone yet.', append: true, message: 'Add awards' }, undefined, MEMBER);
    expect(r.body).toMatchObject({ mode: 'pr', prNumber: 1, reason: expect.stringMatching(/project members are proposed as pull requests/) });
    expect(git.files.get('company.md')).toBe(before); // not on main
    const b = git.branches.at(-1)!;
    expect(b.branch).toMatch(/^wgo-context\/company-[0-9a-f]{6}$/);
    expect(b.changes[0].content!.startsWith(before!.trimEnd())).toBe(true);
    expect(b.changes[0].content!.endsWith('## Awards\n\nNone yet.\n')).toBe(true);
    expect(git.prs.at(-1)).toMatchObject({ title: 'Add awards', base: 'main', draft: false });
    expect(git.prs.at(-1)!.body).toMatch(/project member of Acme/);
    expect(git.prs.at(-1)!.body).not.toContain(MEMBER);
  });

  it('a protected branch, or a pull-request project, gets a pull request', async () => {
    git.protect = true;
    const r = await call('PUT', ctx('/file'), { path: 'glossary.md', content: '# Glossary\n\n- Acme, never ACME.' });
    expect(r.body).toMatchObject({ mode: 'pr', reason: expect.stringMatching(/didn’t let WGO commit to main directly \(Changes must be made through a pull request\.\)/) });
    git.protect = false;
    expect((await call('PATCH', ctx(), { writeMode: 'pr' })).body.source).toMatchObject({ repo: 'acme/Brand', writeMode: 'pr' });
    const p = await call('PUT', ctx('/file'), { path: 'glossary.md', content: '# Glossary\n\n- Acme, never ACME.' });
    expect(p.body).toMatchObject({ mode: 'pr', reason: null });
    expect((await call('PATCH', ctx(), { writeMode: 'commit' })).status).toBe(200);
  });

  it('reads GitHub at most every few minutes; keeps the files when GitHub fails', async () => {
    git.files.set('campaigns/xmas.md', `---\nstarts: 2026-12-01\nends: ${new Date(Date.now() + 10 * 86400e3).toISOString().slice(0, 10)}\n---\n# Christmas\nThree months free for new sign-ups.`);
    git.n++;
    const opened = git.opened.length;
    expect((await call('GET', ctx())).body.files.map((f: { rel: string }) => f.rel)).not.toContain('campaigns/xmas.md'); // checked a moment ago
    expect(git.opened.length).toBe(opened);
    expect((await call('GET', ctx(), undefined, { refresh: '1' })).body.files.find((f: { rel: string }) => f.rel === 'campaigns/xmas.md')).toMatchObject({ kind: 'campaign', used: true });
    git.down = true;
    await stale();
    const s = (await call('GET', ctx())).body as CompanyContextState;
    expect(s.sync!.error).toBe('GitHub 503: Service unavailable');
    expect(s.files.length).toBeGreaterThan(5);
    expect((await CTX.contextFor(pid, 'write', { paths: ['/pro'] })).files).toContain('products/pro.md'); // the stored files
    git.down = false;
    await stale();
    expect((await call('GET', ctx())).body.sync.error).toBeNull();
  });

  it('outreach’s prompt gets the relevant files and the rule, and competitor files’ names count as competitors', async () => {
    await query(`INSERT INTO site_review_settings (project_id, origin) VALUES ($1, 'https://acme.se') ON CONFLICT DO NOTHING`, [pid]).catch(() => undefined);
    const topic = { id: 'search:rising_query:/pro', source: 'google_search' as const, kind: 'rising_query', key: 'search:rising_query:/pro', title: 'pro plan for teams', suggestion: 'More people search for it', path: '/pro', questions: ['accounting for small teams'] };
    const c = await OUTP.buildPostContext(pid, [], [], [topic as never]);
    expect(c.context).toContain('## products/pro.md (product)');
    expect(c.context).toContain('## company.md (company)');
    expect(c.context).toMatch(/## campaigns\/xmas\.md \(campaign, until \d{4}-\d{2}-\d{2}\)/);
    expect(c.context).not.toContain('check price'); // comments never reach the model
    expect(c.competitors).toContain('BigLedger');
    const msg = OUTP.firstMessage(c);
    expect(msg).toContain('<company_context>');
    expect(OUTP.SYSTEM_PROMPT).toContain('The company context (in company_context, when there is one) is written by the business itself');
  });

  it('outreach can take its tone of voice from the company context’s voice file', async () => {
    const out = `/api/projects/${pid}/outreach`;
    const topic = { id: 'search:rising_query:/pro', source: 'google_search' as const, kind: 'rising_query', key: 'search:rising_query:/pro', title: 'pro plan', suggestion: 'More people search for it', path: '/pro', questions: [] };
    git.files.set('brand/voice.md', '# Tone of voice\n\nDry, friendly Swedish understatement. Never an exclamation mark.');
    git.n++;
    await stale();
    const own = await call('PATCH', out, { tone: 'Loud and proud.' });
    expect(own.body.settings).toMatchObject({ tone: 'Loud and proud.', toneSource: 'own' });
    expect(own.body.contextVoice).toEqual({ files: [{ rel: 'brand/voice.md', title: 'Tone of voice' }], excerpt: expect.stringContaining('Dry, friendly Swedish understatement') });
    expect(OUTP.firstMessage(await OUTP.buildPostContext(pid, [], [], [topic as never]))).toContain('<tone_of_voice>\nLoud and proud.\n</tone_of_voice>');

    expect((await call('PATCH', out, { toneSource: 'context' }, undefined, MEMBER)).status).toBe(403);
    expect((await call('PATCH', out, { toneSource: 'voice.md' })).status).toBe(400);
    expect((await call('PATCH', out, { toneSource: 'context' })).body.settings).toMatchObject({ tone: 'Loud and proud.', toneSource: 'context' }); // the own tone is kept
    const msg = OUTP.firstMessage(await OUTP.buildPostContext(pid, [], [], [topic as never]));
    expect(msg).toContain('<tone_of_voice>\nSound like the tone of voice in the company context (brand/voice.md)');
    expect(msg).toContain('Dry, friendly Swedish understatement'); // in company_context
    expect(msg).not.toContain('Loud and proud.');

    // without a voice file in use, the own tone again
    git.files.delete('brand/voice.md');
    git.n++;
    await stale();
    expect((await call('GET', out)).body.contextVoice).toBeNull();
    expect(OUTP.firstMessage(await OUTP.buildPostContext(pid, [], [], [topic as never]))).toContain('<tone_of_voice>\nLoud and proud.\n</tone_of_voice>');
    expect((await call('PATCH', out, { toneSource: 'own', tone: null })).body.settings).toMatchObject({ tone: null, toneSource: 'own' });
  });

  it('MCP: lists the files, gives the bundle for a piece of content, reads and writes a file', async () => {
    const list = await callTool('get_company_context', { projectId: pid }, MEMBER);
    expect(list.json).toMatchObject({ repo: 'acme/Brand', branch: 'main', writeMode: 'commit' });
    expect(list.json.files.map((f: { rel: string }) => f.rel)).toContain('products/pro.md');
    expect(list.json.guide).toContain('notes/<YYYY-MM-DD>-<topic>.md');
    const about = await callTool('get_company_context', { projectId: pid, about: 'a LinkedIn post about the Pro plan for teams', paths: ['/pricing'] });
    expect(about.json.files).toEqual(expect.arrayContaining(['company.md', 'products/pro.md']));
    expect(about.json.context).toContain('249 kr a month');
    const file = await callTool('get_company_context', { projectId: pid, path: 'products/pro.md' });
    expect(file.json.content).toContain('keywords: [teams]');
    const w = await callTool('write_company_context', { projectId: pid, path: 'notes/2026-12-14-calls.md', content: '# Calls\n\nTeams ask for an English invoice template.' });
    expect(w.json).toMatchObject({ mode: 'commit', paths: ['notes/2026-12-14-calls.md'], prNumber: null });
    expect(git.files.get('notes/2026-12-14-calls.md')).toBe('# Calls\n\nTeams ask for an English invoice template.\n');
    const m = await callTool('write_company_context', { projectId: pid, path: 'notes/2026-12-14-calls.md', content: 'They also ask about Peppol.', append: true }, MEMBER);
    expect(m.json).toMatchObject({ mode: 'pr' });
    expect(git.prs.at(-1)!.body).toMatch(/an AI assistant, through WGO’s MCP server/);
  });

  it('a folder and another branch; forgetting the repository changes nothing on GitHub', async () => {
    git.files.set('context/company.md', '# Acme in a folder\nThe same company, kept in context/.');
    git.n++;
    const s = (await call('PATCH', ctx(), { rootPath: 'context' })).body as CompanyContextState;
    expect(s.source!.rootPath).toBe('context/');
    expect(s.files.map((f) => f.rel)).toEqual(['company.md']);
    expect(s.files[0].path).toBe('context/company.md');
    expect(s.repoUrl).toBe('https://github.com/acme/Brand/tree/main/context');
    expect((await call('PATCH', ctx(), { branch: 'nope' })).body.sync.error).toMatch(/has no branch nope/);
    const before = git.files.size;
    const gone = (await call('PATCH', ctx(), { repo: null })).body as CompanyContextState;
    expect(gone.source).toBeNull();
    expect(git.files.size).toBe(before);
    expect((await CTX.contextFor(pid, 'write')).block).toBe('');
  });
});
