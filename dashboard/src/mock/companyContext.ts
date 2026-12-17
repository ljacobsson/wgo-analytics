import type { CompanyContextFile, CompanyContextKind, CompanyContextState, CompanyContextWriteInput, CompanyContextWriteResult } from '../api/contract';
import { fixInstalled, githubApp } from './fixes';

/**
 * Company context in mock mode: the GitHub App counts as installed once the GitHub Agent page installed it, choosing a
 * repository fills it with an example context for the demo shop (?mock_ctx_empty: an empty repository), and writes
 * change the files at once (owners) or "open" a pull request (members, or the pull-request mode).
 */

const KEY = 'wgo-mock-company-context';
interface State { repo: string; branch: string | null; rootPath: string | null; writeMode: 'commit' | 'pr'; files: Record<string, string>; sha: number; prs: number; updatedBy: string; updatedAt: string }
const load = (pid: string): State | null => { try { return JSON.parse(localStorage.getItem(`${KEY}:${pid}`) ?? 'null') as State | null; } catch { return null; } };
const shaOf = (n: number) => `${((n * 2654435761) >>> 0).toString(16).padStart(8, '0')}c41d07be3a6584c10e7a9`.slice(0, 40);
const save = (pid: string, s: State | null) => (s ? localStorage.setItem(`${KEY}:${pid}`, JSON.stringify(s)) : localStorage.removeItem(`${KEY}:${pid}`));

export class ContextMockError extends Error { constructor(public status: number, m: string) { super(m); } }

const DEMO: Record<string, string> = {
  'company.md': `---
summary: Who Acme Storefront is
---
# Acme Storefront

## In one sentence

Acme sells durable, repairable kitchen tools online to home cooks in the Nordics.

## Facts

- Founded 2019 in Gothenburg, 14 people
- Ships to Sweden, Norway, Denmark and Finland
`,
  'positioning.md': `---
summary: Buy once, cook for decades
---
# Positioning

## Category

Premium kitchen tools for home cooks.

## Differentiators

- Every product is repairable, with spare parts for 10 years (see claims.md)
- Tested in real home kitchens, not labs
`,
  'claims.md': `---
summary: Facts content may use, and what never to say
---
# Claims

## Approved

- 10-year spare-parts promise on every knife and pan (the warranty page)
- 4.8 out of 5 from 3,100 reviews on Trustpilot (November 2026)

## Never say

- "the cheapest"
- "dishwasher safe" about wooden handles
`,
  'brand/voice.md': `---
summary: Warm, plain, a little nerdy about cooking
---
# Tone of voice

Warm and plain-spoken, like a friend who cooks a lot. We say "you", never "customers". One exclamation mark at most.
`,
  'brand/visual.md': `---
summary: Colours and fonts
colors:
  primary: "#c2410c"
  background: "#fffaf5"
  text: "#1c1917"
fonts:
  heading: Fraunces
  body: Inter
---
# Visual identity

Warm photos of food being made, hands in frame, daylight. Never stock photos of chefs.
`,
  'glossary.md': `# Glossary

<!-- Product names and words to avoid go here. -->
`,
  'products/chef-knife.md': `---
summary: The 21 cm chef's knife, our best seller
pages: [/products/chef-knife, /knives/*]
keywords: [knife, knives, sharpening]
---
# Chef's knife

Forged steel, 21 cm, with a replaceable handle. 1,295 kr.
`,
  'audiences/home-cooks.md': `---
summary: People who cook most days and are tired of replacing cheap tools
keywords: [home cook, everyday cooking]
---
# Home cooks

They cook five evenings a week and want tools that last.
`,
  'campaigns/christmas.md': `---
summary: Gift sets with free engraving
starts: 2026-12-01
ends: 2026-12-23
pages: [/gifts]
---
# Christmas gift sets

Free engraving on every gift set ordered before 20 December.
`,
};

const KINDS: CompanyContextKind[] = ['company', 'positioning', 'claims', 'glossary', 'voice', 'visual', 'brand', 'audience', 'product', 'competitor', 'campaign', 'note', 'other'];
function kindOf(rel: string): CompanyContextKind {
  const [dir, name = ''] = rel.includes('/') ? rel.split('/') : ['', rel];
  if (!dir) return ({ 'company.md': 'company', 'positioning.md': 'positioning', 'claims.md': 'claims', 'glossary.md': 'glossary' } as Record<string, CompanyContextKind>)[rel] ?? 'other';
  if (dir === 'brand') return /voice/.test(name) ? 'voice' : /visual/.test(name) ? 'visual' : 'brand';
  return ({ audiences: 'audience', products: 'product', competitors: 'competitor', campaigns: 'campaign', notes: 'note' } as Record<string, CompanyContextKind>)[dir] ?? 'other';
}
function fileOf(rel: string, text: string, root: string): CompanyContextFile {
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  const get = (k: string) => fm?.[1].match(new RegExp(`^${k}:\\s*(.+)$`, 'm'))?.[1].trim().replace(/^["']|["']$/g, '') ?? null;
  const list = (k: string) => (get(k)?.replace(/^\[|\]$/g, '').split(',').map((x) => x.trim()).filter(Boolean)) ?? [];
  const body = text.slice(fm?.[0].length ?? 0).replace(/<!--[\s\S]*?-->/g, '').trim();
  const kind = kindOf(rel);
  const empty = body.split('\n').filter((l) => l.trim() && !/^#{1,6}\s/.test(l)).join('').trim().length < 12;
  const status = (get('status') as CompanyContextFile['status'] | null) ?? 'active';
  const starts = get('starts'), ends = get('ends');
  const day = new Date().toISOString().slice(0, 10);
  return {
    path: `${root}${rel}`, rel, kind, title: get('title') ?? body.match(/^#\s+(.+)$/m)?.[1] ?? rel, summary: get('summary'), pages: list('pages'), keywords: list('keywords'),
    always: ['company', 'positioning', 'claims', 'glossary', 'voice', 'brand'].includes(kind), starts, ends, status, empty,
    used: !empty && status === 'active' && (!starts || starts <= day) && (!ends || ends >= day), chars: body.length, truncated: false, issues: [],
  };
}

/** For outreach's settings: the voice files in use, like the backend's voiceFor. */
export function mockContextVoice(pid: string): { files: Array<{ rel: string; title: string }>; excerpt: string } | null {
  const s = load(pid);
  if (!s) return null;
  const voice = Object.entries(s.files).filter(([rel]) => kindOf(rel) === 'voice').map(([rel, text]) => ({ text, f: fileOf(rel, text, '') })).filter((x) => x.f.used).sort((a, b) => a.f.rel.localeCompare(b.f.rel));
  if (!voice.length) return null;
  const text = voice.map((x) => x.text.replace(/^---\n[\s\S]*?\n---\n?/, '').replace(/<!--[\s\S]*?-->/g, '').trim()).join('\n\n');
  return { files: voice.map((x) => ({ rel: x.f.rel, title: x.f.title })), excerpt: text.length > 1200 ? `${text.slice(0, 1200).trimEnd()}…` : text };
}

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

const GUIDE = `Company context is a folder of Markdown files in a GitHub repository. WGO reads it before it writes posts, suggests AI search questions, reviews the site or has the GitHub Agent change site copy, and takes what's relevant into account.

Files (all optional): company.md, positioning.md, claims.md, glossary.md, brand/voice.md, brand/visual.md, brand/*.md, audiences/<name>.md, products/<name>.md, competitors/<name>.md, campaigns/<name>.md, notes/<YYYY-MM-DD>-<topic>.md.

Frontmatter (optional): title, summary, pages, keywords, always, starts, ends, status (draft or archived). HTML comments are notes for people and are never shown to a model.`;

function state(pid: string, owner: boolean, email: string, admin: boolean): CompanyContextState {
  const s = load(pid);
  const app = githubApp(email, admin);
  const installed = fixInstalled(pid);
  const root = s?.rootPath ?? '';
  const files = s ? Object.entries(s.files).filter(([p]) => p !== 'README.md').map(([p, t]) => fileOf(p, t, root)).sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.rel.localeCompare(b.rel)) : [];
  const has = (rel: string) => (rel.endsWith('/') ? files.some((f) => f.rel.startsWith(rel) && f.status === 'active') : files.some((f) => f.rel === rel));
  const visual = s?.files['brand/visual.md'];
  const tok = (k: string) => visual?.match(new RegExp(`^\\s+${k}:\\s*"?([^"\\n]+)"?$`, 'm'))?.[1];
  const brand = visual ? { accent: tok('primary'), bg: tok('background'), text: tok('text'), headingFont: tok('heading'), bodyFont: tok('body') } : null;
  return {
    canManage: owner,
    github: { agentOn: app.enabled, appReady: !!app.app, installed, account: installed ? 'acme' : null },
    source: s ? { repo: s.repo, branch: s.branch, rootPath: s.rootPath, writeMode: s.writeMode, updatedBy: s.updatedBy, updatedAt: s.updatedAt } : null,
    sync: s ? { branch: s.branch ?? 'main', sha: s.sha ? shaOf(s.sha) : null, syncedAt: new Date(Date.now() - 90_000).toISOString(), checkedAt: new Date().toISOString(), error: null, truncated: false } : null,
    files,
    missing: s ? RECOMMENDED.filter((r) => !has(r.rel)) : [],
    brand: brand && Object.values(brand).some(Boolean) ? brand : null,
    repoUrl: s ? `https://github.com/${s.repo}/tree/${s.branch ?? 'main'}${s.rootPath ? `/${s.rootPath.replace(/\/$/, '')}` : ''}` : null,
    guide: GUIDE,
  };
}

function land(pid: string, s: State, owner: boolean, paths: string[], apply: () => void, email: string, admin: boolean): CompanyContextWriteResult {
  if (owner && s.writeMode === 'commit') {
    apply();
    s.sha++;
    save(pid, s);
    return { mode: 'commit', paths, commitSha: shaOf(s.sha), url: `https://github.com/${s.repo}/commit/${s.sha}`, prNumber: null, reason: null, state: state(pid, owner, email, admin) };
  }
  s.prs++;
  save(pid, s);
  return {
    mode: 'pr', paths, commitSha: 'b7e1c2d', url: `https://github.com/${s.repo}/pull/${s.prs}`, prNumber: s.prs,
    reason: owner ? null : 'Changes from project members are proposed as pull requests, for an owner to merge', state: state(pid, owner, email, admin),
  };
}

export function contextApi(method: string, pid: string, parts: string[], url: URL, body: unknown, email: string, owner: boolean, admin: boolean): unknown {
  const what = parts[0];
  const s = load(pid);
  if (!what && method === 'GET') return state(pid, owner, email, admin);
  if (what === 'file' && method === 'GET') {
    const rel = url.searchParams.get('path') ?? '';
    if (!s?.files[rel]) throw new ContextMockError(404, `There is no ${rel} in the company context`);
    return { path: `${s.rootPath ?? ''}${rel}`, rel, content: s.files[rel], url: `https://github.com/${s.repo}/blob/main/${rel}` };
  }
  if (what === 'file' && method === 'PUT') {
    if (!s) throw new ContextMockError(409, 'Choose the repository for the company context first');
    const b = body as CompanyContextWriteInput;
    const rel = (b.path ?? '').trim();
    if (!/^[A-Za-z0-9][\w.-]*(\/[A-Za-z0-9][\w.-]*){0,3}\.md$/.test(rel) || rel.includes('..')) throw new ContextMockError(400, 'path is a file in the company context, like products/pro-plan.md');
    if (rel.toLowerCase() === 'readme.md') throw new ContextMockError(400, 'README.md isn’t read as context: give the file another name');
    const text = b.append && s.files[rel] ? `${s.files[rel].trimEnd()}\n\n${b.content.trim()}\n` : b.content;
    return land(pid, s, owner, [rel], () => { s.files[rel] = text; }, email, admin);
  }
  if (!owner) throw new ContextMockError(403, 'Only project owners can do that');
  if (!what && method === 'PATCH') {
    const b = body as { repo?: string | null; branch?: string | null; rootPath?: string | null; writeMode?: 'commit' | 'pr' };
    if (b.repo === null) { save(pid, null); return state(pid, owner, email, admin); }
    if (!fixInstalled(pid)) throw new ContextMockError(409, 'Set up the GitHub Agent for this project first');
    const repo = b.repo ?? s?.repo;
    if (!repo) throw new ContextMockError(400, 'Pick a repository');
    const empty = new URLSearchParams(location.search).has('mock_ctx_empty');
    const next: State = {
      repo, branch: b.branch !== undefined ? b.branch : s?.branch ?? null, rootPath: b.rootPath !== undefined ? (b.rootPath ? `${b.rootPath.replace(/^\.?\/+|\/+$/g, '')}/` : null) : s?.rootPath ?? null,
      writeMode: b.writeMode ?? s?.writeMode ?? 'commit', files: s && s.repo === repo ? s.files : empty ? {} : { ...DEMO }, sha: s && s.repo === repo ? s.sha : empty ? 0 : 4,
      prs: s?.prs ?? 0, updatedBy: email, updatedAt: new Date().toISOString(),
    };
    save(pid, next);
    return state(pid, owner, email, admin);
  }
  if (what === 'starter' && method === 'POST') {
    if (!s) throw new ContextMockError(409, 'Choose the repository for the company context first');
    const add = ['README.md', 'company.md', 'positioning.md', 'claims.md', 'glossary.md', 'brand/voice.md', 'brand/visual.md', 'audiences/example-customer.md', 'products/example-product.md', 'campaigns/example-campaign.md']
      .filter((r) => !s.files[r] && !(r.includes('/') && r.split('/')[0] !== 'brand' && Object.keys(s.files).some((p) => p.startsWith(`${r.split('/')[0]}/`))));
    if (!add.length) throw new ContextMockError(409, 'Every starter file is there already');
    const template = (r: string) => (r.includes('example') ? `---\nsummary: Copy this file for each one, and rename it.\nstatus: draft\n---\n# Example\n\n<!-- Fill this in. -->\n` : `---\nsummary: \n---\n# ${r.replace(/\.md$/, '').split('/').pop()}\n\n<!-- Guidance for what goes here. -->\n`);
    if (!s.sha) { s.files['README.md'] = '# Company context\n'; s.sha = 1; }
    return land(pid, s, owner, add, () => { for (const r of add) s.files[r] ??= template(r); }, email, admin);
  }
  throw new ContextMockError(405, 'Method not allowed');
}
