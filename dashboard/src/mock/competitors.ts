import type {
  Competitor, CompetitorChange, CompetitorCheck, CompetitorDetail, CompetitorDigest, CompetitorDigestShot, CompetitorImportance, CompetitorItem, CompetitorItemKind, CompetitorPage, CompetitorPageRole,
  CompetitorReport, CompetitorReportSummary, CompetitorSuggestion, CompetitorSuggestionBatch, CompetitorTopic as CompetitorTopicT, CompetitorWatchSettings, CompetitorWatchState,
} from '../api/contract';
import { uuidOf } from './rng';
import { saveTopics, seedDemoTopics, settleCompare, startCompare, topicState, TopicsMockError, type MockComparison } from './competitorTopics';

/**
 * Competitor watch in mock mode. The demo project (Acme, handmade ceramics in Stockholm) watches three competitors with a
 * baseline check three weeks ago and two reports with changes (7 days and 20 hours ago); other projects start empty.
 * A check runs for ~8 s, a suggestions batch for ~5 s (status is computed from the timestamps on read).
 * ?mock_competitors_off shows the "can't run" state.
 */
const KEY = 'wgo.mock.competitors';
const DAY = 86400e3;
const HOUR = 3600e3;
const RUN_MS = 8000;
const SUGGEST_MS = 5000;
const MAX_WATCHED = 10;
const OFF_REASON = 'Competitor watch runs on Site reviews or AI search, and an admin hasn’t turned either on';

export class CompetitorsMockError extends Error { constructor(public status: number, m: string) { super(m); } }

interface Proj {
  settings: CompetitorWatchSettings;
  competitors: Competitor[];
  ledger: Record<string, CompetitorItem[]>; // competitor id -> what their site says now
  reports: CompetitorReport[]; // oldest first
  batch: CompetitorSuggestionBatch | null;
  seq: number;
  topics?: CompetitorTopicT[]; // competitorTopics.ts
  comparisons?: MockComparison[];
}
interface State { projects: Record<string, Proj> }

const iso = (ms: number) => new Date(ms).toISOString();
const r2 = (x: number) => Math.round(x * 100) / 100;
const hostOf = (origin: string) => origin.replace(/^https?:\/\/(www\.)?/, '');

// ---------------------------------------------------------------- the demo's three competitors

type ItemSpec = [key: string, kind: CompetitorItemKind, text: string, quote: string | null, path: string];
const CLAY = uuidOf(7, 1);
const KILN = uuidOf(7, 2);
const GLAZE = uuidOf(7, 3);

const CLAY_ITEMS: ItemSpec[] = [
  ['pos-joy', 'positioning', 'Presents itself as the friendliest ceramics studio in Sweden, for beginners and gift buyers', 'Ceramics for everyday joy', '/'],
  ['pos-local', 'positioning', 'Leans on small-batch production with locally sourced clay', 'Small batches, local clay, no shortcuts', '/about'],
  ['prod-mugs', 'product', 'Stoneware mugs in six glazes, sold singly and in pairs', null, '/shop/mugs'],
  ['prod-bowls', 'product', 'Bowl sets of four in five glaze colours', null, '/shop/bowls'],
  ['prod-workshop', 'product', 'Weekend throwing workshops for beginners: three hours, at most eight people', 'Your first pot in an afternoon', '/workshops'],
  ['prod-subscription', 'product', 'A “Mug of the Month” subscription', 'A new mug in your letterbox every month', '/shop'],
  ['price-workshop', 'pricing', 'Beginner workshop costs SEK 650 per person', 'Beginner workshop – SEK 650', '/workshops'],
  ['price-mug', 'pricing', 'Mugs cost SEK 295 to 445', null, '/shop/mugs'],
  ['offer-ship', 'offer', 'Free shipping on orders over SEK 600', 'Free shipping over 600 kr', '/shipping'],
  ['offer-news', 'offer', '10% off the first order for newsletter sign-ups', 'Join the list, get 10% off', '/'],
  ['claim-hand', 'claim', 'Says every piece is thrown and glazed by hand in Gothenburg', 'Made by hand, in Gothenburg', '/about'],
  ['int-postnord', 'integration', 'Ships via PostNord', null, '/shipping'],
  ['int-klarna', 'integration', 'Takes payment with Klarna and Swish', 'Pay later with Klarna', '/checkout-info'],
  ['cust-rest', 'customer', 'Supplies tableware to Restaurang Hamnen and Café Linné', 'Trusted by restaurants across Västra Götaland', '/b2b'],
  ['news-moss', 'news', 'Announced a spring glaze collection called “Moss”', 'Meet Moss, our spring glaze', '/blog'],
];
const KILN_ITEMS: ItemSpec[] = [
  ['pos-quiet', 'positioning', 'Modern, minimalist ceramics for design-minded homes', 'Quiet objects for loud days', '/'],
  ['pos-collab', 'positioning', 'Sells itself as a brand more than a studio, with collaborations by Scandinavian designers', 'Designed in Malmö with friends', '/about'],
  ['prod-dinner', 'product', 'Dinnerware sets for four and six in matte white and charcoal', null, '/shop'],
  ['prod-vases', 'product', 'Vases and planters from SEK 349', null, '/shop'],
  ['prod-custom', 'product', 'Mugs engraved with a company logo, for businesses', 'Your logo, our clay', '/b2b'],
  ['price-dinner', 'pricing', 'Dinnerware set for four costs SEK 1,890', null, '/shop'],
  ['price-mug', 'pricing', 'Mugs cost SEK 249 to 329', null, '/shop'],
  ['offer-ship', 'offer', 'Free shipping on orders over SEK 500', 'Free shipping over 500 kr', '/shipping'],
  ['offer-return', 'offer', 'Free returns within 30 days', '30 days to change your mind, on us', '/shipping'],
  ['claim-safe', 'claim', 'Says its dinnerware is dishwasher, microwave and oven safe', 'Dishwasher, microwave and oven safe', '/shop'],
  ['int-etsy', 'integration', 'Also sells through an Etsy shop', null, '/'],
  ['int-carriers', 'integration', 'Ships via DHL and PostNord', null, '/shipping'],
  ['cust-hotel', 'customer', 'Supplies Hotel Skansen in Malmö with breakfast dishes', 'Served daily at Hotel Skansen', '/b2b'],
  ['news-popup', 'news', 'Opened a pop-up store in Möllevången', 'Pop-up open until Christmas', '/blog'],
];
const GLAZE_ITEMS: ItemSpec[] = [
  ['pos-colour', 'positioning', 'A glaze-first studio that matches colours to your interior', 'Your home, in your colour', '/'],
  ['prod-tiles', 'product', 'Hand-glazed tiles and tableware in 40 colours', null, '/shop'],
  ['prod-paint', 'product', 'Date-night pottery painting sessions in the studio', 'Paint, sip, take it home', '/workshops'],
  ['prod-diy', 'product', 'Paint-your-own pottery kits to do at home', null, '/shop'],
  ['price-paint', 'pricing', 'Painting session costs SEK 495 per person', null, '/workshops'],
  ['price-diy', 'pricing', 'DIY kit costs SEK 395', null, '/shop'],
  ['offer-student', 'offer', '15% student discount on sessions', 'Students: 15% off, always', '/workshops'],
  ['offer-bundle', 'offer', 'Three mugs for SEK 799', null, '/shop'],
  ['claim-fire', 'claim', 'Fires every piece twice at 1,240 °C for durability', 'Fired twice, built to last', '/about'],
  ['int-insta', 'integration', 'Sells through an Instagram shop', null, '/'],
  ['int-swish', 'integration', 'Takes payment with Swish', null, '/checkout-info'],
  ['cust-cafe', 'customer', 'Made a custom tile wall for Café Pascal', 'Our tiles at Café Pascal', '/b2b'],
  ['news-reopen', 'news', 'Reopened its Hornstull studio after a renovation', 'We’re back in Hornstull', '/blog'],
];

const PAGES: Record<string, [CompetitorPageRole, string]> = {
  '/': ['home', 'Home'], '/workshops': ['pricing', 'Workshops'], '/shop': ['features', 'Shop'], '/shop/mugs': ['features', 'Mugs'], '/shop/bowls': ['features', 'Bowls'],
  '/shipping': ['other', 'Shipping and returns'], '/about': ['about', 'About us'], '/b2b': ['customers', 'For businesses'], '/blog': ['news', 'Journal'],
  '/checkout-info': ['integrations', 'Payment options'], '/compare': ['compare', 'Handmade or mass-produced?'], '/summer-sale': ['other', 'Summer sale'],
  '/gift-cards': ['other', 'Gift cards'], '/workshops/date-night': ['other', 'Date-night workshop'], '/blog/seconds-sale': ['news', 'The seconds sale'], '/seconds': ['other', 'Seconds'],
  '/about/materials': ['about', 'Our materials'], '/corporate-gifting': ['other', 'Corporate gifting'], '/blog/moss': ['news', 'Meet Moss'],
};

interface PageOpts { baseline?: boolean; changed?: string[]; fresh?: string[]; dead?: string[]; rendered?: string[] }
function pagesOf(name: string, origin: string, paths: string[], o: PageOpts): CompetitorPage[] {
  return paths.map((path, i) => {
    const [role, title] = PAGES[path] ?? ['other' as CompetitorPageRole, path.slice(1)];
    const dead = o.dead?.includes(path);
    const fresh = o.fresh?.includes(path);
    return {
      url: origin + path, path, role, status: dead ? 404 : 200, title: dead ? null : `${title} | ${name}`,
      chosenBy: path === '/' ? 'home' : fresh ? 'new' : o.baseline ? (i % 2 ? 'link' : 'sitemap') : 'kept',
      changed: o.baseline ? null : !!(dead || fresh || o.changed?.includes(path)),
      rendered: !!o.rendered?.includes(path), error: dead ? 'HTTP 404: the page is gone' : null,
    };
  });
}

const RANK: Record<CompetitorImportance, number> = { high: 0, medium: 1, low: 2 };
interface Who { id: string; name: string; origin: string }
const CLAY_W: Who = { id: CLAY, name: 'Clayworks Studio', origin: 'https://clayworks.example' };
const KILN_W: Who = { id: KILN, name: 'Kiln & Co', origin: 'https://kilnandco.example' };
const GLAZE_W: Who = { id: GLAZE, name: 'Glaze House', origin: 'https://glazehouse.example' };

type You = 'have' | 'lack' | 'unknown';
const h = 'have', l = 'lack', u = 'unknown';
/** Whether Acme offers or says the same, per item key. */
const YOU_GENERIC: Record<string, You> = { 'pos-main': u, 'pos-values': l, 'prod-mugs': h, 'prod-plates': h, 'prod-workshop': h, 'price-mug': h, 'price-workshop': h, 'offer-ship': h, 'claim-hand': h, 'int-carrier': h, 'int-pay': h, 'cust-b2b': l, 'news-latest': u };
const YOU: Record<string, Record<string, You>> = {
  [CLAY]: { 'pos-joy': u, 'pos-local': l, 'prod-mugs': h, 'prod-bowls': h, 'prod-workshop': h, 'prod-subscription': l, 'price-workshop': h, 'price-mug': h, 'offer-ship': h, 'offer-news': l, 'claim-hand': h, 'int-postnord': h, 'int-klarna': h, 'cust-rest': l, 'news-moss': u },
  [KILN]: { 'pos-quiet': u, 'pos-collab': l, 'prod-dinner': h, 'prod-vases': l, 'prod-custom': l, 'price-dinner': u, 'price-mug': h, 'offer-ship': h, 'offer-return': u, 'claim-safe': h, 'int-etsy': l, 'int-carriers': h, 'cust-hotel': l, 'news-popup': u },
  [GLAZE]: { 'pos-colour': l, 'prod-tiles': l, 'prod-paint': l, 'prod-diy': l, 'price-paint': u, 'price-diy': u, 'offer-student': l, 'offer-bundle': l, 'claim-fire': u, 'int-insta': l, 'int-swish': h, 'cust-cafe': l, 'news-reopen': u },
};

function itemsOf(w: Who, specs: ItemSpec[], at: number): CompetitorItem[] {
  return specs.map(([key, kind, text, quote, path]) => ({ key, kind, text, quote, url: w.origin + path, firstSeen: iso(at), lastSeen: iso(at), you: YOU[w.id]?.[key] ?? YOU_GENERIC[key] ?? 'unknown' }));
}
const change = (w: Who, c: Omit<CompetitorChange, 'url'> & { path: string }): CompetitorChange => { const { path, ...rest } = c; return { ...rest, url: w.origin + path }; };

interface CheckArgs {
  baseline?: boolean; pages: CompetitorPage[]; changes?: CompetitorChange[]; newPages?: Array<{ url: string; title: string | null }>; gonePages?: string[];
  prices?: CompetitorCheck['prices']; items?: CompetitorItem[] | null; summary?: string | null; skipped?: CompetitorCheck['skipped']; cost: number;
}
function mkCheck(rid: string, w: Who, idx: number, at: number, a: CheckArgs): CompetitorCheck {
  return {
    id: `chk_${rid}_${idx + 1}`, reportId: rid, competitorId: w.id, name: w.name, origin: w.origin, status: 'done', baseline: !!a.baseline, pages: a.pages,
    changes: [...(a.changes ?? [])].sort((x, y) => RANK[x.importance] - RANK[y.importance]), newPages: a.newPages ?? [], gonePages: a.gonePages ?? [], prices: a.prices ?? [],
    items: a.items ?? null, summary: a.summary ?? null, skipped: a.skipped ?? null, costUsd: a.cost, error: null, createdAt: iso(at), finishedAt: iso(at + 3000 + idx * 2500),
  };
}
function mkReport(id: string, trigger: CompetitorReport['trigger'], by: string | null, at: number, checks: CompetitorCheck[], digest: CompetitorDigest | null): CompetitorReport {
  const cost = r2(checks.reduce((n, c) => n + (c.costUsd ?? 0), 0) + (digest ? 0.03 : 0));
  return {
    id, trigger, requestedBy: by, status: 'done', baseline: checks.every((c) => c.baseline), checks, digest, changes: checks.reduce((n, c) => n + c.changes.length, 0),
    costUsd: cost, error: null, createdAt: iso(at), finishedAt: iso(at + RUN_MS),
  };
}

/** Marks the check's page as shot (scrolled to `focus`) and places it after paragraph `after` of the digest. */
function shoot(c: CompetitorCheck, path: string, focus: string | null, after: number): CompetitorDigestShot {
  const page = c.pages.find((x) => x.path === path)!;
  page.shot = { focus };
  return { after, checkId: c.id, competitorId: c.competitorId, url: page.url, path, caption: page.title ?? path };
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** A drawing of a web page standing in for a screenshot: the site's bar, the page's heading, the quote and lines of text. */
function shotImage(name: string, page: CompetitorPage): string {
  let hue = 0;
  for (const ch of name) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  const lines = Array.from({ length: 9 }, (_, i) => `<rect x="120" y="${430 + i * 34}" width="${(1040 - ((i * 137) % 380))}" height="12" rx="6" fill="#d9d4cc"/>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" viewBox="0 0 1280 800">
<rect width="1280" height="800" fill="hsl(${hue} 30% 97%)"/>
<rect width="1280" height="72" fill="hsl(${hue} 35% 28%)"/>
<text x="48" y="45" font-family="Georgia, serif" font-size="24" fill="#fff">${esc(name)}</text>
<text x="860" y="44" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#fffc">Shop   Workshops   About   Contact</text>
<text x="120" y="210" font-family="Georgia, serif" font-size="56" fill="hsl(${hue} 35% 22%)">${esc((page.title ?? page.path).split(' | ')[0])}</text>
${page.shot?.focus ? `<rect x="104" y="270" width="1072" height="96" rx="12" fill="hsl(${hue} 60% 90%)"/><text x="132" y="330" font-family="Helvetica, Arial, sans-serif" font-size="30" fill="hsl(${hue} 40% 25%)">${esc(page.shot.focus)}</text>` : `<rect x="120" y="270" width="320" height="56" rx="28" fill="hsl(${hue} 35% 35%)"/>`}
${lines}
</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

/** What the ledger looks like after a check: its baseline items, or the previous ledger with the changes applied. */
function applyCheck(ledger: CompetitorItem[], c: CompetitorCheck): CompetitorItem[] {
  const at = c.finishedAt ?? c.createdAt;
  if (c.baseline) return (c.items ?? []).map((i) => ({ ...i }));
  let out = ledger.map((i) => ({ ...i, lastSeen: at }));
  for (const ch of c.changes) {
    if (ch.type === 'removed') out = out.filter((i) => i.key !== ch.key);
    else if (ch.type === 'changed') out = out.map((i) => i.key === ch.key ? { ...i, text: ch.after ?? i.text, quote: ch.quote ?? i.quote, url: ch.url } : i);
    else out.push({ key: ch.key, kind: ch.kind, text: ch.after ?? '', quote: ch.quote, url: ch.url, firstSeen: at, lastSeen: at, you: ch.you });
  }
  return out;
}

function seedDemo(email: string, now: number): Proj {
  const t1 = now - 21 * DAY - 2 * HOUR;
  const t2 = now - 7 * DAY;
  const t3 = now - 20 * HOUR;
  const sum = {
    [CLAY]: 'A Gothenburg studio that sells stoneware mugs and bowls and runs beginner workshops. It positions itself as friendly and approachable, with small-batch, locally sourced clay and a focus on gifts.',
    [KILN]: 'A Malmö brand selling minimalist dinnerware, vases and planters, with designer collaborations and business orders. It competes on design and a generous shipping and returns policy.',
    [GLAZE]: 'A Stockholm studio built around glazes: colour-matched tiles and tableware, plus pottery painting sessions and DIY kits. It sells to people who want something made for their interior.',
  } as Record<string, string>;

  // report 1: the baseline of all three
  const r1 = [
    mkCheck('rep_1', CLAY_W, 0, t1, { baseline: true, items: itemsOf(CLAY_W, CLAY_ITEMS, t1), summary: sum[CLAY], cost: 0.13, pages: pagesOf(CLAY_W.name, CLAY_W.origin, ['/', '/workshops', '/shop', '/shop/mugs', '/shop/bowls', '/shipping', '/about', '/b2b', '/blog', '/checkout-info', '/summer-sale'], { baseline: true }) }),
    mkCheck('rep_1', KILN_W, 1, t1, { baseline: true, items: itemsOf(KILN_W, KILN_ITEMS, t1), summary: sum[KILN], cost: 0.11, pages: pagesOf(KILN_W.name, KILN_W.origin, ['/', '/shop', '/shipping', '/about', '/b2b', '/blog', '/workshops', '/compare', '/checkout-info', '/shop/mugs'], { baseline: true, rendered: ['/shop'] }) }),
    mkCheck('rep_1', GLAZE_W, 2, t1, { baseline: true, items: itemsOf(GLAZE_W, GLAZE_ITEMS, t1), summary: sum[GLAZE], cost: 0.1, pages: pagesOf(GLAZE_W.name, GLAZE_W.origin, ['/', '/workshops', '/shop', '/about', '/b2b', '/blog', '/checkout-info', '/shipping'], { baseline: true }) }),
  ];

  // report 2: a week ago
  const r2checks = [
    mkCheck('rep_2', CLAY_W, 0, t2, {
      cost: 0.09, gonePages: [CLAY_W.origin + '/summer-sale'],
      pages: pagesOf(CLAY_W.name, CLAY_W.origin, ['/', '/workshops', '/shop', '/shop/mugs', '/shop/bowls', '/shipping', '/about', '/b2b', '/blog', '/gift-cards', '/summer-sale'], { changed: ['/workshops', '/'], fresh: ['/gift-cards'], dead: ['/summer-sale'] }),
      prices: [{ url: CLAY_W.origin + '/workshops', before: ['SEK 650'], after: ['SEK 750'] }],
      newPages: [{ url: CLAY_W.origin + '/gift-cards', title: 'Gift cards | Clayworks Studio' }, { url: CLAY_W.origin + '/workshops/date-night', title: 'Date-night workshop | Clayworks Studio' }],
      changes: [
        change(CLAY_W, { type: 'changed', key: 'price-workshop', kind: 'pricing', before: 'Beginner workshop costs SEK 650 per person', after: 'Beginner workshop costs SEK 750 per person', quote: 'Beginner workshop – SEK 750', path: '/workshops', importance: 'high', you: 'have',
          why: 'Clayworks’ beginner workshop is now SEK 100 dearer than Acme’s, so your workshops are the cheaper way in for first-timers in the same price bracket.' }),
        change(CLAY_W, { type: 'added', key: 'offer-giftcards', kind: 'offer', before: null, after: 'Gift cards in SEK 300, 500 and 1,000, delivered by email', quote: 'Give a afternoon of clay – gift cards from 300 kr', path: '/gift-cards', importance: 'medium', you: 'lack',
          why: 'Gift buyers who can’t find a gift card on Acme’s site can now find one at Clayworks, and Acme has no equivalent to point them to.' }),
      ],
    }),
    mkCheck('rep_2', KILN_W, 1, t2, {
      cost: 0.06,
      pages: pagesOf(KILN_W.name, KILN_W.origin, ['/', '/shop', '/shipping', '/about', '/b2b', '/blog', '/workshops', '/compare', '/checkout-info'], { changed: ['/shipping'], rendered: ['/shop'] }),
      changes: [change(KILN_W, { type: 'removed', key: 'offer-ship', kind: 'offer', before: 'Free shipping on orders over SEK 500', after: null, quote: null, path: '/shipping', importance: 'high', you: 'have',
        why: 'Kiln & Co now charges shipping on every order while Acme still ships free over SEK 500, which is an easy contrast for shoppers comparing totals at checkout.' })],
    }),
    mkCheck('rep_2', GLAZE_W, 2, t2, { cost: 0, skipped: 'unchanged', pages: pagesOf(GLAZE_W.name, GLAZE_W.origin, ['/', '/workshops', '/shop', '/about', '/b2b', '/blog', '/checkout-info'], { changed: [] }) }),
  ];
  const d2: CompetitorDigest = {
    headline: 'Clayworks raised its workshop price and added gift cards, and Kiln & Co dropped free shipping.',
    summary: '**Clayworks Studio** moved its beginner workshop from SEK 650 to SEK 750 and launched gift cards (SEK 300, 500 and 1,000) on a page of their own. Taken together it reads as a push towards gift buyers who will pay more for an experience.\n\n**Kiln & Co** no longer offers free shipping over SEK 500, a threshold Acme still matches. **Glaze House** did not change anything this week.',
    moves: [
      { title: 'Add gift cards before the autumn gifting season', why: 'Clayworks now has them and Acme doesn’t, so a gift buyer comparing the two finds only one place to spend.', competitorIds: [CLAY] },
      { title: 'Show the SEK 650 workshop price next to what Clayworks charges', why: 'Acme’s workshop is now the cheaper one for beginners; saying so in the workshop copy turns their increase into a reason to choose Acme.', competitorIds: [CLAY] },
      { title: 'Put “free shipping over SEK 500” in the shop header and at checkout', why: 'Kiln & Co dropped theirs, so the offer is now a difference, not a given.', competitorIds: [KILN] },
    ],
  };

  // report 3: 20 hours ago
  const r3checks = [
    mkCheck('rep_3', CLAY_W, 0, t3, {
      cost: 0.07,
      pages: pagesOf(CLAY_W.name, CLAY_W.origin, ['/', '/workshops', '/shop', '/shop/mugs', '/shop/bowls', '/shipping', '/about', '/b2b', '/blog', '/gift-cards', '/blog/seconds-sale'], { changed: ['/', '/blog'], fresh: ['/blog/seconds-sale'] }),
      newPages: [{ url: CLAY_W.origin + '/seconds', title: 'Seconds | Clayworks Studio' }, { url: CLAY_W.origin + '/blog/seconds-sale', title: 'The seconds sale | Clayworks Studio' }, { url: CLAY_W.origin + '/blog/moss', title: 'Meet Moss | Clayworks Studio' }],
      changes: [change(CLAY_W, { type: 'added', key: 'news-seconds', kind: 'news', before: null, after: 'Seconds sale: slightly imperfect pieces up to 40% off, this weekend only', quote: 'Imperfect, not less loved. Seconds up to 40% off this weekend.', path: '/blog/seconds-sale', importance: 'medium', you: 'lack',
        why: 'A deep, short discount draws bargain hunters and Acme has nothing running to catch the same people this weekend.' })],
    }),
    mkCheck('rep_3', KILN_W, 1, t3, {
      cost: 0.05,
      pages: pagesOf(KILN_W.name, KILN_W.origin, ['/', '/shop', '/shipping', '/about', '/about/materials', '/b2b', '/blog', '/workshops', '/compare', '/checkout-info'], { changed: ['/about/materials'], fresh: ['/about/materials'], rendered: ['/shop'] }),
      newPages: [{ url: KILN_W.origin + '/about/materials', title: 'Our materials | Kiln & Co' }],
      changes: [change(KILN_W, { type: 'added', key: 'claim-lead-free', kind: 'claim', before: null, after: 'Says its glazes are lead-free and lab tested', quote: 'Lead-free glazes, lab tested', path: '/about/materials', importance: 'high', you: 'unknown',
        why: 'Safety is a reason to buy tableware, and a test report is a stronger claim than Acme makes; check what Acme’s glazes are tested for and say it if it holds.' })],
    }),
    mkCheck('rep_3', GLAZE_W, 2, t3, {
      cost: 0.06,
      pages: pagesOf(GLAZE_W.name, GLAZE_W.origin, ['/', '/workshops', '/shop', '/about', '/b2b', '/blog', '/checkout-info', '/corporate-gifting'], { changed: ['/b2b'], fresh: ['/corporate-gifting'] }),
      newPages: [{ url: GLAZE_W.origin + '/corporate-gifting', title: 'Corporate gifting | Glaze House' }],
      changes: [change(GLAZE_W, { type: 'added', key: 'prod-corporate', kind: 'product', before: null, after: 'Corporate gifting: custom-glazed sets with a company logo, from 20 pieces', quote: 'Gifts your clients will actually keep', path: '/corporate-gifting', importance: 'medium', you: 'lack',
        why: 'Companies buying gifts for the holidays are a large, price-insensitive order, and Acme has no page that speaks to them.' })],
    }),
  ];
  const d3: CompetitorDigest = {
    headline: 'Clayworks started a seconds sale, Kiln & Co claims lead-free glazes and Glaze House sells corporate gifts.',
    summary: '**Kiln & Co** now says its glazes are “lead-free, lab tested”, on a new page about its materials. It is the most important change this week: it is a trust claim, and Acme makes no equivalent.\n\n**Clayworks Studio** is running a weekend seconds sale with discounts up to 40%, and **Glaze House** has opened a corporate gifting page for orders from 20 pieces, just as companies start buying holiday gifts.',
    moves: [
      { title: 'Find out what your glazes are tested for and say so', why: 'If Acme’s glazes are lead-free, a line on the product pages answers Kiln & Co’s claim; if you don’t know, ask your supplier first.', competitorIds: [KILN] },
      { title: 'Add a corporate gifting option with a small minimum order', why: 'Glaze House targets companies from 20 pieces; Acme could win the smaller orders it asks too much of.', competitorIds: [GLAZE] },
      { title: 'Run a seconds sale of your own, or send your list a reason to wait', why: 'Clayworks is pulling bargain hunters this weekend; a short offer to Acme’s newsletter keeps them from leaving.', competitorIds: [CLAY] },
    ],
  };

  // the screenshots the checks took, and where the digests placed them
  d2.shots = [shoot(r2checks[0], '/workshops', 'Beginner workshop – SEK 750', 0), shoot(r2checks[0], '/gift-cards', 'Give a afternoon of clay', 0), shoot(r2checks[1], '/shipping', null, 1)];
  d3.shots = [shoot(r3checks[1], '/about/materials', 'Lead-free glazes, lab tested', 0), shoot(r3checks[0], '/blog/seconds-sale', 'Imperfect, not less loved.', 1), shoot(r3checks[2], '/corporate-gifting', 'Gifts your clients will actually keep', 1)];

  const reports = [
    mkReport('rep_1', 'manual', email, t1, r1, null),
    mkReport('rep_2', 'scheduled', null, t2, r2checks, d2),
    mkReport('rep_3', 'manual', email, t3, r3checks, d3),
  ];
  const ledger: Record<string, CompetitorItem[]> = {};
  for (const r of reports) for (const c of r.checks) ledger[c.competitorId] = applyCheck(ledger[c.competitorId] ?? [], c);
  const comps: Competitor[] = [
    { id: CLAY, name: CLAY_W.name, origin: CLAY_W.origin, source: 'ai_search', aiCompetitorId: uuidOf(7, 1), focus: 'Workshop pricing', paths: ['/workshops'], addedBy: null, createdAt: iso(t1 - DAY), items: 0, summary: null, lastCheck: null },
    { id: KILN, name: KILN_W.name, origin: KILN_W.origin, source: 'ai_search', aiCompetitorId: uuidOf(7, 2), focus: null, paths: [], addedBy: null, createdAt: iso(t1 - DAY), items: 0, summary: null, lastCheck: null },
    { id: GLAZE, name: GLAZE_W.name, origin: GLAZE_W.origin, source: 'suggested', aiCompetitorId: null, focus: null, paths: [], addedBy: email, createdAt: iso(t1 - 12 * HOUR), items: 0, summary: null, lastCheck: null },
  ];
  const p: Proj = { settings: defaults(email, now, true), competitors: comps, ledger, reports, batch: null, seq: 3 };
  for (const c of comps) refresh(p, c);
  seedDemoTopics(p, now);
  const bt = now - 5 * DAY;
  p.batch = {
    id: 'sug_1', status: 'done', dropped: 2, costUsd: 0.05, error: null, createdAt: iso(bt), finishedAt: iso(bt + SUGGEST_MS),
    suggestions: [
      { id: 'sgi_1', name: 'Fika Ceramics', origin: 'https://fikaceramics.example', why: 'Sells handmade mugs and plates in Stockholm and runs evening workshops, the same customers as Acme.', title: 'Fika Ceramics – handmade mugs and workshops', source: 'model', status: 'open' },
      { id: 'sgi_2', name: 'Studio Terra', origin: 'https://studioterra.example', why: 'AI assistants named Studio Terra in 4 of the 12 answers about where to buy a handmade ceramic gift in Sweden.', title: 'Studio Terra | Ceramics from Skåne', source: 'ai_answers', status: 'open' },
    ],
  };
  return p;
}

// ---------------------------------------------------------------- state

function defaults(email: string | null, now: number, demo: boolean): CompetitorWatchSettings {
  const tz = demo ? 'Europe/Stockholm' : (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const s: CompetitorWatchSettings = { schedule: 'weekly', weekday: 1, monthday: 1, hour: 7, tz, maxPages: 12, capUsd: 10, nextRunAt: null, updatedBy: demo ? email : null, updatedAt: demo ? iso(now - 21 * DAY) : null };
  s.nextRunAt = nextRunAt(s, now);
  return s;
}

function load(): State {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? '') as State;
    if (s?.projects) return s;
  } catch { /* first visit */ }
  return { projects: {} };
}
const save = (s: State) => localStorage.setItem(KEY, JSON.stringify(s));

function proj(s: State, pid: string, email: string): Proj {
  const p = s.projects[pid] ??= pid === 'prj_demo'
    ? seedDemo(email, Date.now())
    : { settings: defaults(null, Date.now(), false), competitors: [], ledger: {}, reports: [], batch: null, seq: 0 };
  // saved before topics existed
  if (pid === 'prj_demo' && p.topics === undefined) seedDemoTopics(p, Date.now());
  return p;
}

// ---------------------------------------------------------------- the schedule

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function tzParts(t: number, tz: string) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
  const o: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(t))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour, mi: +o.minute, wd: WEEKDAYS[o.weekday] ?? 0 };
}
function tzOffset(t: number, tz: string): number {
  const p = tzParts(t, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - Math.floor(t / 60000) * 60000;
}
function localToInstant(y: number, m: number, d: number, h: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d, h);
  return guess - tzOffset(guess - tzOffset(guess, tz), tz);
}
export function nextRunAt(s: Pick<CompetitorWatchSettings, 'schedule' | 'weekday' | 'monthday' | 'hour' | 'tz'>, now: number): string | null {
  if (s.schedule === 'off') return null;
  for (let i = 0; i < 64; i++) {
    const p = tzParts(now + i * DAY, s.tz);
    const ok = s.schedule === 'daily' ? true : s.schedule === 'weekly' ? p.wd === s.weekday : p.d === s.monthday;
    if (!ok) continue;
    const t = localToInstant(p.y, p.m, p.d, s.hour, s.tz);
    if (t > now) return iso(t);
  }
  return null;
}

// ---------------------------------------------------------------- running things

const SMALL: Array<{ kind: CompetitorItemKind; text: string; path: string; importance: CompetitorImportance; you: CompetitorChange['you']; why: string }> = [
  { kind: 'news', text: 'Published a journal post about its autumn glaze collection', path: '/blog', importance: 'low', you: 'unknown', why: 'A seasonal collection post shows what they will push next; nothing Acme has to answer yet.' },
  { kind: 'product', text: 'Added a speckled mug range to the shop', path: '/shop', importance: 'medium', you: 'unknown', why: 'Speckled glazes are selling well this season; check whether Acme has a similar mug before the holidays.' },
  { kind: 'offer', text: 'Started a bundle discount: three pieces for 10% off', path: '/shop', importance: 'medium', you: 'lack', why: 'A bundle lifts their basket size, and Acme has no multi-piece discount to compare.' },
  { kind: 'claim', text: 'Now says its parcels are shipped plastic-free', path: '/shipping', importance: 'low', you: 'unknown', why: 'A small sustainability claim; worth matching only if Acme’s packaging already allows it.' },
  { kind: 'integration', text: 'Added Swish as a payment option at checkout', path: '/checkout-info', importance: 'low', you: 'have', why: 'Acme already takes Swish, so this closes a gap on their side rather than opening one.' },
];

function baselineFor(c: Competitor, at: number): { items: CompetitorItem[]; summary: string } {
  const h = hostOf(c.origin);
  const specs: ItemSpec[] = [
    ['pos-main', 'positioning', `${c.name} presents itself as a ceramics seller for people who care about handmade tableware`, null, '/'],
    ['pos-values', 'positioning', 'Talks about slow, small-batch production', null, '/about'],
    ['prod-mugs', 'product', 'Sells mugs and cups in several glazes', null, '/shop'],
    ['prod-plates', 'product', 'Sells plates and bowls, singly and as sets', null, '/shop'],
    ['prod-workshop', 'product', 'Offers pottery workshops', null, '/workshops'],
    ['price-mug', 'pricing', 'Mugs cost SEK 250 to 400', null, '/shop'],
    ['price-workshop', 'pricing', 'Workshops cost about SEK 600 per person', null, '/workshops'],
    ['offer-ship', 'offer', 'Free shipping over a minimum order', null, '/shipping'],
    ['claim-hand', 'claim', 'Says every piece is handmade', null, '/about'],
    ['int-carrier', 'integration', 'Ships via PostNord', null, '/shipping'],
    ['int-pay', 'integration', 'Takes payment with Klarna', null, '/checkout-info'],
    ['cust-b2b', 'customer', 'Mentions restaurant and café customers', null, '/b2b'],
    ['news-latest', 'news', 'Posted about its latest collection', null, '/blog'],
  ];
  return { items: itemsOf({ id: c.id, name: c.name, origin: c.origin }, specs, at), summary: `${c.name} (${h}) sells handmade ceramics and workshops. It positions itself on craft and small batches, with free shipping above a minimum order.` };
}

/** Completes whatever has run its time: the report, the suggestions. Returns true when something changed. */
function settle(p: Proj, now: number): boolean {
  let dirty = false;
  for (const r of p.reports) {
    if (r.status !== 'running' || now < Date.parse(r.createdAt) + RUN_MS) continue;
    dirty = true;
    const t0 = Date.parse(r.createdAt);
    const prevSpent = spentUsd(p, now);
    const checks: CompetitorCheck[] = r.checks.map((q, i) => {
      const c = p.competitors.find((x) => x.id === q.competitorId);
      const who: Who = { id: q.competitorId, name: q.name, origin: q.origin };
      const paths = ['/', '/workshops', '/shop', '/shop/mugs', '/shipping', '/about', '/b2b', '/blog', '/checkout-info'];
      if (!p.ledger[q.competitorId]) {
        const b = baselineFor(c ?? { ...q, id: q.competitorId } as unknown as Competitor, t0);
        return mkCheck(r.id, who, i, t0, { baseline: true, items: b.items, summary: b.summary, cost: r2(0.08 + 0.01 * (i % 5)), pages: pagesOf(q.name, q.origin, paths, { baseline: true }) });
      }
      const n = p.seq * 7 + i * 3;
      if (p.settings.capUsd != null && prevSpent >= p.settings.capUsd) return mkCheck(r.id, who, i, t0, { skipped: 'cap', cost: 0, pages: pagesOf(q.name, q.origin, paths, {}) });
      if (n % 5 < 2) return mkCheck(r.id, who, i, t0, { skipped: 'unchanged', cost: 0, pages: pagesOf(q.name, q.origin, paths, { changed: [] }) });
      const picks = [SMALL[n % SMALL.length], ...(n % 3 === 0 ? [SMALL[(n + 2) % SMALL.length]] : [])].filter((x, j, a) => a.indexOf(x) === j);
      const changes = picks.map((s, j) => change(who, { type: 'added', key: `${s.kind}-r${p.seq}-${j}`, kind: s.kind, before: null, after: s.text, quote: null, path: s.path, importance: s.importance, you: s.you, why: s.why }));
      return mkCheck(r.id, who, i, t0, { cost: r2(0.04 + 0.01 * (n % 6)), changes, pages: pagesOf(q.name, q.origin, paths, { changed: picks.map((s) => s.path) }) });
    });
    for (const c of checks) p.ledger[c.competitorId] = applyCheck(p.ledger[c.competitorId] ?? [], c);
    const changes = checks.reduce((k, c) => k + c.changes.length, 0);
    const moved = checks.filter((c) => c.changes.length);
    const digest: CompetitorDigest | null = changes ? {
      headline: moved.length === 1 ? `${moved[0].name} made ${changes === 1 ? 'a change' : `${changes} changes`} since the last check.` : `${changes} changes across ${moved.length} competitors since the last check.`,
      summary: moved.map((c) => `**${c.name}**: ${c.changes.map((x) => (x.after ?? x.before ?? '').replace(/\.$/, '')).join('; ')}.`).join('\n\n') + '\n\nThe rest did not change.',
      moves: moved.slice(0, 3).map((c) => ({ title: `Look at what ${c.name} did and decide if Acme answers`, why: c.changes[0].why, competitorIds: [c.competitorId] })),
    } : null;
    Object.assign(r, mkReport(r.id, r.trigger, r.requestedBy, t0, checks, digest));
    for (const c of p.competitors) refresh(p, c);
    // like the backend: a comparison on the topics after a report (it suggests them the first time)
    const st = topicState(p, now);
    // owners who removed every topic didn't ask for new ones
    if (st.topics.length ? !st.standing || st.standing.stale : !st.standing) {
      try { startCompare(p, null, 'report', undefined, now); } catch { /* one runs, or there's nothing to compare */ }
    }
  }
  if (settleCompare(p, now)) dirty = true;
  const b = p.batch;
  if (b && (b.status === 'queued' || b.status === 'running')) {
    const t0 = Date.parse(b.createdAt);
    if (now >= t0 + SUGGEST_MS) {
      dirty = true;
      const taken = new Set(p.competitors.map((c) => c.origin));
      const pool: Array<[string, string, string, string, CompetitorSuggestion['source']]> = [
        ['Stoneware Stockholm', 'https://stonewarestockholm.example', 'A Södermalm studio selling hand-thrown tableware, close to Acme in both product and price.', 'Stoneware Stockholm – tableware from Södermalm', 'model'],
        ['Nordic Clay Lab', 'https://nordicclaylab.example', 'Appeared in AI answers about where to join a ceramics workshop in Stockholm.', 'Nordic Clay Lab | Workshops and shop', 'ai_answers'],
        ['Mud & Fire', 'https://mudandfire.example', 'Sells handmade mugs and gift sets online and ships across Sweden.', 'Mud & Fire – handmade gift sets', 'model'],
        ['Raku Room', 'https://rakuroom.example', 'AI assistants recommend it for unusual, hand-finished gifts.', 'Raku Room – handmade ceramics', 'ai_answers'],
      ];
      const seen = new Set((p.batch?.suggestions ?? []).map((x) => x.origin));
      const fresh = pool.filter(([, o]) => !taken.has(o) && !seen.has(o)).slice(0, 3);
      b.suggestions = fresh.map(([name, origin, why, title, source], i) => ({ id: `sgi_${p.seq}_${i + 1}`, name, origin, why, title, source, status: 'open' as const }));
      b.status = 'done'; b.dropped = 1; b.costUsd = 0.05; b.finishedAt = iso(t0 + SUGGEST_MS);
    } else b.status = now >= t0 + 1500 ? 'running' : 'queued';
  }
  return dirty;
}

/** Brings a competitor's counts and last check up to date with its ledger and the reports. */
function refresh(p: Proj, c: Competitor) {
  c.items = p.ledger[c.id]?.length ?? 0;
  let last: CompetitorCheck | null = null;
  let summary: string | null = null;
  for (const r of p.reports) {
    const k = r.checks.find((x) => x.competitorId === c.id && x.status === 'done');
    if (!k) continue;
    last = k;
    if (k.summary) summary = k.summary;
  }
  c.summary = summary;
  c.lastCheck = last ? { id: last.id, reportId: last.reportId, status: last.status, at: last.finishedAt ?? last.createdAt, changes: last.changes.length } : null;
}

function spentUsd(p: Proj, now: number): number {
  const month = iso(now).slice(0, 7);
  let n = 0;
  for (const r of p.reports) if (r.createdAt.startsWith(month)) n += r.costUsd ?? 0;
  if (p.batch?.createdAt.startsWith(month)) n += p.batch.costUsd ?? 0;
  for (const c of p.comparisons ?? []) if (c.createdAt.startsWith(month)) n += c.costUsd ?? 0;
  return r2(n);
}

/** A report as the page sees it: while it runs, its checks go from queued to running. */
function viewReport(r: CompetitorReport, now: number): CompetitorReport {
  if (r.status !== 'running') return r;
  const frac = (now - Date.parse(r.createdAt)) / RUN_MS;
  return { ...r, checks: r.checks.map((c, i) => ({ ...c, status: i <= Math.floor(frac * r.checks.length) ? 'running' as const : 'queued' as const })) };
}
function summaryOf(r: CompetitorReport): CompetitorReportSummary {
  return { id: r.id, trigger: r.trigger, status: r.status, baseline: r.baseline, changes: r.changes, costUsd: r.costUsd, createdAt: r.createdAt, finishedAt: r.finishedAt, competitors: r.checks.length, headline: r.digest?.headline ?? null };
}

function stateOf(p: Proj, pid: string, owner: boolean, now: number): CompetitorWatchState {
  const newest = [...p.reports].reverse();
  const off = new URLSearchParams(location.search).has('mock_competitors_off');
  const settings = { ...p.settings, nextRunAt: nextRunAt(p.settings, now) };
  return {
    canManage: owner, ready: off ? OFF_REASON : null, model: 'Claude Sonnet 5.5',
    estimate: { perCompetitorUsd: 0.08, digestUsd: 0.03, suggestUsd: 0.05, compareUsd: 0.25 },
    usage: { month: iso(now).slice(0, 7), spentUsd: spentUsd(p, now), capUsd: p.settings.capUsd },
    settings, competitors: p.competitors,
    aiSearchWithoutSite: pid === 'prj_demo' ? [{ id: uuidOf(7, 3), name: 'Nordic Pottery Collective' }] : [],
    reports: newest.slice(0, 20).map(summaryOf), latest: newest[0] ? viewReport(newest[0], now) : null, suggestions: p.batch,
    ...topicState(p, now),
  };
}

// ---------------------------------------------------------------- validation

function parseOrigin(raw: unknown): string {
  let v = typeof raw === 'string' ? raw.trim() : '';
  if (!v) throw new CompetitorsMockError(400, 'Enter the competitor’s website');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = 'https://' + v;
  let u: URL;
  try { u = new URL(v); } catch { throw new CompetitorsMockError(400, 'That doesn’t look like a web address'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new CompetitorsMockError(400, 'The website must start with http:// or https://');
  if (!u.hostname.includes('.')) throw new CompetitorsMockError(400, 'That doesn’t look like a web address');
  return u.origin;
}
function parseName(raw: unknown): string {
  const n = typeof raw === 'string' ? raw.trim() : '';
  if (n.length < 1 || n.length > 80) throw new CompetitorsMockError(400, 'The name must be 1 to 80 characters');
  return n;
}
function parseFocus(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== 'string') throw new CompetitorsMockError(400, 'Focus must be text');
  const f = raw.trim();
  if (f.length > 300) throw new CompetitorsMockError(400, 'Focus can be at most 300 characters');
  return f || null;
}
function parsePaths(raw: unknown): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) throw new CompetitorsMockError(400, 'Paths must be a list of paths such as /pricing');
  const out = raw.map((x: string) => x.trim()).filter(Boolean).map((x) => (x.startsWith('/') ? x : '/' + x));
  if (out.length > 10) throw new CompetitorsMockError(400, 'At most 10 pages can be pinned');
  return [...new Set(out)];
}

function addCompetitor(p: Proj, email: string, name: string, origin: string, source: Competitor['source'], opts: { focus?: string | null; paths?: string[] } = {}): Competitor {
  if (p.competitors.length >= MAX_WATCHED) throw new CompetitorsMockError(409, `You can watch at most ${MAX_WATCHED} competitors`);
  if (p.competitors.some((c) => c.origin === origin)) throw new CompetitorsMockError(409, 'You already watch that website');
  const c: Competitor = { id: 'cmp_' + Math.random().toString(36).slice(2, 10), name, origin, source, aiCompetitorId: null, focus: opts.focus ?? null, paths: opts.paths ?? [], addedBy: email, createdAt: new Date().toISOString(), items: 0, summary: null, lastCheck: null };
  p.competitors.push(c);
  return c;
}

// ---------------------------------------------------------------- routes

export function competitorsApi(method: string, pid: string, rest: string[], url: URL, body: unknown, email: string, owner: boolean): unknown {
  void url;
  const s = load();
  const p = proj(s, pid, email);
  const now = Date.now();
  const dirty = settle(p, now);
  const done = <T>(out: T): T => { save(s); return out; };
  if (dirty || !localStorage.getItem(KEY)) save(s);
  const [what, sub, action] = rest;
  const b = (body ?? {}) as Record<string, unknown>;
  const off = () => new URLSearchParams(location.search).has('mock_competitors_off');

  if (!what && method === 'GET') return stateOf(p, pid, owner, now);
  if (what === 'reports' && method === 'GET' && sub) {
    const r = p.reports.find((x) => x.id === sub);
    if (!r) throw new CompetitorsMockError(404, 'Report not found');
    return viewReport(r, now);
  }
  if (what === 'checks' && sub && action === 'shot' && method === 'GET') {
    const c = p.reports.flatMap((r) => r.checks).find((x) => x.id === sub);
    const page = c?.pages.find((x) => x.path === url.searchParams.get('path') && x.shot);
    if (!c || !page) throw new CompetitorsMockError(404, 'No screenshot of that page');
    return { image: shotImage(c.name, page) };
  }
  if (!owner && method !== 'GET') throw new CompetitorsMockError(403, 'Only project owners can do that');

  if (!what && method === 'POST') {
    const name = parseName(b.name);
    const origin = parseOrigin(b.url);
    addCompetitor(p, email, name, origin, 'manual', { focus: parseFocus(b.focus), paths: parsePaths(b.paths) });
    return done(stateOf(p, pid, owner, now));
  }
  if (what === 'settings' && method === 'PATCH') {
    const n = { ...p.settings };
    if (b.schedule !== undefined) {
      if (!['off', 'daily', 'weekly', 'monthly'].includes(b.schedule as string)) throw new CompetitorsMockError(400, 'The schedule must be off, daily, weekly or monthly');
      n.schedule = b.schedule as CompetitorWatchSettings['schedule'];
    }
    const int = (k: 'hour' | 'weekday' | 'monthday' | 'maxPages', lo: number, hi: number, label: string) => {
      if (b[k] === undefined) return;
      const v = b[k];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) throw new CompetitorsMockError(400, `${label} must be a whole number from ${lo} to ${hi}`);
      n[k] = v;
    };
    int('hour', 0, 23, 'The hour'); int('weekday', 0, 6, 'The weekday'); int('monthday', 1, 28, 'The day of the month'); int('maxPages', 3, 25, 'Pages per competitor');
    if (b.tz !== undefined) {
      try { new Intl.DateTimeFormat('en-US', { timeZone: String(b.tz) }); } catch { throw new CompetitorsMockError(400, 'That isn’t a time zone'); }
      n.tz = String(b.tz);
    }
    if (b.capUsd !== undefined) {
      if (b.capUsd !== null && (typeof b.capUsd !== 'number' || !(b.capUsd > 0))) throw new CompetitorsMockError(400, 'The monthly cap must be more than 0, or empty for no cap');
      n.capUsd = b.capUsd as number | null;
    }
    n.updatedBy = email; n.updatedAt = new Date().toISOString(); n.nextRunAt = nextRunAt(n, now);
    p.settings = n;
    return done(stateOf(p, pid, owner, now));
  }
  if (what === 'reports' && method === 'POST' && !sub) {
    if (off()) throw new CompetitorsMockError(409, OFF_REASON);
    if (p.reports.some((r) => r.status === 'running')) throw new CompetitorsMockError(409, 'A check is running already');
    if (!p.competitors.length) throw new CompetitorsMockError(400, 'Add a competitor to check first');
    p.seq += 1;
    const id = `rep_${p.seq}`;
    const at = iso(now);
    const checks: CompetitorCheck[] = p.competitors.map((c, i) => ({
      id: `chk_${id}_${i + 1}`, reportId: id, competitorId: c.id, name: c.name, origin: c.origin, status: 'queued', baseline: !p.ledger[c.id], pages: [], changes: [], newPages: [], gonePages: [], prices: [],
      items: null, summary: null, skipped: null, costUsd: null, error: null, createdAt: at, finishedAt: null,
    }));
    const r: CompetitorReport = { id, trigger: 'manual', requestedBy: email, status: 'running', baseline: checks.every((c) => c.baseline), checks, digest: null, changes: 0, costUsd: null, error: null, createdAt: at, finishedAt: null };
    p.reports.push(r);
    return done(viewReport(r, now));
  }
  if (what === 'topics' && method === 'PUT' && !sub) {
    try { saveTopics(p, email, b.topics, now); } catch (e) { if (e instanceof TopicsMockError) throw new CompetitorsMockError(e.status, e.message); throw e; }
    return done(stateOf(p, pid, owner, now));
  }
  if (what === 'comparisons' && method === 'POST' && !sub) {
    if (off()) throw new CompetitorsMockError(409, OFF_REASON);
    try { startCompare(p, email, 'manual', typeof b.suggest === 'boolean' ? b.suggest : undefined, now); } catch (e) { if (e instanceof TopicsMockError) throw new CompetitorsMockError(e.status, e.message); throw e; }
    return done(stateOf(p, pid, owner, now));
  }
  if (what === 'suggestions' && method === 'POST' && !sub) {
    if (off()) throw new CompetitorsMockError(409, OFF_REASON);
    if (p.batch && (p.batch.status === 'queued' || p.batch.status === 'running')) throw new CompetitorsMockError(409, 'Suggestions are being made already');
    p.seq += 1;
    p.batch = { id: `sug_${p.seq}`, status: 'queued', suggestions: [], dropped: 0, costUsd: null, error: null, createdAt: iso(now), finishedAt: null };
    return done(p.batch);
  }
  if (what === 'suggestions' && sub && method === 'POST' && (action === 'accept' || action === 'dismiss')) {
    const sg = p.batch?.suggestions.find((x) => x.id === sub);
    if (!sg) throw new CompetitorsMockError(404, 'Suggestion not found');
    if (sg.status !== 'open') throw new CompetitorsMockError(409, 'That suggestion has been decided already');
    if (action === 'accept') { addCompetitor(p, email, sg.name, sg.origin, 'suggested'); sg.status = 'added'; } else sg.status = 'dismissed';
    return done(stateOf(p, pid, owner, now));
  }

  const c = what ? p.competitors.find((x) => x.id === what) : undefined;
  if (what && !['reports', 'settings', 'suggestions', 'topics', 'comparisons'].includes(what)) {
    if (!c) throw new CompetitorsMockError(404, 'Competitor not found');
    if (method === 'GET') {
      const history: CompetitorDetail['history'] = [];
      for (const r of [...p.reports].reverse()) {
        const k = r.checks.find((x) => x.competitorId === c.id && x.status === 'done');
        if (k) history.push({ checkId: k.id, reportId: r.id, at: k.finishedAt ?? k.createdAt, baseline: k.baseline, changes: k.changes, newPages: k.newPages, prices: k.prices });
      }
      return { competitor: c, items: p.ledger[c.id] ?? [], history: history.slice(0, 12) } satisfies CompetitorDetail;
    }
    if (method === 'PATCH') {
      if (b.name !== undefined) c.name = parseName(b.name);
      if (b.focus !== undefined) c.focus = parseFocus(b.focus);
      if (b.paths !== undefined) c.paths = parsePaths(b.paths);
      return done(stateOf(p, pid, owner, now));
    }
    if (method === 'DELETE') {
      p.competitors = p.competitors.filter((x) => x.id !== c.id);
      return done(stateOf(p, pid, owner, now));
    }
  }
  throw new CompetitorsMockError(404, 'Not found');
}
