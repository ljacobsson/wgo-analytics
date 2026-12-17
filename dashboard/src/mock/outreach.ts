import type { BufferChannel, BufferConnection, OutreachAngle, OutreachBatch, OutreachBrief, OutreachImage, OutreachImageRequest, OutreachPageInfo, OutreachPerformance, OutreachPost, OutreachPostsState, OutreachSettings, OutreachSetup, OutreachTopicSource } from '../api/contract';
import { mockContextVoice } from './companyContext';

/**
 * Outreach in mock mode: the demo project starts unconnected (?mock_outreach_connected: connected to "Acme Social").
 * Any key of 8+ characters is accepted except one containing "bad", which Buffer refuses. The account has two
 * organizations; the first has four channels, one locked by the Buffer plan and one disconnected. Unconnected, owners
 * pick networks; posts are written for them ("network:<service>") and sent to the chosen channel on their network.
 */
const KEY = 'wgo.mock.outreach';
const DAY = 86400e3;

export class OutreachMockError extends Error { constructor(public status: number, m: string) { super(m); } }

interface State {
  conns: Record<string, BufferConnection>; settings: Record<string, OutreachSettings>; batches?: Record<string, OutreachBatch>; posts?: Record<string, OutreachPost[]>; built?: Record<string, OutreachBatch>;
  images?: Record<string, string>; // image key -> data URL
  pending?: Record<string, { spec: OutreachImageRequest; at: number }>; // post id -> the image being made
}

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

const defaults = (): OutreachSettings => ({ postMode: 'draft', channelIds: [], networks: [], auto: 'off', perWeek: 3, language: null, images: 'auto', tone: null, toneSource: 'own', updatedBy: null, updatedAt: null });

function load(email: string): State {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? '') as State;
    if (s?.conns) return s;
  } catch { /* first visit */ }
  const s: State = { conns: {}, settings: {} };
  if (new URLSearchParams(location.search).has('mock_outreach_connected')) {
    s.conns.prj_demo = conn(email, '9f3c', 'org_acme', new Date(Date.now() - 5 * DAY).toISOString());
    s.settings.prj_demo = { postMode: 'draft', channelIds: ['ch_li'], networks: [], auto: 'off', perWeek: 3, language: null, images: 'auto', tone: null, toneSource: 'own', updatedBy: email, updatedAt: new Date(Date.now() - 5 * DAY).toISOString() };
  }
  return s;
}
const save = (s: State) => localStorage.setItem(KEY, JSON.stringify(s));
const conn = (email: string, hint: string, org: string, at = new Date().toISOString()): BufferConnection => ({
  keyHint: hint, accountEmail: 'social@acme.test', accountName: 'Acme Social', organizations: ORGS, organizationId: org,
  connectedBy: email, connectedAt: at, checkedAt: at, error: null, channelsAt: at,
});

export function outreachApi(method: string, pid: string, rest: string[], url: URL, body: unknown, email: string, owner: boolean): unknown {
  const s = load(email);
  const settings = (): OutreachSettings => ({ ...defaults(), ...s.settings[pid] });
  const setup = (): OutreachSetup => ({
    canManage: owner, connection: s.conns[pid] ?? null, settings: settings(),
    keyUrl: 'https://publish.buffer.com/settings/api', connectUrl: 'https://publish.buffer.com/channels/connect', contextVoice: mockContextVoice(pid),
  });
  const [what] = rest;
  if (!what && method === 'GET') return setup();
  if (what === 'channels' && method === 'GET') {
    const c = s.conns[pid];
    if (!c && url.searchParams.get('refresh') !== '1') return chosenRows(null, settings()).map((r) => ({ ...r, selected: true }));
    if (!c) throw new OutreachMockError(409, 'Buffer isn’t connected: a project owner connects it on the Outreach page');
    if (url.searchParams.get('refresh') === '1') { c.checkedAt = c.channelsAt = new Date().toISOString(); save(s); }
    const chosen = new Set(settings().channelIds);
    return (CHANNELS[c.organizationId ?? ''] ?? []).map((r) => ({ ...r, selected: chosen.has(r.id) }));
  }
  if (what === 'pages' && method === 'GET') return { pages: PAGES(), origin: 'https://acme.example', days: 28 };
  if ((what === 'angles' || what === 'compose') && method === 'POST') return startBuilt(s, pid, what, body, email, settings(), s.conns[pid] ?? null);
  if (what === 'batches' && method === 'GET') return builtBatch(s, pid, rest[1]);
  if (what === 'performance' && method === 'GET') return performanceMock(s, pid, email);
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
    if ('tone' in b) {
      const t = typeof b.tone === 'string' ? b.tone.trim() : b.tone == null ? '' : null;
      if (t === null) throw new OutreachMockError(400, 'tone is text, or null for none');
      if (t.length > 600) throw new OutreachMockError(400, 'The tone of voice is at most 600 characters');
      next.tone = t || null;
    }
    if ('toneSource' in b) {
      if (b.toneSource !== 'own' && b.toneSource !== 'context') throw new OutreachMockError(400, 'toneSource is own or context');
      next.toneSource = b.toneSource;
    }
    if ('networks' in b) {
      const ns = b.networks as string[];
      if (!Array.isArray(ns) || ns.some((n) => !LIMITS[n])) throw new OutreachMockError(400, `networks is a list of ${Object.keys(LIMITS).join(', ')}`);
      next.networks = [...new Set(ns)];
    }
    if ('images' in b) {
      if (b.images !== 'auto' && b.images !== 'off') throw new OutreachMockError(400, 'images is auto or off');
      next.images = b.images;
    }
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
const LIMITS: Record<string, { max: number; fixed?: number; label: string; noLink?: boolean; needsImage?: boolean }> = {
  twitter: { max: 280, fixed: 23, label: 'X' }, bluesky: { max: 300, label: 'Bluesky' }, threads: { max: 500, label: 'Threads' },
  mastodon: { max: 500, fixed: 23, label: 'Mastodon' }, linkedin: { max: 3000, label: 'LinkedIn' }, facebook: { max: 2000, label: 'Facebook' },
  googlebusiness: { max: 1500, label: 'Google Business Profile' }, instagram: { max: 2200, label: 'Instagram', noLink: true, needsImage: true },
};
/** The chosen channels outreach writes for; unconnected, the chosen networks stand in for them. */
const chosenRows = (c: BufferConnection | null, settings: OutreachSettings): Row[] => (c
  ? (CHANNELS[c.organizationId ?? ''] ?? []).filter((r) => settings.channelIds.includes(r.id) && LIMITS[r.service] && !r.locked && !r.disconnected)
  : settings.networks.filter((n) => LIMITS[n]).map((n) => ({
    id: 'network:' + n, name: LIMITS[n].label, displayName: null, service: n, descriptor: null, avatar: null, externalLink: null, disconnected: false, locked: false, queuePaused: false,
  })));
const mockLink = (service: string, path: string) => (LIMITS[service]?.noLink ? null : `https://acme.example${path}?utm_source=${service}&utm_medium=social&utm_campaign=wgo-outreach`);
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
  const chosen = chosenRows(c, settings);
  // a batch finishes WRITE_MS after it started
  const b = batches[pid];
  if (b && b.status === 'queued' && Date.now() - Date.parse(b.createdAt) > WRITE_MS) {
    const now = new Date().toISOString();
    const findings = FINDINGS.filter((f) => !list.some((p) => p.finding?.id === f.id));
    let n = 0;
    for (const f of findings) {
      const sid = 'sg_' + Math.random().toString(36).slice(2, 10);
      const spec: OutreachImageRequest | null = settings.images === 'off' ? null : f.source === 'google_ads'
        ? { kind: 'screenshot', focus: '', alt: `The ${f.path} page on acme.example` }
        : { kind: 'card', headline: f.angle, subline: f.title, alt: `A card reading “${f.angle}” next to the ${f.path} page` };
      for (const r of chosen) {
        const t = f.text[r.service] ?? f.text.linkedin;
        const link = mockLink(r.service, f.path);
        const post: OutreachPost = {
          id: 'op_' + Math.random().toString(36).slice(2, 10), suggestionId: sid, batchId: b.id, finding: { id: f.id, title: f.title, path: f.path, source: f.source },
          angle: f.angle, rationale: f.rationale, channelId: r.id, channelName: r.displayName ?? r.name, service: r.service, text: t, link,
          linkLength: linkLen(r.service, link), maxLength: LIMITS[r.service].max, status: 'open', error: null, bufferPostId: null, sentAs: null, sentBy: null, sentAt: null,
          editedBy: null, createdAt: now, image: null, imageStatus: null, imageError: null,
        };
        list.push(post);
        if (spec) startImage(s, post, spec);
        n++;
      }
    }
    batches[pid] = { ...b, status: 'done', posts: n, dropped: 1, dropReasons: [{ reason: 'Too long for X: at most 255 characters besides the link', count: 1 }], costUsd: 0.06, finishedAt: now };
    save(s);
  }
  finishImages(s, list);
  const [id, action] = rest;
  const left = FINDINGS.filter((f) => !list.some((p) => p.finding?.id === f.id));
  const findingsLeft = left.length;
  if (!id && method === 'GET') {
    const latest = batches[pid] ? { ...batches[pid], status: batches[pid].status === 'queued' && Date.now() - Date.parse(batches[pid].createdAt) > 800 ? 'running' as const : batches[pid].status } : null;
    const state: OutreachPostsState = { latest, posts: [...list].reverse(), findings: findingsLeft, sources: sourcesLeft(left), channels: chosen.length, model: 'Claude Sonnet 5.5', estimateUsd: 0.18 };
    return state;
  }
  if (id === 'suggest' && method === 'POST') {
    if (!chosen.length) throw new OutreachMockError(409, 'Choose at least one channel outreach writes for in Settings, or, before Buffer is connected, the networks to write for');
    if (b && (b.status === 'queued' || b.status === 'running')) throw new OutreachMockError(409, 'Posts are being written already');
    if (!findingsLeft) throw new OutreachMockError(409, 'Nothing to write about right now');
    batches[pid] = { id: 'ob_' + Date.now(), kind: 'findings', brief: null, angles: null, status: 'queued', trigger: 'manual', requestedBy: email, model: 'Claude Sonnet 5.5', findings: findingsLeft, posts: 0, dropped: 0, dropReasons: [], costUsd: null, error: null, createdAt: new Date().toISOString(), finishedAt: null };
    save(s);
    return batches[pid];
  }
  if (action === 'image' && method === 'GET') {
    const p = list.find((x) => x.id === id);
    const data = p?.image && s.images?.[p.image.key];
    if (!data) throw new OutreachMockError(404, 'That post has no image');
    return { image: data };
  }
  if (!owner) throw new OutreachMockError(403, 'Only project owners can do that');
  const p = list.find((x) => x.id === id);
  if (!p) throw new OutreachMockError(404, 'Post not found');
  if (p.status !== 'open') throw new OutreachMockError(409, `That post was ${p.status} already`);
  const bb = (body ?? {}) as { text?: string; alt?: string };
  if (action === 'image') {
    if (method === 'POST') {
      if (p.imageStatus === 'rendering') throw new OutreachMockError(409, 'An image is being made for that post already');
      const r = (body ?? {}) as OutreachImageRequest;
      if (r.kind !== 'card' && r.kind !== 'screenshot' && r.kind !== 'drawing') throw new OutreachMockError(400, 'kind is card, screenshot or drawing');
      if (r.kind === 'card' && (r.headline ?? '').trim().length < 3) throw new OutreachMockError(400, 'A card needs a headline (3 to 70 characters, no links)');
      if (r.kind === 'drawing' && (r.ask ?? '').trim().length < 3) throw new OutreachMockError(400, 'Say what to draw (3 to 400 characters, no links)');
      startImage(s, p, { ...r, alt: r.alt || p.image?.alt || `An image about ${p.link ? new URL(p.link).pathname : 'the site'}` });
    } else if (method === 'PUT') {
      const r = (body ?? {}) as { data?: string; alt?: string };
      const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,/.exec(r.data ?? '');
      if (!m) throw new OutreachMockError(400, 'That isn’t a PNG, JPEG, GIF or WebP image');
      const dims = pngSize(r.data!);
      setImage(s, p, { key: newKey(), kind: 'upload', mime: m[1], width: dims?.[0] ?? null, height: dims?.[1] ?? null, alt: (r.alt ?? p.image?.alt ?? '').slice(0, 250), headline: null, subline: null, focus: null, ask: null, source: null }, r.data!);
      Object.assign(p, { imageStatus: null, imageError: null });
    } else if (method === 'DELETE') {
      setImage(s, p, null, null);
      Object.assign(p, { imageStatus: null, imageError: null });
      delete s.pending?.[p.id];
    } else throw new OutreachMockError(405, 'Method not allowed');
    save(s);
    return p;
  }
  if (!action && method === 'PATCH' && 'alt' in bb && !('text' in bb)) {
    if (!p.image) throw new OutreachMockError(409, 'That post has no image');
    const alt = (bb.alt ?? '').trim();
    if (!alt) throw new OutreachMockError(400, 'The alt text is empty');
    p.image = { ...p.image, alt: alt.slice(0, 250) };
  } else if (!action && method === 'PATCH') {
    const text = (bb.text ?? '').trim();
    if (!text) throw new OutreachMockError(400, 'The post is empty');
    if ([...text].length + p.linkLength > p.maxLength) throw new OutreachMockError(400, `Too long: at most ${p.maxLength - p.linkLength} characters besides the link`);
    Object.assign(p, { text, editedBy: email });
  } else if (action === 'send' && method === 'POST') {
    if (p.imageStatus === 'rendering') throw new OutreachMockError(409, 'The image is still being made: send the post when it’s done');
    if (!c) throw new OutreachMockError(409, 'Connect Buffer to send posts (Outreach page, Settings). Until then they wait here for review');
    if (p.channelId.startsWith('network:')) {
      const same = chosen.filter((r) => r.service === p.service);
      const asked = (body as { channelId?: string } | null)?.channelId;
      const to = asked ? same.find((r) => r.id === asked) : same.length === 1 ? same[0] : undefined;
      if (asked && !to) throw new OutreachMockError(400, `That isn’t a ${LIMITS[p.service]?.label ?? p.service} channel chosen for outreach`);
      if (!same.length) throw new OutreachMockError(409, `Choose a channel on ${LIMITS[p.service]?.label ?? p.service} in Settings to send this post to`);
      if (!to) throw new OutreachMockError(409, `More than one ${LIMITS[p.service]?.label ?? p.service} channel is chosen: pick the one to send it to`);
      Object.assign(p, { channelId: to.id, channelName: to.displayName ?? to.name });
    }
    if (!settings.channelIds.includes(p.channelId)) throw new OutreachMockError(409, 'That channel isn’t chosen for outreach any more (Settings)');
    if (LIMITS[p.service]?.needsImage && !p.image) throw new OutreachMockError(409, `${LIMITS[p.service].label} takes no posts without a picture: add one (a card, a screenshot, a drawing or your own) first`);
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
  if (!Array.isArray(b.paths) || !b.paths.length || b.paths.length > 5) throw new OutreachMockError(400, 'Pick 1 to 5 pages');
  const chosen = chosenRows(c, settings);
  const ids = b.channelIds?.length ? chosen.filter((r) => b.channelIds!.includes(r.id)).map((r) => r.id) : chosen.map((r) => r.id);
  if (!ids.length) throw new OutreachMockError(409, 'Choose at least one channel outreach writes for in Settings');
  if (kind === 'compose' && !b.angle && !b.notes?.trim()) throw new OutreachMockError(400, 'Pick an angle, or write notes for the posts');
  const batch: OutreachBatch = {
    id: 'ob_' + Date.now(), kind, status: 'queued', trigger: 'manual', requestedBy: email, model: 'Claude Sonnet 5.5', findings: 0, posts: 0, dropped: 0, dropReasons: [], costUsd: null, error: null,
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
      const images = s.settings[pid]?.images !== 'off';
      let n = 0;
      for (const chId of brief.channelIds) {
        const r = Object.values(CHANNELS).flat().find((x) => x.id === chId) ?? chosenRows(null, { ...defaults(), networks: [chId.slice('network:'.length)] })[0];
        const hook = brief.angle?.hook ?? brief.notes.split('\n')[0];
        const text = r.service === 'twitter'
          ? `${hook} Our ${name} make it easy.`.slice(0, 230)
          : `${hook}\n\nOur ${name} are made for exactly this: warm light where you need it, built to last. Have a look at the range and find the one that fits your home.`;
        const link = mockLink(r.service, first);
        const post: OutreachPost = {
          id: 'op_' + Math.random().toString(36).slice(2, 10), suggestionId: sid, batchId: b.id, finding: null, angle, rationale: `Written in the post builder for ${titleOf(first)}.`,
          channelId: r.id, channelName: r.displayName ?? r.name, service: r.service, text, link, linkLength: linkLen(r.service, link), maxLength: LIMITS[r.service].max,
          status: 'open', error: null, bufferPostId: null, sentAs: null, sentBy: null, sentAt: null, editedBy: null, createdAt: new Date().toISOString(),
          image: null, imageStatus: null, imageError: null,
        };
        list.push(post);
        if (images) {
          startImage(s, post, /\b(draw|drawing|diagram|illustrat)/i.test(brief.notes)
            ? { kind: 'drawing', alt: `A drawing for ${titleOf(first)}` }
            : { kind: 'card', headline: (brief.angle?.title ?? titleOf(first)).slice(0, 70), subline: titleOf(first), alt: `A card about ${titleOf(first)}` });
        }
        n++;
      }
      Object.assign(b, { status: 'done', posts: n, costUsd: 0.04, finishedAt: new Date().toISOString() });
      (s.batches ??= {})[pid] = b;
    }
    save(s);
  } else if (b.status === 'queued' && Date.now() - Date.parse(b.createdAt) > 600) return { ...b, status: 'running' };
  return b;
}

// ---------------------------------------------------------------- images

const RENDER_MS = 2500;
const newKey = () => 'mock/' + Math.random().toString(36).slice(2, 12);
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const svgUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

/** Lines of at most n characters. */
function wrap(t: string, n: number): string[] {
  const out: string[] = [];
  for (const w of t.split(/\s+/)) {
    if (out.length && (out.at(-1)! + ' ' + w).length <= n) out[out.length - 1] += ' ' + w;
    else out.push(w);
  }
  return out;
}

/** A stand-in for the page: header, a hero with a heading, and a grid of lamps. */
function pageSvg(x: number, y: number, w: number, path: string, focus: string): string {
  const h = Math.round(w * 0.62), s = w / 640;
  const cells = [0, 1, 2].map((i) => `<rect x="${x + (24 + i * 200) * s}" y="${y + 250 * s}" width="${184 * s}" height="${120 * s}" rx="${8 * s}" fill="#f3e9dc"/><circle cx="${x + (116 + i * 200) * s}" cy="${y + 300 * s}" r="${26 * s}" fill="#e7b75f"/>`).join('');
  return `<g><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${10 * s}" fill="#fffdf9" stroke="#e6dccf"/>
    <rect x="${x}" y="${y}" width="${w}" height="${28 * s}" rx="${10 * s}" fill="#efe7dc"/><circle cx="${x + 18 * s}" cy="${y + 14 * s}" r="${5 * s}" fill="#d9cbb8"/><circle cx="${x + 34 * s}" cy="${y + 14 * s}" r="${5 * s}" fill="#d9cbb8"/>
    <text x="${x + 60 * s}" y="${y + 19 * s}" font-size="${12 * s}" fill="#8a7d6c" font-family="ui-sans-serif, system-ui">acme.example${esc(path)}</text>
    <text x="${x + 24 * s}" y="${y + 80 * s}" font-size="${15 * s}" font-weight="700" fill="#2b241c" font-family="Georgia, serif">Acme</text>
    <text x="${x + 24 * s}" y="${y + 150 * s}" font-size="${30 * s}" font-weight="700" fill="#2b241c" font-family="Georgia, serif">${esc((focus || 'Warm light for every room').slice(0, 34))}</text>
    <rect x="${x + 24 * s}" y="${y + 172 * s}" width="${300 * s}" height="${10 * s}" rx="${5 * s}" fill="#e6dccf"/><rect x="${x + 24 * s}" y="${y + 192 * s}" width="${240 * s}" height="${10 * s}" rx="${5 * s}" fill="#e6dccf"/>
    ${cells}</g>`;
}

function cardSvg(headline: string, subline: string, path: string): string {
  const lines = wrap(headline, 18).slice(0, 4), size = headline.length > 40 ? 52 : 64;
  const sub = wrap(subline, 34).slice(0, 2);
  return svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fbf6ef"/><stop offset="1" stop-color="#f1e4d1"/></linearGradient></defs>
    <rect width="1200" height="675" fill="url(#g)"/><circle cx="1080" cy="80" r="220" fill="#c8862e" opacity=".12"/>
    <text x="72" y="96" font-size="26" font-weight="700" fill="#2b241c" font-family="Georgia, serif">Acme</text>
    ${lines.map((l, i) => `<text x="72" y="${210 + i * size * 1.1}" font-size="${size}" font-weight="700" fill="#2b241c" font-family="Georgia, serif">${esc(l)}</text>`).join('')}
    ${sub.map((l, i) => `<text x="72" y="${232 + lines.length * size * 1.1 + i * 34}" font-size="26" fill="#6b5e4e" font-family="ui-sans-serif, system-ui">${esc(l)}</text>`).join('')}
    ${pageSvg(660, 160, 500, path, '')}
    <rect x="72" y="595" width="56" height="6" rx="3" fill="#c8862e"/><text x="146" y="604" font-size="22" fill="#6b5e4e" font-family="ui-sans-serif, system-ui">acme.example</text></svg>`);
}

const screenshotSvg = (path: string, focus: string) =>
  svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675"><rect width="1200" height="675" fill="#fffdf9"/>${pageSvg(0, 0, 1200, path, focus)}</svg>`);

/** A stand-in drawing: three steps, labelled with the first words of what was asked for. */
function drawingSvg(ask: string): string {
  const words = ask.replace(/[^\p{L}\p{N}\s-]/gu, '').split(/\s+/).filter((w) => w.length > 2).slice(0, 6);
  const labels = [words.slice(0, 2), words.slice(2, 4), words.slice(4, 6)].map((w, i) => w.join(' ') || ['Ask', 'Make', 'Share'][i]);
  const box = (x: number, n: number, label: string, last: boolean) =>
    `<rect x="${x}" y="190" width="280" height="250" rx="24" fill="${last ? '#f6e7cf' : '#fffdf9'}" stroke="${last ? '#c8862e' : '#e6dccf'}" stroke-width="3"/>`
    + `<circle cx="${x + 140}" cy="275" r="44" fill="#c8862e"/><text x="${x + 140}" y="288" text-anchor="middle" font-size="36" font-weight="700" fill="#fffdf9" font-family="Georgia, serif">${n}</text>`
    + `<text x="${x + 140}" y="385" text-anchor="middle" font-size="28" fill="#2b241c" font-family="ui-sans-serif, system-ui">${esc(label.slice(0, 18))}</text>`;
  const arrow = (x: number) => `<line x1="${x}" y1="315" x2="${x + 70}" y2="315" stroke="#c8862e" stroke-width="6"/><path d="M${x + 70},300 L${x + 90},315 L${x + 70},330 z" fill="#c8862e"/>`;
  return svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675"><rect width="1200" height="675" fill="#fbf6ef"/>
    <text x="600" y="110" text-anchor="middle" font-size="48" font-weight="700" fill="#2b241c" font-family="Georgia, serif">${esc(ask.slice(0, 38))}</text>
    ${box(80, 1, labels[0], false)}${arrow(368)}${box(460, 2, labels[1], false)}${arrow(748)}${box(840, 3, labels[2], true)}
    <rect x="72" y="615" width="56" height="6" rx="3" fill="#c8862e"/><text x="146" y="624" font-size="22" fill="#6b5e4e" font-family="ui-sans-serif, system-ui">acme.example</text></svg>`);
}

function setImage(s: State, p: OutreachPost, image: OutreachImage | null, data: string | null) {
  const old = p.image?.key;
  p.image = image;
  if (image && data) (s.images ??= {})[image.key] = data;
  if (old && old !== image?.key && !Object.values(s.posts ?? {}).flat().some((x) => x.image?.key === old)) delete s.images?.[old];
}

function startImage(s: State, p: OutreachPost, spec: OutreachImageRequest) {
  (s.pending ??= {})[p.id] = { spec, at: Date.now() };
  Object.assign(p, { imageStatus: 'rendering', imageError: null });
}

/** Images asked for RENDER_MS ago are done; posts of one idea asked for together share one. */
function finishImages(s: State, list: OutreachPost[]) {
  const made = new Map<string, OutreachImage>();
  for (const p of list) {
    p.image ??= null; p.imageStatus ??= null; p.imageError ??= null; // posts saved before images
    const job = s.pending?.[p.id];
    if (!job || Date.now() - job.at < RENDER_MS) continue;
    delete s.pending![p.id];
    const path = p.link ? new URL(p.link).pathname : '/';
    if (job.spec.kind === 'screenshot' && /broken/i.test(job.spec.focus ?? '')) {
      Object.assign(p, { imageStatus: 'failed', imageError: `Couldn’t picture ${path}: the page has no heading “${job.spec.focus}”` });
      continue;
    }
    const id = `${p.suggestionId}|${JSON.stringify(job.spec)}`;
    let img = made.get(id);
    if (!img) {
      const sp = job.spec;
      img = { key: newKey(), kind: sp.kind, mime: 'image/svg+xml', width: 1800, height: 1013, alt: sp.kind === 'drawing' && sp.ask ? `A drawing: ${sp.ask}` : sp.alt ?? '',
        headline: sp.headline?.trim() || null, subline: sp.subline?.trim() || null, focus: sp.focus?.trim() || null, ask: sp.ask?.trim() || null, source: null };
      (s.images ??= {})[img.key] = sp.kind === 'card' ? cardSvg(img.headline ?? '', img.subline ?? '', path)
        : sp.kind === 'drawing' ? drawingSvg(sp.ask || p.angle) : screenshotSvg(path, img.focus ?? '');
      made.set(id, img);
    }
    setImage(s, p, img, null);
    Object.assign(p, { imageStatus: null, imageError: null });
  }
  save(s);
}

/** Width and height of an uploaded PNG (from its header); others aren't measured in mock mode. */
function pngSize(data: string): [number, number] | null {
  try {
    const b = atob(data.slice(data.indexOf(',') + 1, data.indexOf(',') + 1 + 44));
    if (!b.startsWith('\x89PNG')) return null;
    const n = (i: number) => (b.charCodeAt(i) << 24 | b.charCodeAt(i + 1) << 16 | b.charCodeAt(i + 2) << 8 | b.charCodeAt(i + 3)) >>> 0;
    return [n(16), n(20)];
  } catch { return null; }
}

// ---------------------------------------------------------------- how sent posts did

const MOCK_GOALS = [{ id: 'g_newsletter', name: 'Newsletter signup' }, { id: 'g_purchase', name: 'Purchase' }];
/** A number from 0 to n-1 that stays the same for a post. */
const spread = (id: string, n: number) => [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % n;

/** The mock's sent posts, plus a few sent earlier, with visits and goals made up from their ids. */
function performanceMock(s: State, pid: string, email: string): OutreachPerformance {
  const sent = ((s.posts ??= {})[pid] ?? []).filter((p) => p.status === 'sent');
  const earlier: OutreachPost[] = FINDINGS.slice(0, 3).flatMap((f, i) => (['linkedin', 'twitter'] as const).map((service, j) => {
    const at = new Date(Date.now() - (3 + i * 9 + j) * DAY).toISOString();
    const link = mockLink(service, f.path);
    return {
      id: `op_earlier_${i}_${service}`, suggestionId: `sg_earlier_${i}`, batchId: 'b_earlier', finding: { id: f.id, title: f.title, path: f.path, source: f.source },
      angle: f.angle, rationale: f.rationale, channelId: service === 'linkedin' ? 'ch_li' : 'ch_x', channelName: service === 'linkedin' ? 'Acme Home' : 'acmehome',
      service, text: f.text[service] ?? f.text.linkedin, link, linkLength: linkLen(service, link), maxLength: LIMITS[service].max, status: 'sent', error: null,
      bufferPostId: `bp_earlier_${i}_${j}`, sentAs: 'queue', sentBy: email, sentAt: at, editedBy: null, createdAt: at, image: null, imageStatus: null, imageError: null,
    } satisfies OutreachPost;
  }));
  const posts = [...sent, ...earlier].sort((a, b) => Date.parse(b.sentAt!) - Date.parse(a.sentAt!));
  return {
    goals: MOCK_GOALS.length,
    posts: posts.map((post, i) => {
      const visits = post.link ? (post.id.startsWith('op_earlier') ? 4 + spread(post.id, 60) : spread(post.id, 6)) : 0;
      return {
        post, visits, bounced: Math.round(visits * (0.3 + spread(post.id + 'b', 40) / 100)),
        goals: MOCK_GOALS.map((g, k) => ({ ...g, sessions: Math.floor(visits * (k ? 0.04 : 0.12) * (spread(post.id + g.id, 10) / 5)) })),
        matched: !post.link ? null : i % 4 === 3 ? 'page' : 'link',
      };
    }),
  };
}
