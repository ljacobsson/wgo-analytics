import { sameSite } from '../siteReview/browser';

/**
 * What a simulated visitor (lib/demo/visitor.ts) sees on a page and may do there: SCAN reads the page's links and
 * safe controls in the page, the functions below decide in Node which are safe and which one a visitor picks. The
 * rules are the safety boundary of the Instant Demo, so they are deliberately strict: a visitor only follows links
 * to other pages of the same site and opens disclosure widgets (details, tabs, accordions, menus). It never types,
 * submits a form, signs in or out, downloads, buys or follows anything that sounds like it changes something. The
 * one exception is a cookie banner: a visitor accepts it (ACCEPT_COOKIES), as most people do, so the site shows what
 * it shows its visitors.
 */

export type Region = 'nav' | 'header' | 'main' | 'aside' | 'footer' | 'other';

export interface LinkCandidate {
  i: number; // index in SCAN's link order (LOCATE finds it again by it)
  href: string;
  text: string;
  region: Region;
  visible: boolean; // has a box on screen (a link in a closed menu has none)
  download: boolean;
  newTab: boolean;
}

export type ControlKind = 'details' | 'tab' | 'expander' | 'menu';
export interface ControlCandidate { i: number; kind: ControlKind; text: string; visible: boolean; inForm: boolean; submit: boolean }

export interface PageScan {
  href: string;
  title: string;
  height: number; // document height, CSS pixels
  viewport: number; // viewport height
  challenge: boolean; // a bot challenge or CAPTCHA page
  links: LinkCandidate[];
  controls: ControlCandidate[];
}

/** Links and controls, in an order LOCATE can repeat. Runs in the page (plain JavaScript, see lib/screenshot.ts). */
const QUERIES = `
  const LINKS = 'a[href]';
  const CONTROLS = 'summary, [role=tab], button[aria-expanded], [role=button][aria-expanded], button[aria-haspopup], button[aria-controls]';
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const shown = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05; };
  const label = (el) => clean(el.innerText || el.getAttribute('aria-label') || el.title || (el.querySelector('img[alt]') || {}).alt).slice(0, 120);
`;

export const SCAN = `(() => {${QUERIES}
  const region = (el) => el.closest('nav,[role=navigation]') ? 'nav' : el.closest('header,[role=banner]') ? 'header'
    : el.closest('footer,[role=contentinfo]') ? 'footer' : el.closest('aside,[role=complementary]') ? 'aside'
    : el.closest('main,[role=main],article') ? 'main' : 'other';
  const links = [];
  document.querySelectorAll(LINKS).forEach((a, i) => {
    if (links.length >= 300) return;
    let u; try { u = new URL(a.getAttribute('href'), location.href); } catch (e) { return; }
    links.push({ i, href: u.href, text: label(a), region: region(a), visible: shown(a), download: a.hasAttribute('download'), newTab: a.target === '_blank' });
  });
  const controls = [];
  document.querySelectorAll(CONTROLS).forEach((el, i) => {
    if (controls.length >= 60) return;
    const kind = el.tagName === 'SUMMARY' ? 'details' : el.getAttribute('role') === 'tab' ? 'tab' : el.hasAttribute('aria-haspopup') ? 'menu' : 'expander';
    const submit = (el.tagName === 'BUTTON' && (el.getAttribute('type') || 'submit').toLowerCase() === 'submit' && !!el.form) || el.tagName === 'INPUT';
    controls.push({ i, kind, text: label(el), visible: shown(el), inForm: !!el.closest('form'), submit });
  });
  const t = clean(document.title);
  const challenge = /just a moment|attention required|access denied|verify you are (a )?human|are you a robot|checking your browser|ddos-guard|captcha/i.test(t)
    || !!document.querySelector('iframe[src*="challenges.cloudflare.com"],#challenge-form,#cf-challenge-running,.g-recaptcha,.h-captcha,iframe[src*="hcaptcha.com"]');
  return { href: location.href, title: t, height: document.documentElement.scrollHeight, viewport: innerHeight, challenge, links, controls };
})()`;

/** Scrolls a scanned link or control into view and returns its box (viewport coordinates), or null when it's gone. */
export const locate = (what: 'link' | 'control', i: number, text: string) => `(() => {${QUERIES}
  const el = document.querySelectorAll(${what === 'link' ? 'LINKS' : 'CONTROLS'})[${Number(i) | 0}];
  if (!el || label(el) !== ${JSON.stringify(text)}) return null;
  el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  if (!shown(el)) return null;
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
})()`;

/**
 * Consent managers' own "accept all" buttons. Each of these only accepts cookies; whatever their label says, they
 * are found by the id or class the consent manager gives them.
 */
const CMP_ACCEPT = [
  '#onetrust-accept-btn-handler', '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', '#CybotCookiebotDialogBodyButtonAccept',
  '#didomi-notice-agree-button', '#truste-consent-button', '#axeptio_btn_acceptAll', '[data-testid="uc-accept-all-button"]',
  '.cky-btn-accept', '.cmplz-accept', '.osano-cm-accept-all', '.iubenda-cs-accept-btn', '[data-tid="banner-accept"]',
  '.cm-btn-accept-all', '.fc-cta-consent', '.qc-cmp2-summary-buttons button[mode="primary"]', '#wt-cli-accept-all-btn',
  '#cn-accept-cookie', '.cc-allow', '.cc-accept-all', '.moove-gdpr-infobar-allow-all', 'a[data-cookie-accept-all]',
  'button[data-cookiefirst-action="accept"]', '.cookie-notice-accept', '#cookie_action_close_header',
].join(',');
/** What an "accept all cookies" button says, in the languages sites use most. The whole label, nothing more. */
export const ACCEPT_TEXT = /^(accept|accept all|accept all cookies|accept cookies|accept and close|accept & close|allow|allow all|allow all cookies|allow cookies|agree|i agree|agree and close|yes,? i agree|got it|ok|okay|i understand|acceptera|acceptera alla|acceptera alla cookies|acceptera cookies|acceptera och stäng|godkänn|godkänn alla|godkänn alla cookies|godkänn cookies|tillåt alla|tillåt alla cookies|jag godkänner|jag förstår|alle akzeptieren|alle cookies akzeptieren|akzeptieren|einverstanden|zustimmen|alle zulassen|tout accepter|accepter|accepter et fermer|j'accepte|aceptar|aceptar todo|aceptar todas|aceptar cookies|acepto|accetta|accetta tutti|accetto|alles accepteren|accepteren|akkoord|alle cookies toestaan|godta|godta alle|aksepter|aksepter alle|accepter alle|tillad alle|hyväksy|hyväksy kaikki|zaakceptuj|akceptuję|aceitar|aceitar todos)$/i;
/** Where a cookie banner is: an element named like one. */
const CONSENT_BOX = /cookie|consent|gdpr|\bcmp|privacy|samtycke|kakor/i;

/**
 * Finds a cookie banner's "accept all" button, scrolls it into view and returns its box and label, or null. A button
 * counts when it is a consent manager's own (CMP_ACCEPT), or says only "Accept all" or the like (ACCEPT_TEXT) inside
 * an element named like a cookie banner. Open shadow roots are searched too (some consent managers draw in one).
 */
export const ACCEPT_COOKIES = `(() => {${QUERIES}
  const KNOWN = ${JSON.stringify(CMP_ACCEPT)};
  const ACCEPT = ${ACCEPT_TEXT};
  const BOX = ${CONSENT_BOX};
  const up = (n) => n.parentElement || (n.parentNode && n.parentNode.host) || null;
  const inBanner = (el) => {
    for (let n = up(el), d = 0; n && n !== document.body && d < 12; n = up(n), d++) {
      const name = (n.id || '') + ' ' + (typeof n.className === 'string' ? n.className : '') + ' ' + (n.getAttribute('aria-label') || '');
      if (BOX.test(name)) return true;
    }
    return false;
  };
  const text = (el) => clean(el.innerText || el.value || el.getAttribute('aria-label')).replace(/[!.]+$/, '');
  const roots = [document];
  document.querySelectorAll('body *').forEach((el) => { if (el.shadowRoot && roots.length < 20) roots.push(el.shadowRoot); });
  let found = null;
  for (const root of roots) {
    for (const el of root.querySelectorAll(KNOWN)) { if (shown(el)) { found = el; break; } }
    if (found) break;
    for (const el of root.querySelectorAll('button, [role=button], input[type=button], a[href="#"], a:not([href])')) {
      const t = text(el);
      if (t.length <= 40 && ACCEPT.test(t) && shown(el) && inBanner(el)) { found = el; break; }
    }
    if (found) break;
  }
  if (!found) return null;
  found.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const r = found.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height, text: text(found).slice(0, 60) || 'Accept cookies' };
})()`;

/** Words in a link or control that mean it acts instead of showing something (or leads to a sign-in). */
const UNSAFE_TEXT = /\b(log ?out|sign ?out|log ?in|sign ?in|sign ?up|register|create (an )?account|my account|delete|remove|unsubscribe|cancel|checkout|check out|add to (cart|bag|basket)|buy|purchase|order now|pay|donate|subscribe|download|install|book (a|now)|reserve|apply now|accept|agree|confirm|submit|send|upload|reset|print|share|tweet|post|join|waitlist|wait list|free trial|start (a |your )?trial|get started|start now|request|claim|contact sales|talk to|chat)\b/i;
/** Paths that are actions or sign-in/account areas, not pages to look at. */
const UNSAFE_PATH = /(^|\/)(log-?out|sign-?out|logout|signout|log-?in|sign-?in|login|signin|sign-?up|signup|register|auth|oauth|sso|account|my-account|admin|wp-admin|wp-login\.php|cart|basket|checkout|order|orders|payment|purchase|buy|donate|add-to-cart|subscribe|unsubscribe|delete|remove|download|downloads|api|graphql|cdn-cgi)(\/|$|\.|\?)/i;
/** Query parameters that turn a GET into an action (WooCommerce add-to-cart links, CSRF-protected actions). */
const UNSAFE_PARAM = /^(add-to-cart|add_to_cart|add|action|do|delete|remove|logout|token|nonce|_wpnonce|csrf|auth|redirect|redirect_uri|return_to|session)$/i;
/** Files, not pages. */
const FILE_EXT = /\.(pdf|zip|gz|tgz|rar|7z|dmg|exe|msi|pkg|deb|rpm|apk|ipa|iso|jpe?g|png|gif|webp|avif|svg|ico|mp4|webm|mov|mp3|wav|ogg|css|js|mjs|json|xml|txt|csv|xlsx?|docx?|pptx?|rss|atom|ics|vcf|torrent)$/i;

/**
 * Whether following a link is a safe, read-only page view on the same site: http(s), same site and port, not a
 * file, a download, a new tab, an action, a sign-in or account page, a page robots.txt keeps us out of, or the page
 * we're on.
 */
export function safeLink(l: Pick<LinkCandidate, 'href' | 'text' | 'download' | 'newTab'>, current: string, allowed: (path: string) => boolean): boolean {
  let u: URL, here: URL;
  try {
    u = new URL(l.href);
    here = new URL(current);
  } catch {
    return false;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return false;
  if (!sameSite(u.hostname, here.hostname) || (u.port || '') !== (here.port || '')) return false;
  if (l.download || l.newTab) return false;
  if (u.pathname === here.pathname && u.search === here.search) return false; // an anchor on this page
  if (FILE_EXT.test(u.pathname) || UNSAFE_PATH.test(u.pathname)) return false;
  for (const k of u.searchParams.keys()) if (UNSAFE_PARAM.test(k)) return false;
  // the words of the link, not of its path: /blog/post-1 and /pricing/pay-as-you-go are pages (UNSAFE_PATH has the actions)
  if (UNSAFE_TEXT.test(l.text)) return false;
  return allowed(u.pathname + u.search);
}

/** Whether clicking a control only shows or hides content: a disclosure widget outside any form, with a harmless label. */
export function safeControl(c: ControlCandidate): boolean {
  if (!c.visible || c.submit || UNSAFE_TEXT.test(c.text)) return false;
  // a form's buttons may submit it, whatever they look like; tabs and <summary> never do
  if (c.inForm && c.kind !== 'tab' && c.kind !== 'details') return false;
  return true;
}

/** Small seeded random numbers, so a visitor's choices can be replayed in tests. */
export interface Rng { next(): number; between(min: number, max: number): number; int(min: number, max: number): number; chance(p: number): boolean }
export function rng(seed: number): Rng {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    between: (min, max) => min + (max - min) * next(),
    int: (min, max) => Math.floor(min + (max - min + 1) * next()),
    chance: (p) => next() < p,
  };
}

/** One item, each as likely as its weight (items with weight 0 never). */
export function pickWeighted<T>(r: Rng, items: Array<{ item: T; weight: number }>): T | null {
  const total = items.reduce((s, x) => s + Math.max(0, x.weight), 0);
  if (!(total > 0)) return null;
  let n = r.next() * total;
  for (const x of items) {
    n -= Math.max(0, x.weight);
    if (n < 0) return x.item;
  }
  return items[items.length - 1].item;
}

/** How a visitor weighs the links on a page (lib/demo/profiles.ts). */
export interface LinkTaste {
  regions: Partial<Record<Region, number>>; // weight per region (default 1)
  interest?: RegExp; // link text or path it looks for
  interestWeight?: number;
}

/** The link a visitor follows next: safe, visible, weighted by taste, and preferring pages it hasn't seen. */
export function chooseLink(r: Rng, scan: PageScan, taste: LinkTaste, visited: Set<string>, allowed: (path: string) => boolean): LinkCandidate | null {
  const seen = new Set<string>();
  const options: Array<{ item: LinkCandidate; weight: number }> = [];
  for (const l of scan.links) {
    if (!l.visible || !safeLink(l, scan.href, allowed)) continue;
    const key = pageKey(l.href);
    if (seen.has(key)) continue;
    seen.add(key);
    let w = taste.regions[l.region] ?? 1;
    if (!l.text) w *= 0.3;
    if (taste.interest && (taste.interest.test(l.text) || taste.interest.test(new URL(l.href).pathname))) w *= taste.interestWeight ?? 6;
    w *= visited.has(key) ? 0.15 : 3;
    options.push({ item: l, weight: w });
  }
  return pickWeighted(r, options);
}

/** A page as visitors tell pages apart: no hash, no trailing slash. */
export function pageKey(href: string): string {
  try {
    const u = new URL(href);
    u.hash = '';
    return u.origin + (u.pathname.replace(/\/+$/, '') || '/') + u.search;
  } catch {
    return href;
  }
}
