import { randomBytes } from 'node:crypto';
import type {
  CompanyContextFileContent, CompanyContextGithub, CompanyContextKind, CompanyContextState, CompanyContextWriteInput, CompanyContextWriteMode,
  CompanyContextWriteResult, Project,
} from '../../contract';
import { execute, query } from '../db';
import { normalizeRootPath } from '../fixes';
import { appRow, fixAgentEnabled, GithubError, listRepos, Repo, REPO_RE, validBranch } from '../github';
import { HttpError } from '../http';
import * as F from './format';

/**
 * Company context (the format: ./format.ts): a project keeps it in a GitHub repository, which WGO reads and writes
 * through the GitHub Agent's GitHub App, so the app has to be set up and installed for the project first.
 *
 * - Reading: the files are read from GitHub and stored (company_context.docs), and checked again at most every
 *   CHECK_MS, before content is written (contextFor) or the page is opened: one request when nothing changed. When
 *   GitHub can't be reached, the stored files are used and the error is shown.
 * - Writing (the page's editor, the starter files, MCP's write_company_context): owners' changes are committed to the
 *   branch, or opened as a pull request when the project chose that; a branch GitHub won't let the app push to
 *   (protected) gets a pull request instead. Members' changes are always pull requests, for an owner to merge.
 */

const CHECK_MS = 5 * 60_000;

/** What the module needs of a repository (lib/github.ts Repo); the seam lets tests use a fake one. */
export interface ContextRepo {
  defaultBranch(): Promise<string>;
  head(branch: string): Promise<{ sha: string; tree: string }>;
  tree(sha: string): Promise<{ files: Array<{ path: string; sha: string; size: number }>; truncated: boolean }>;
  blob(sha: string): Promise<string>;
  commitTo(branch: string, message: string, changes: Array<{ path: string; content: string | null }>): Promise<string>;
  commit(base: { sha: string; tree: string }, branch: string, message: string, changes: Array<{ path: string; content: string | null }>): Promise<string>;
  openPr(p: { title: string; body: string; head: string; base: string }, draft?: boolean): Promise<{ number: number; url: string }>;
  putFile(path: string, content: string, message: string): Promise<void>;
}
export const seam: { openRepo: (installationId: number, repo: string) => Promise<ContextRepo>; listRepos: (installationId: number) => Promise<Array<{ fullName: string }>> } = {
  openRepo: (id, repo) => Repo.open(id, repo),
  listRepos: (id) => listRepos(id),
};

interface Row {
  project_id: string;
  repo: string;
  branch: string | null;
  root_path: string | null;
  write_mode: CompanyContextWriteMode;
  read_branch: string | null;
  head_sha: string | null;
  docs: Array<F.ContextDoc & { sha?: string }> | null;
  truncated: boolean;
  synced_at: Date | null;
  checked_at: Date | null;
  error: string | null;
  updated_by: string | null;
  updated_at: Date;
}

const getRow = async (pid: string) => (await query<Row>('SELECT * FROM company_context WHERE project_id = $1', [pid]))[0] ?? null;

// ---------------------------------------------------------------- the GitHub Agent's app

export const NOT_READY = 'Company context is read and written through the GitHub Agent’s GitHub App. Set up the GitHub Agent for this project first: on the GitHub Agent page (Agents, Configuration), create the app and install it on your GitHub account.';

async function githubStatus(pid: string): Promise<CompanyContextGithub & { installationId: number | null }> {
  const [agentOn, app, [fs]] = await Promise.all([
    fixAgentEnabled(), appRow(),
    query<{ installation_id: string | null; account: string | null }>('SELECT installation_id, account FROM fix_settings WHERE project_id = $1', [pid]),
  ]);
  return { agentOn, appReady: !!app, installed: !!fs?.installation_id, account: fs?.account ?? null, installationId: fs?.installation_id ? Number(fs.installation_id) : null };
}

async function requireInstallation(pid: string): Promise<number> {
  const g = await githubStatus(pid);
  if (!g.agentOn || !g.appReady || !g.installationId) throw new HttpError(409, NOT_READY);
  return g.installationId;
}

// ---------------------------------------------------------------- reading

const hidden = (rel: string) => rel.split('/').some((p) => p.startsWith('.') || p === 'node_modules');

/** Reads the Markdown files under the folder, parses them, and keeps at most MAX_STORED_CHARS of their text. */
async function readDocs(repo: ContextRepo, treeSha: string, root: string | null): Promise<{ docs: Row['docs'] & object; truncated: boolean }> {
  const t = await repo.tree(treeSha);
  const prefix = root ?? '';
  const md = t.files
    .filter((f) => f.path.startsWith(prefix) && /\.md$/i.test(f.path))
    .map((f) => ({ ...f, rel: f.path.slice(prefix.length) }))
    .filter((f) => !hidden(f.rel) && f.rel.toLowerCase() !== F.README.toLowerCase())
    .sort((a, b) => a.rel.localeCompare(b.rel));
  let truncated = t.truncated || md.length > F.MAX_FILES;
  const files = md.slice(0, F.MAX_FILES);
  const texts = new Map<string, string>();
  const small = files.filter((f) => f.size <= F.MAX_FILE_BYTES);
  for (let i = 0; i < small.length; i += 8) {
    await Promise.all(small.slice(i, i + 8).map(async (f) => { texts.set(f.path, await repo.blob(f.sha)); }));
  }
  let total = 0;
  const docs = files.map((f) => {
    const text = texts.get(f.path);
    if (text === undefined) {
      const d = F.parseDoc(f.path, f.rel, '');
      return { ...d, sha: f.sha, empty: true, issues: [`Over ${F.MAX_FILE_BYTES / 1024} KB, so WGO doesn’t read it: split it into smaller files`] };
    }
    const d = { ...F.parseDoc(f.path, f.rel, text), sha: f.sha };
    if (total + d.body.length > F.MAX_STORED_CHARS) {
      d.body = d.body.slice(0, Math.max(0, F.MAX_STORED_CHARS - total));
      d.truncated = truncated = true;
    }
    total += d.body.length;
    return d;
  });
  return { docs, truncated };
}

/**
 * The stored files, read again from GitHub when the branch moved. Asks GitHub at most every CHECK_MS unless `force`.
 * Never throws for GitHub: the error is saved and the stored files stay.
 */
export async function sync(pid: string, force = false, now = Date.now()): Promise<Row | null> {
  const row = await getRow(pid);
  if (!row) return null;
  if (!force && row.checked_at && now - row.checked_at.getTime() < CHECK_MS) return row;
  try {
    const repo = await seam.openRepo(await requireInstallation(pid), row.repo);
    const branch = row.branch ?? (await repo.defaultBranch());
    let head: { sha: string; tree: string };
    try {
      head = await repo.head(branch);
    } catch (err) {
      // an empty repository has no branch at all: nothing to read, and the starter files can make the first commit
      if (!(err instanceof GithubError) || err.ghStatus !== 404) throw err;
      if (row.branch) throw new HttpError(400, `The repository ${row.repo} has no branch ${row.branch}`);
      await execute(`UPDATE company_context SET read_branch = $2, head_sha = NULL, docs = '[]'::jsonb, truncated = false, synced_at = now(), checked_at = now(), error = NULL WHERE project_id = $1`, [pid, branch]);
      return getRow(pid);
    }
    if (head.sha === row.head_sha && row.read_branch === branch && row.docs) {
      await execute('UPDATE company_context SET checked_at = now(), error = NULL WHERE project_id = $1', [pid]);
      return { ...row, checked_at: new Date(now), error: null };
    }
    const { docs, truncated } = await readDocs(repo, head.tree, row.root_path);
    await query(
      `UPDATE company_context SET read_branch = $2, head_sha = $3, docs = $4::jsonb, truncated = $5, synced_at = now(), checked_at = now(), error = NULL WHERE project_id = $1`,
      [pid, branch, head.sha, JSON.stringify(docs), truncated],
    );
    return getRow(pid);
  } catch (err) {
    const msg = err instanceof HttpError ? err.message : 'Couldn’t read the repository from GitHub. Try again';
    if (!(err instanceof HttpError)) console.warn('company context sync', pid, (err as Error).message);
    await execute('UPDATE company_context SET checked_at = now(), error = $2 WHERE project_id = $1', [pid, msg]);
    return { ...row, checked_at: new Date(now), error: msg };
  }
}

// ---------------------------------------------------------------- the page

const RECOMMENDED: Array<{ rel: string; kind: CompanyContextKind; why: string }> = [
  { rel: 'company.md', kind: 'company', why: 'Who you are: every piece of content starts from it' },
  { rel: 'positioning.md', kind: 'positioning', why: 'What content should get across, and what sets you apart' },
  { rel: 'claims.md', kind: 'claims', why: 'The facts and numbers content may use. Without them, models leave numbers out' },
  { rel: 'brand/voice.md', kind: 'voice', why: 'How you sound' },
  { rel: 'brand/visual.md', kind: 'visual', why: 'Colours and fonts for the pictures WGO makes' },
  { rel: 'glossary.md', kind: 'glossary', why: 'Your names and spellings' },
  { rel: 'audiences/', kind: 'audience', why: 'Who content speaks to: one file per audience' },
  { rel: 'products/', kind: 'product', why: 'What you offer: one file per product or service, with its pages' },
];

export async function getState(project: Project, refresh = false, now = Date.now()): Promise<CompanyContextState> {
  const pid = project.id;
  const [{ installationId: _, ...github }, stored] = await Promise.all([githubStatus(pid), getRow(pid)]);
  const row = stored ? await sync(pid, refresh, now) : null;
  const day = F.today(now);
  const docs = row?.docs ?? [];
  const order = new Map(F.KINDS.map((k, i) => [k, i]));
  const files = docs.map((d) => F.toFile(d, day)).sort((a, b) => (order.get(a.kind)! - order.get(b.kind)!) || a.rel.localeCompare(b.rel));
  const has = (rel: string) => (rel.endsWith('/') ? docs.some((d) => d.rel.startsWith(rel) && d.status === 'active') : docs.some((d) => d.rel.toLowerCase() === rel));
  const branch = row?.read_branch ?? row?.branch ?? null;
  return {
    canManage: project.role === 'owner',
    github,
    source: row ? { repo: row.repo, branch: row.branch, rootPath: row.root_path, writeMode: row.write_mode, updatedBy: row.updated_by, updatedAt: row.updated_at.toISOString() } : null,
    sync: row ? {
      branch, sha: row.head_sha, syncedAt: row.synced_at?.toISOString() ?? null, checkedAt: row.checked_at?.toISOString() ?? null, error: row.error, truncated: row.truncated,
    } : null,
    files,
    missing: row?.synced_at ? RECOMMENDED.filter((r) => !has(r.rel)) : [],
    brand: F.brandStyle(docs, now),
    repoUrl: row ? `https://github.com/${row.repo}${branch ? `/tree/${encodeURIComponent(branch)}${row.root_path ? `/${row.root_path.replace(/\/$/, '')}` : ''}` : ''}` : null,
    guide: F.FORMAT_GUIDE,
  };
}

/** PATCH (owners): the repository, branch, folder and write mode; {repo: null} forgets the repository (nothing changes on GitHub). */
export async function saveSource(project: Project, email: string, body: Record<string, unknown>): Promise<CompanyContextState> {
  const pid = project.id;
  if (body.repo === null) {
    await execute('DELETE FROM company_context WHERE project_id = $1', [pid]);
    return getState(project);
  }
  const inst = await requireInstallation(pid);
  const cur = await getRow(pid);
  let repo = cur?.repo ?? '';
  if (body.repo !== undefined) {
    const want = typeof body.repo === 'string' ? body.repo.trim() : '';
    if (!REPO_RE.test(want)) throw new HttpError(400, 'Pick a repository (owner/name)');
    const found = (await seam.listRepos(inst)).find((r) => r.fullName.toLowerCase() === want.toLowerCase());
    if (!found) throw new HttpError(400, `The GitHub App can’t see ${want}. Give it access to the repository on GitHub (GitHub Agent page, “Change which repositories it can see”), then pick it again`);
    repo = found.fullName;
  }
  if (!repo) throw new HttpError(400, 'Pick a repository');
  let branch = cur?.branch ?? null;
  if (body.branch !== undefined) {
    if (body.branch !== null && typeof body.branch !== 'string') throw new HttpError(400, 'Not a branch name');
    branch = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : null;
    if (branch && !validBranch(branch)) throw new HttpError(400, `${branch} is not a branch name`);
  }
  const rootPath = body.rootPath !== undefined ? normalizeRootPath(body.rootPath) : cur?.root_path ?? null;
  let writeMode: CompanyContextWriteMode = cur?.write_mode ?? 'commit';
  if (body.writeMode !== undefined) {
    if (body.writeMode !== 'commit' && body.writeMode !== 'pr') throw new HttpError(400, 'writeMode is commit or pr');
    writeMode = body.writeMode;
  }
  const moved = !cur || cur.repo !== repo || cur.branch !== branch || cur.root_path !== rootPath;
  await query(
    `INSERT INTO company_context (project_id, repo, branch, root_path, write_mode, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (project_id) DO UPDATE SET repo = EXCLUDED.repo, branch = EXCLUDED.branch, root_path = EXCLUDED.root_path,
       write_mode = EXCLUDED.write_mode, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
    [pid, repo, branch, rootPath, writeMode, email],
  );
  if (moved) {
    await execute('UPDATE company_context SET read_branch = NULL, head_sha = NULL, docs = NULL, truncated = false, synced_at = NULL, checked_at = NULL, error = NULL WHERE project_id = $1', [pid]);
  }
  return getState(project, moved);
}

async function configured(pid: string): Promise<{ row: Row; inst: number }> {
  const inst = await requireInstallation(pid);
  const row = await getRow(pid);
  if (!row) throw new HttpError(409, 'Choose the repository for the company context first (Company context page)');
  return { row, inst };
}

const SEG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
/** A file's path in the context's folder: Markdown, up to 4 levels, no hidden or parent folders. */
export function validRel(v: unknown): string {
  const s = typeof v === 'string' ? v.trim().replace(/\\/g, '/').replace(/^\.?\/+/, '') : '';
  const parts = s.split('/');
  if (!s || s.length > 200 || parts.length > 4 || parts.some((p) => !SEG.test(p) || p.includes('..'))) {
    throw new HttpError(400, 'path is a file in the company context, like products/pro-plan.md: letters, digits, dots, dashes and underscores, at most 4 levels');
  }
  if (!/\.md$/i.test(s)) throw new HttpError(400, 'Company context files are Markdown: the path ends in .md');
  if (s.toLowerCase() === F.README.toLowerCase()) throw new HttpError(400, 'README.md isn’t read as context: give the file another name');
  return s;
}

/** GET file?path (members): the file as it is in the repository, comments and frontmatter included. */
export async function readFile(pid: string, relRaw: unknown): Promise<CompanyContextFileContent> {
  const rel = validRel(relRaw);
  const { inst } = await configured(pid);
  const row = (await sync(pid))!;
  const doc = row.docs?.find((d) => d.rel.toLowerCase() === rel.toLowerCase());
  if (!doc?.sha) throw new HttpError(404, `There is no ${rel} in the company context${row.error ? ` (${row.error})` : ''}`);
  const repo = await seam.openRepo(inst, row.repo);
  return { path: doc.path, rel: doc.rel, content: await repo.blob(doc.sha), url: fileUrl(row, doc.path) };
}

const fileUrl = (row: Row, path: string) => `https://github.com/${row.repo}/blob/${encodeURIComponent(row.read_branch ?? row.branch ?? 'main')}/${path.split('/').map(encodeURIComponent).join('/')}`;
const MAX_MESSAGE = 200;

function validMessage(v: unknown, fallback: string): string {
  if (v == null || v === '') return fallback;
  if (typeof v !== 'string') throw new HttpError(400, 'message is text');
  const m = v.replace(/\s+/g, ' ').trim();
  if (m.length > MAX_MESSAGE) throw new HttpError(400, `The commit message is at most ${MAX_MESSAGE} characters`);
  return m || fallback;
}

export type Via = 'dashboard' | 'assistant';

/**
 * Commits the changes to the branch (owners, write mode commit) or opens a pull request with them. A branch the app
 * may not push to directly gets a pull request; one that moved meanwhile is tried once more.
 */
async function land(project: Project, row: Row, inst: number, message: string, changes: Array<{ path: string; content: string }>, via: Via): Promise<CompanyContextWriteResult> {
  const pid = project.id;
  const repo = await seam.openRepo(inst, row.repo);
  const branch = row.read_branch ?? row.branch ?? (await repo.defaultBranch());
  const owner = project.role === 'owner';
  let reason: string | null = owner ? null : 'Changes from project members are proposed as pull requests, for an owner to merge';
  const paths = changes.map((c) => c.path);
  const done = async (r: Omit<CompanyContextWriteResult, 'state' | 'paths'>): Promise<CompanyContextWriteResult> => ({ ...r, paths, state: await getState(project, true) });
  if (owner && row.write_mode === 'commit') {
    for (let attempt = 0; ; attempt++) {
      try {
        const sha = await repo.commitTo(branch, message, changes);
        return done({ mode: 'commit', commitSha: sha, url: `https://github.com/${row.repo}/commit/${sha}`, prNumber: null, reason: null });
      } catch (err) {
        if (!(err instanceof GithubError) || ![403, 409, 422].includes(err.ghStatus)) throw err;
        if (/fast.?forward/i.test(err.message) && attempt === 0) continue;
        reason = `GitHub didn’t let WGO commit to ${branch} directly (${err.message.replace(/^GitHub \d+: /, '')}), so it’s a pull request instead`;
        break;
      }
    }
  }
  const base = await repo.head(branch);
  const slug = (paths[0]?.split('/').pop() ?? 'context').replace(/\.md$/i, '').replace(/[^A-Za-z0-9-]+/g, '-').slice(0, 40) || 'context';
  const head = `wgo-context/${slug}-${randomBytes(3).toString('hex')}`;
  const sha = await repo.commit(base, head, message, changes);
  const who = via === 'assistant' ? 'an AI assistant, through WGO’s MCP server, for a project ' : 'a project ';
  const body = [
    `Proposed in WGO by ${who}${owner ? 'owner' : 'member'} of ${project.name}.`,
    '',
    `Files: ${paths.map((p) => `\`${p}\``).join(', ')}`,
    '',
    'WGO uses the company context on the branch it reads, so the change applies once this is merged.',
  ].join('\n');
  const pr = await repo.openPr({ title: message, body, head, base: branch }, false);
  return done({ mode: 'pr', commitSha: sha, url: pr.url, prNumber: pr.number, reason });
}

/** PUT file (members; their changes are pull requests): one file, replaced or appended to. */
export async function writeFile(project: Project, body: Partial<CompanyContextWriteInput>, via: Via = 'dashboard'): Promise<CompanyContextWriteResult> {
  const rel = validRel(body.path);
  if (typeof body.content !== 'string') throw new HttpError(400, 'content is the file’s Markdown');
  if (Buffer.byteLength(body.content) > F.MAX_FILE_BYTES) throw new HttpError(400, `A file is at most ${F.MAX_FILE_BYTES / 1024} KB: split it`);
  const { row: cur, inst } = await configured(project.id);
  const row = (await sync(project.id, true))!;
  if (row.error) throw new HttpError(409, row.error);
  if (!row.head_sha) throw new HttpError(409, cur.branch ? `The branch ${cur.branch} has no commits yet` : 'The repository is empty: add the starter files first, they make its first commit');
  const path = `${row.root_path ?? ''}${rel}`;
  const existing = row.docs?.find((d) => d.path.toLowerCase() === path.toLowerCase());
  let text = body.content.replace(/\r\n?/g, '\n');
  if (body.append && existing?.sha) {
    const repo = await seam.openRepo(inst, row.repo);
    text = `${(await repo.blob(existing.sha)).trimEnd()}\n\n${text.trim()}`;
    if (Buffer.byteLength(text) > F.MAX_FILE_BYTES) throw new HttpError(400, `${rel} would be over ${F.MAX_FILE_BYTES / 1024} KB: split it`);
  }
  if (!text.trim()) throw new HttpError(400, 'The file would be empty');
  if (!text.endsWith('\n')) text += '\n';
  const message = validMessage(body.message, `${existing ? (body.append ? 'Add to' : 'Update') : 'Add'} ${rel}`);
  return land(project, row, inst, message, [{ path: existing?.path ?? path, content: text }], via);
}

/** What WGO already knows, to fill the starter files in with. */
async function prefill(pid: string): Promise<F.Prefill> {
  const [[ai], [out], [site]] = await Promise.all([
    query<{ brand: string | null; description: string | null; segments: string | null; competitors: Array<{ name: string }> | null; markets: string[] | null; languages: string[] | null }>(
      'SELECT brand, description, segments, competitors, markets, languages FROM ai_search_settings WHERE project_id = $1', [pid]).catch(() => []),
    query<{ tone: string | null }>('SELECT tone FROM outreach_settings WHERE project_id = $1', [pid]).catch(() => []),
    import('../siteReviews').then((m) => m.siteOrigin(pid)).then((origin) => [{ origin }], () => [{ origin: null }]),
  ]);
  return {
    brand: ai?.brand ?? null, description: ai?.description ?? null, segments: ai?.segments ?? null,
    competitors: (ai?.competitors ?? []).map((c) => c?.name).filter((n): n is string => typeof n === 'string' && !!n.trim()),
    tone: out?.tone ?? null, origin: site?.origin ?? null, markets: ai?.markets ?? [], languages: ai?.languages ?? [],
  };
}

/** POST starter (owners): the recommended files that aren't there yet, filled in with what WGO knows. An empty repository gets its first commit. */
export async function addStarter(project: Project): Promise<CompanyContextWriteResult> {
  const pid = project.id;
  let { row, inst } = await configured(pid);
  row = (await sync(pid, true))!;
  if (row.error) throw new HttpError(409, row.error);
  const repo = await seam.openRepo(inst, row.repo);
  const root = row.root_path ?? '';
  const files = F.starterFiles(await prefill(pid)).map((f) => ({ ...f, path: `${root}${f.rel}` }));
  if (!row.head_sha) {
    // an empty repository: the contents API makes the first commit (the README), then the rest go the usual way
    const readme = files.find((f) => f.rel === F.README)!;
    await repo.putFile(readme.path, readme.content, 'Start the company context');
    row = (await sync(pid, true))!;
    if (row.error || !row.head_sha) throw new HttpError(502, row.error ?? 'GitHub didn’t make the first commit. Try again');
  }
  const head = await repo.head(row.read_branch!);
  const there = new Set((await repo.tree(head.tree)).files.map((f) => f.path.toLowerCase()));
  const dirs = new Set([...there].map((p) => p.slice(root.length)).filter((p) => p.includes('/')).map((p) => p.split('/')[0]));
  // a folder with files already (products/, audiences/, ...) needs no example
  const add = files.filter((f) => !there.has(f.path.toLowerCase()) && !(f.rel.includes('/') && f.rel.split('/')[0] !== 'brand' && dirs.has(f.rel.split('/')[0])));
  if (!add.length) throw new HttpError(409, 'Every starter file is there already');
  return land(project, row, inst, 'Add company context starter files', add.map(({ path, content }) => ({ path, content })), 'dashboard');
}

// ---------------------------------------------------------------- for the prompts

export interface PromptContext {
  block: string; // '' when there's none
  files: string[]; // the files in it
  competitorNames: string[]; // competitor files' titles: never in content
  voice: string[]; // the tone of voice files in it (brand/voice.md)
  style: ReturnType<typeof F.brandStyle>;
}
const NONE: PromptContext = { block: '', files: [], competitorNames: [], voice: [], style: null };

/** The company context a prompt gets, for its purpose and focus; NONE when the project has none or it can't be read. */
export async function contextFor(pid: string, purpose: F.Purpose, focus: F.Focus = {}, now = Date.now()): Promise<PromptContext> {
  try {
    const row = await sync(pid, false, now);
    if (!row?.docs?.length) return NONE;
    const sel = F.select(row.docs, purpose, focus, now);
    return {
      block: F.render(sel), files: sel.docs.map((d) => d.rel), competitorNames: sel.competitorNames,
      voice: sel.docs.filter((d) => d.kind === 'voice').map((d) => d.rel), style: F.brandStyle(row.docs, now),
    };
  } catch (err) {
    console.warn('company context', pid, (err as Error).message);
    return NONE;
  }
}

const VOICE_EXCERPT = 1200;
/** The tone of voice files in use (brand/voice.md), for outreach's settings; null when the project has none. */
export async function voiceFor(pid: string, now = Date.now()): Promise<{ files: Array<{ rel: string; title: string }>; excerpt: string } | null> {
  try {
    const row = await sync(pid, false, now);
    const day = F.today(now);
    const docs = (row?.docs ?? []).filter((d) => d.kind === 'voice' && F.usable(d, day)).sort((a, b) => a.rel.localeCompare(b.rel));
    if (!docs.length) return null;
    const text = docs.map((d) => d.body.trim()).join('\n\n');
    return { files: docs.map((d) => ({ rel: d.rel, title: d.title })), excerpt: text.length > VOICE_EXCERPT ? `${text.slice(0, VOICE_EXCERPT).trimEnd()}…` : text };
  } catch (err) {
    console.warn('company context voice', pid, (err as Error).message);
    return null;
  }
}

/** brand/visual.md's colours and fonts, for the pictures outreach makes; null without them. */
export async function brandStyleFor(pid: string, now = Date.now()): Promise<PromptContext['style']> {
  try {
    const row = await sync(pid, false, now);
    return row?.docs ? F.brandStyle(row.docs, now) : null;
  } catch {
    return null;
  }
}

/** For MCP: the index of the files (with the guide), or the bundle a piece of content about `about` would get. */
export async function overview(pid: string, about?: { text?: string; paths?: string[] }, now = Date.now()) {
  const row = await sync(pid, false, now);
  if (!row) return null;
  const day = F.today(now);
  const files = (row.docs ?? []).map((d) => F.toFile(d, day));
  if (about && (about.text?.trim() || about.paths?.length)) {
    const sel = F.select(row.docs ?? [], 'write', { text: about.text ? [about.text] : [], paths: about.paths }, now);
    return { repo: row.repo, branch: row.read_branch, error: row.error, files: sel.docs.map((d) => d.rel), context: F.render(sel) || 'Nothing in the company context is filled in yet.' };
  }
  return { repo: row.repo, branch: row.read_branch, rootPath: row.root_path, writeMode: row.write_mode, error: row.error, syncedAt: row.synced_at?.toISOString() ?? null, files, guide: F.FORMAT_GUIDE };
}
