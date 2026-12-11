import type { BufferChannel, BufferConnection, OutreachAngle, OutreachBatch, OutreachBrief, OutreachPageInfo, OutreachPost, OutreachPostsState, OutreachSettings, OutreachSetup, OutreachTopicSource } from '../api/contract';

/**
 * Outreach in mock mode: the demo project starts unconnected (?mock_outreach_connected: connected to "Acme Social").
 * Any key of 8+ characters is accepted except one containing "bad", which Buffer refuses. The account has two
 * organizations; the first has four channels, one locked by the Buffer plan and one disconnected.
 */
const KEY = 'wgo.mock.outreach';
const DAY = 86400e3;

export class OutreachMockError extends Error { constructor(public status: number, m: string) { super(m); } }

interface State { conns: Record<string, BufferConnection>; settings: Record<string, OutreachSettings>; batches?: Record<string, OutreachBatch>; posts?: Record<string, OutreachPost[]>; built?: Record<string, OutreachBatch> }

const ORGS = [{ id: 'org_acme', name: 'Acme' }, { id: 'org_labs', name: 'Acme Labs' }];
type Row = Omit<BufferChannel, 'selected'>;
const ch = (id: string, service: string, name: string, displayName: string, descriptor: string, extra: Partial<Row> = {}): Row =>
  ({ id, name, displayName, service, descriptor, avatar: null, externalLink: null, disconnected: false, locked: false, queuePaused: false, ...extra });
const CHANNELS: Record<string, Row[]> = {
  org_acme: [
    ch('ch_li', 'linkedin', 'acme-lamps', 'Acme Lamps', 'LinkedIn Page', { externalLink: 'https://www.linkedin.com/company/acme-lamps' }),
    ch('ch_x', 'twitter', 'acmelamps', 'Acme', 'X Profile'),
    ch('ch_bs', 'bluesky', 'acme.bsky.social', 'Acme', 'Bluesky Profile', { locked: true }),
    ch('ch_ig', 'instagram', 'acme.home', 'Acme Home', 'Instagram Business', { disconnected: true }),
  ],
  org_labs: [ch('ch_th', 'threads', 'acmelabs', 'Acme Labs', 'Threads Profile')],
};

const defaults = (): OutreachSettings => ({ postMode: 'draft', channelIds: [], auto: 'off', perWeek: 3, language: null, updatedBy: null, updatedAt: null });

function load(email: string): State {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? '') as State;
    if (s?.conns) return s;
  } catch { /* first visit */ }
  const s: State = { conns: {}, settings: {} };
  if (new URLSearchParams(location.search).has('mock_outreach_connected')) {
    s.conns.prj_demo = conn(email, '9f3c', 'org_acme', new Date(Date.now() - 5 * DAY).toISOString());
    s.settings.prj_demo = { postMode: 'draft', channelIds: ['ch_li'], auto: 'off', perWeek: 3, language: null, updatedBy: email, updatedAt: new Date(Date.now() - 5 * DAY).toISOString() };
  }
  return s;
}
const save = (s: State) => localStorage.setItem(KEY, JSON.stringify(s));
const conn = (email: string, hint: string, org: string, at = new Date().toISOString()): BufferConnection => ({
  keyHint: hint, accountEmail: 'social@acme.test', accountName: 'Acme Social', organizations: ORGS, organizationId: org,
  connectedBy: email, connectedAt: at, checkedAt: at, error: null,
});

export function outreachApi(method: string, pid: string, rest: string[], url: URL, body: unknown, email: string, owner: boolean): unknown {
  const s = load(email);
  const settings = () => s.settings[pid] ?? defaults();
  const setup = (): OutreachSetup => ({
    canManage: owner, connection: s.conns[pid] ?? null, settings: settings(),
    keyUrl: 'https://publish.buffer.com/settings/api', connectUrl: 'https://publish.buffer.com/channels/connect',
  });
  const [what] = rest;
  if (!what && method === 'GET') return setup();
  if (what === 'channels' && method === 'GET') {
    const c = s.conns[pid];
    if (!c) throw new OutreachMockError(409, 'Buffer isn’t connected: a project owner connects it on the Outreach page');
    if (url.searchParams.get('refresh') === '1') { c.checkedAt = new Date().toISOString(); save(s); }
    const chosen = new Set(settings().channelIds);
    return (CHANNELS[c.organizationId ?? ''] ?? []).map((r) => ({ ...r, selected: chosen.has(r.id) }));
  }
  if (what === 'pages' && method === 'GET') return { pages: PAGES(), origin: 'https://acme.example', days: 28 };
  if ((what === 'angles' || what === 'compose') && method === 'POST') return startBuilt(s, pid, what, body, email, settings(), s.conns[pid] ?? null);
  if (what === 'batches' && method === 'GET') return builtBatch(s, pid, rest[1]);
  if (what === 'posts') return postsApi(s, method, pid, rest.slice(1), body, email, owner, settings(), s.conns[pid] ?? null);
  if (!owner) throw new OutreachMockError(403, 'Only project owners can do that');
  const b = (body ?? {}) as Record<string, unknown>;
  if (what === 'buffer' && method === 'PUT') {
    const key = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
    if (!key) throw new OutreachMockError(400, 'Paste a Buffer API key');
    if (key.length < 8 || /\s/.test(key)) throw new OutreachMockError(400, 'That doesn’t look like a Buffer API key');
    if (key.includes('bad')) throw new OutreachMockError(400, 'Buffer didn’t accept that API key. Copy it again from Buffer (Settings, API).');
    const prev = s.conns[pid];
    s.conns[pid] = conn(email, key.slice(-4), prev?.organizationId ?? ORGS[0].id);
    save(s);
    return setup();
  }
  if (what === 'buffer' && method === 'DELETE') { delete s.conns[pid]; save(s); return setup(); }
  if (!what && method === 'PATCH') {
    const cur = settings();
    const next = { ...cur, updatedBy: email, updatedAt: new Date().toISOString() };
    if ('auto' in b) {
      if (!['off', 'review', 'buffer'].includes(b.auto as string)) throw new OutreachMockError(400, 'auto is off, review or buffer');
      next.auto = b.auto as OutreachSettings['auto'];
    }
    if ('perWeek' in b) {
      if (!Number.isInteger(b.perWeek) || (b.perWeek as number) < 1 || (b.perWeek as number) > 14) throw new OutreachMockError(400, 'perWeek is a whole number from 1 to 14');
      next.perWeek = b.perWeek as number;
    }
    if ('language' in b) next.language = (b.language as string | null) || null;
    if ('postMode' in b) {
      if (b.postMode !== 'draft' && b.postMode !== 'queue') throw new OutreachMockError(400, 'postMode is draft or queue');
      next.postMode = b.postMode;
    }
    const c = s.conns[pid];
    if ('organizationId' in b) {
      if (!c) throw new OutreachMockError(409, 'Connect Buffer first');
      if (!ORGS.some((o) => o.id === b.organizationId)) throw new OutreachMockError(400, 'That Buffer organization isn’t in the connected account');
      if (b.organizationId !== c.organizationId) { c.organizationId = b.organizationId as string; next.channelIds = []; }
    }
    if ('channelIds' in b) {
      const ids = b.channelIds as string[];
      const known = new Set((CHANNELS[c?.organizationId ?? ''] ?? []).map((r) => r.id));
      if (ids.some((id) => !known.has(id))) throw new OutreachMockError(400, 'One of those channels isn’t in the Buffer organization (any more). Refresh the list.');
      next.channelIds = [...new Set(ids)];
    }
    s.settings[pid] = next;
    save(s);
    return setup();
  }
  throw new OutreachMockError(405, 'Method not allowed');
}

// ---------------------------------------------------------------- suggested posts

const WRITE_MS = 5000;
const LIMITS: Record<string, { max: number; fixed?: number; label: string }> = {
  twitter: { max: 280, fixed: 23, label: 'X' }, bluesky: { max: 300, label: 'Bluesky' }, threads: { max: 500, label: 'Threads' },
  mastodon: { max: 500, fixed: 23, label: 'Mastodon' }, linkedin: { max: 3000, label: 'LinkedIn' }, facebook: { max: 2000, label: 'Facebook' },
  googlebusiness: { max: 1500, label: 'Google Business Profile' },
};
const linkLen = (service: string, link: string | null) => (link ? 2 + (LIMITS[service]?.fixed ?? link.length) : 0);
const FINDINGS: Array<{ id: string; source: OutreachTopicSource; title: string; path: string; angle: string; rationale: string; text: Record<string, string> }> = [
  { id: 'f_cov_lamps', source: 'ai_search', title: 'AI answers about “reading lamps” name Lumina, not Acme Storefront', path: '/lamps/reading',
    angle: 'Choosing a reading lamp', rationale: 'People ask assistants which reading lamp to buy; Acme rarely comes up. A practical tip leads them to the reading lamp page.',
    text: {
      linkedin: 'What makes a good reading lamp? Three things matter more than the design:\n\n1. Warm light around 2700 K, so your eyes don’t tire.\n2. An adjustable arm, so the light lands on the page, not in your eyes.\n3. A dimmer for late evenings.\n\nOur reading lamps tick all three. Here’s how to pick the right one for your chair.',
      twitter: 'A good reading lamp: warm light (~2700 K), an arm you can aim, and a dimmer. Our guide to picking one for your favourite chair:',
      bluesky: 'Three things to look for in a reading lamp: warm light, an adjustable arm and a dimmer. Here’s how ours compare.',
    } as Record<string, string> },
  { id: 'f_type_compare', source: 'ai_search', title: 'Answers cite competitors’ comparison pages; the site has none', path: '/',
    angle: 'Floor lamp or table lamp?', rationale: 'Answers lean on comparison pages. A post that compares lamp types fills the same need.',
    text: {
      linkedin: 'Floor lamp or table lamp for the living room? A floor lamp lights a whole corner and frees up the side table. A table lamp gives softer, lower light for evenings on the sofa.\n\nMost rooms want one of each. We put together the differences, with sizes and prices side by side.',
      twitter: 'Floor lamp or table lamp? Floor lamps light a corner, table lamps make evenings cosy. Most living rooms want one of each:',
      bluesky: 'Floor lamp vs table lamp: which one does your living room need? Probably both, and here’s why.',
    } as Record<string, string> },
  { id: 'search:rising_query:/guides/lighting-a-room', source: 'google_search', title: 'Searches for “how to light a living room” are rising', path: '/guides/lighting-a-room',
    angle: 'Light a room in three layers', rationale: 'Google shows the lighting guide four times as often as a month ago: interest is growing, so a tip from the guide meets it now.',
    text: {
      linkedin: 'A room that feels right at night usually has three layers of light: a ceiling light for the whole room, a floor or table lamp for the corners, and a small lamp where you read or work.\n\nOur guide walks through each layer, with the bulbs that suit them.',
      twitter: 'Living room feels flat at night? Light it in three layers: ceiling, corners, and a lamp where you read. How to do it:',
      bluesky: 'The trick to a cosy living room: three layers of light. Ceiling, corners, and one lamp where you read.',
    } },
  { id: 'ads:paid_converts:4021', source: 'google_ads', title: 'Google Ads campaign “SE | Floor lamps” wins customers on /lamps/floor', path: '/lamps/floor',
    angle: 'One lamp that lights a whole corner', rationale: 'People who arrive from the floor lamp ads buy: the page’s message works, so posts can carry it for free.',
    text: {
      linkedin: 'A dark corner makes a whole room feel smaller. One good floor lamp fixes that: it lights the corner, frees up the side table and turns a chair into a reading spot.\n\nOur floor lamps come in oak, brass and black, all with warm, dimmable light.',
      twitter: 'One floor lamp can make a dark corner the best seat in the room. Oak, brass or black, all dimmable:',
      bluesky: 'A dark corner makes a room feel smaller. One floor lamp fixes it.',
    } },
];
const sourcesLeft = (left: typeof FINDINGS) => ({
  ai_search: left.filter((f) => f.source === 'ai_search').length, google_search: left.filter((f) => f.source === 'google_search').length, google_ads: left.filter((f) => f.source === 'google_ads').length,
});

function postsApi(s: State, method: string, pid: string, rest: string[], body: unknown, email: string, owner: boolean, settings: OutreachSettings, c: BufferConnection | null): unknown {
  const batches = (s.batches ??= {});
  const list = ((s.posts ??= {})[pid] ??= []);
  const chosen = c ? (CHANNELS[c.organizationId ?? ''] ?? []).filter((r) => settings.channelIds.includes(r.id) && LIMITS[r.service] && !r.locked && !r.disconnected) : [];
  // a batch finishes WRITE_MS after it started
  const b = batches[pid];
  if (b && b.status === 'queued' && Date.now() - Date.parse(b.createdAt) > WRITE_MS) {
    const now = new Date().toISOString();
    const findings = FINDINGS.filter((f) => !list.some((p) => p.finding?.id === f.id));
    let n = 0;
    for (const f of findings) {
      const sid = 'sg_' + Math.random().toString(36).slice(2, 10);
      for (const r of chosen) {
        const t = f.text[r.service] ?? f.text.linkedin;
        const link = `https://acme.example${f.path}?utm_source=${r.service}&utm_medium=social&utm_campaign=wgo-outreach`;
        list.push({
          id: 'op_' + Math.random().toString(36).slice(2, 10), suggestionId: sid, batchId: b.id, finding: { id: f.id, title: f.title, path: f.path, source: f.source },
          angle: f.angle, rationale: f.rationale, channelId: r.id, channelName: r.displayName ?? r.name, service: r.service, text: t, link,
          linkLength: linkLen(r.service, link), maxLength: LIMITS[r.service].max, status: 'open', error: null, bufferPostId: null, sentAs: null, sentBy: null, sentAt: null,
          editedBy: null, createdAt: now,
        });
        n++;
      }
    }
    batches[pid] = { ...b, status: 'done', posts: n, dropped: 1, costUsd: 0.06, finishedAt: now };
    save(s);
  }
  const [id, action] = rest;
  const left = FINDINGS.filter((f) => !list.some((p) => p.finding?.id === f.id));
  const findingsLeft = left.length;
  if (!id && method === 'GET') {
    const latest = batches[pid] ? { ...batches[pid], status: batches[pid].status === 'queued' && Date.now() - Date.parse(batches[pid].createdAt) > 800 ? 'running' as const : batches[pid].status } : null;
    const state: OutreachPostsState = { latest, posts: [...list].reverse(), findings: findingsLeft, sources: sourcesLeft(left), channels: chosen.length, model: 'Claude Sonnet 5.5', estimateUsd: 0.18 };
    return state;
  }
  if (id === 'suggest' && method === 'POST') {
    if (!c) throw new OutreachMockError(409, 'Connect Buffer first (Outreach page, Settings)');
    if (!chosen.length) throw new OutreachMockError(409, 'Choose at least one channel that takes text posts in Settings');
    if (b && (b.status === 'queued' || b.status === 'running')) throw new OutreachMockError(409, 'Posts are being written already');
    if (!findingsLeft) throw new OutreachMockError(409, 'Nothing to write about right now');
    batches[pid] = { id: 'ob_' + Date.now(), kind: 'findings', brief: null, angles: null, status: 'queued', trigger: 'manual', requestedBy: email, model: 'Claude Sonnet 5.5', findings: findingsLeft, posts: 0, dropped: 0, costUsd: null, error: null, createdAt: new Date().toISOString(), finishedAt: null };
    save(s);
    return batches[pid];
  }
  if (!owner) throw new OutreachMockError(403, 'Only project owners can do that');
  const p = list.find((x) => x.id === id);
  if (!p) throw new OutreachMockError(404, 'Post not found');
  if (p.status !== 'open') throw new OutreachMockError(409, `That post was ${p.status} already`);
  const bb = (body ?? {}) as { text?: string };
  if (!action && method === 'PATCH') {
    const text = (bb.text ?? '').trim();
    if (!text) throw new OutreachMockError(400, 'The post is empty');
    if ([...text].length + p.linkLength > p.maxLength) throw new OutreachMockError(400, `Too long: at most ${p.maxLength - p.linkLength} characters besides the link`);
    Object.assign(p, { text, editedBy: email });
  } else if (action === 'send' && method === 'POST') {
    if (!settings.channelIds.includes(p.channelId)) throw new OutreachMockError(409, 'That channel isn’t chosen for outreach any more (Settings)');
    Object.assign(p, { status: 'sent', bufferPostId: 'bp_' + Date.now(), sentAs: settings.postMode, sentBy: email, sentAt: new Date().toISOString(), error: null });
  } else if (action === 'dismiss' && method === 'POST') {
    Object.assign(p, { status: 'dismissed', sentBy: email });
  } else throw new OutreachMockError(405, 'Method not allowed');
  save(s);
  return p;
}

// ---------------------------------------------------------------- the post builder

const BUILD_MS = 3500;
const wave = (n: number, start: number, end: number, seed: number) =>
  Array.from({ length: n }, (_, i) => Math.max(0, Math.round(start + ((end - start) * i) / (n - 1) + Math.sin(i * 1.7 + seed) * (start + end) * 0.12)));
const PAGE_DEFS: Array<[string, string, number, number, number, number, string[]]> = [
  // path, title, views/day 28 days ago, views/day now, search clicks/day, impressions/day, queries
  ['/', 'Acme Storefront: lamps and furniture', 120, 135, 18, 400, ['acme storefront', 'acme lamps']],
  ['/lamps/reading', 'Reading lamps', 30, 78, 9, 520, ['best reading lamp', 'reading lamp warm light']],
  ['/lamps/floor', 'Floor lamps', 55, 50, 6, 300, ['floor lamp living room']],
  ['/chairs/oak', 'Oak chairs', 40, 22, 2, 140, ['oak dining chair']],
  ['/guides/lighting-a-room', 'How to light a room in layers', 8, 34, 5, 650, ['how to light a living room', 'layered lighting']],
  ['/sale', 'Winter sale', 0, 60, 1, 40, []],
  ['/about', 'About Acme', 12, 11, 0, 0, []],
  ['/delivery', 'Delivery and returns', 25, 24, 1, 60, ['acme returns']],
];
function PAGES(): OutreachPageInfo[] {
  return PAGE_DEFS.map(([path, title, a, b, clicks, impr, queries], i) => {
    const daily = wave(28, a, b, i);
    const views = daily.reduce((x, y) => x + y, 0);
    const viewsPrev = Math.round(a * 28 * (a > b ? 1.1 : 0.85));
    return {
      path, title, url: `https://acme.example${path}`, views, viewsPrev, daily,
      searchClicks: clicks * 28, searchClicksPrev: Math.round(clicks * 28 * (b > a ? 0.7 : 1.15)), impressions: impr * 28, impressionsPrev: Math.round(impr * 28 * 0.9),
      position: impr ? Math.round((4 + i * 1.3) * 10) / 10 : null, topQueries: queries, openFindings: path === '/lamps/reading' ? 1 : 0,
      lastPromotedAt: path === '/' ? new Date(Date.now() - 6 * DAY).toISOString() : null,
    };
  });
}

function startBuilt(s: State, pid: string, kind: 'angles' | 'compose', body: unknown, email: string, settings: OutreachSettings, c: BufferConnection | null): OutreachBatch {
  const b = (body ?? {}) as Partial<OutreachBrief>;
  if (!c) throw new OutreachMockError(409, 'Connect Buffer first (Outreach page, Settings)');
  if (!Array.isArray(b.paths) || !b.paths.length || b.paths.length > 5) throw new OutreachMockError(400, 'Pick 1 to 5 pages');
  const chosen = (CHANNELS[c.organizationId ?? ''] ?? []).filter((r) => settings.channelIds.includes(r.id) && LIMITS[r.service] && !r.locked && !r.disconnected);
  const ids = b.channelIds?.length ? chosen.filter((r) => b.channelIds!.includes(r.id)).map((r) => r.id) : chosen.map((r) => r.id);
  if (!ids.length) throw new OutreachMockError(409, 'Choose at least one channel that takes text posts in Settings');
  if (kind === 'compose' && !b.angle && !b.notes?.trim()) throw new OutreachMockError(400, 'Pick an angle, or write notes for the posts');
  const batch: OutreachBatch = {
    id: 'ob_' + Date.now(), kind, status: 'queued', trigger: 'manual', requestedBy: email, model: 'Claude Sonnet 5.5', findings: 0, posts: 0, dropped: 0, costUsd: null, error: null,
    brief: { paths: b.paths, goal: b.goal ?? 'visits', notes: b.notes ?? '', channelIds: ids, angle: b.angle ?? null, language: b.language === undefined ? settings.language : b.language }, angles: null,
    createdAt: new Date().toISOString(), finishedAt: null,
  };
  (s.built ??= {})[batch.id] = batch;
  if (kind === 'compose') (s.batches ??= {})[pid] = batch;
  save(s);
  return batch;
}

const titleOf = (path: string) => PAGE_DEFS.find((d) => d[0] === path)?.[1] ?? path;
function builtBatch(s: State, pid: string, id: string): OutreachBatch {
  const b = s.built?.[id];
  if (!b) throw new OutreachMockError(404, 'Batch not found');
  if (b.status === 'queued' && Date.now() - Date.parse(b.createdAt) > BUILD_MS) {
    const brief = b.brief!;
    const first = brief.paths[0], name = titleOf(first).toLowerCase();
    if (b.kind === 'angles') {
      const angles: OutreachAngle[] = [
        { id: 'a1', title: 'Ride the momentum', hook: `More people than ever are looking at our ${name}. Here’s why.`, why: `${titleOf(first)} views are well up on the 28 days before: lean into what’s already working.`, paths: [first] },
        { id: 'a2', title: 'Answer the search', hook: `Looking for ${PAGE_DEFS.find((d) => d[0] === first)?.[6][0] ?? name}? Start here.`, why: 'It shows up often in Google Search but few people click: a post can make the promise sharper.', paths: [first] },
        { id: 'a3', title: 'One practical tip', hook: 'One small change makes evenings at home feel twice as cosy.', why: 'A tip from the page is worth reading on its own and earns the click.', paths: brief.paths },
      ];
      if (brief.notes) angles.push({ id: 'a4', title: 'Lead with your news', hook: brief.notes.split(/[.!?]/)[0], why: 'Puts what you wrote in the notes up front.', paths: brief.paths });
      Object.assign(b, { status: 'done', angles, costUsd: 0.02, finishedAt: new Date().toISOString() });
    } else {
      const list = ((s.posts ??= {})[pid] ??= []);
      const angle = brief.angle?.title ?? 'From your notes';
      const sid = 'sg_' + Math.random().toString(36).slice(2, 10);
      let n = 0;
      for (const chId of brief.channelIds) {
        const r = Object.values(CHANNELS).flat().find((x) => x.id === chId)!;
        const hook = brief.angle?.hook ?? brief.notes.split('\n')[0];
        const text = r.service === 'twitter'
          ? `${hook} Our ${name} make it easy.`.slice(0, 230)
          : `${hook}\n\nOur ${name} are made for exactly this: warm light where you need it, built to last. Have a look at the range and find the one that fits your home.`;
        const link = `https://acme.example${first}?utm_source=${r.service}&utm_medium=social&utm_campaign=wgo-outreach`;
        list.push({
          id: 'op_' + Math.random().toString(36).slice(2, 10), suggestionId: sid, batchId: b.id, finding: null, angle, rationale: `Written in the post builder for ${titleOf(first)}.`,
          channelId: r.id, channelName: r.displayName ?? r.name, service: r.service, text, link, linkLength: linkLen(r.service, link), maxLength: LIMITS[r.service].max,
          status: 'open', error: null, bufferPostId: null, sentAs: null, sentBy: null, sentAt: null, editedBy: null, createdAt: new Date().toISOString(),
        });
        n++;
      }
      Object.assign(b, { status: 'done', posts: n, costUsd: 0.04, finishedAt: new Date().toISOString() });
      (s.batches ??= {})[pid] = b;
    }
    save(s);
  } else if (b.status === 'queued' && Date.now() - Date.parse(b.createdAt) > 600) return { ...b, status: 'running' };
  return b;
}
