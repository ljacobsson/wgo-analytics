import { randomUUID } from 'node:crypto';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { OutreachImage, OutreachImageKind } from '../contract';
import { getSettings as aiSettings } from './aiSearch/settings';
import { execute, query } from './db';
import { HttpError } from './http';
import { getSettings as outreachSettings } from './outreach';
import { isUuid } from './projects';
import { acceptCookies } from './consent';
import { guardPage, launchBrowser, publicAddress, type Browser, type Page } from './screenshot';
import { isWgoRequest, sameSite } from './siteReview/browser';
import { siteOrigin } from './siteReviews';
import { brandStyleFor } from './companyContext';
import { location } from './store/files';

/**
 * Images for outreach posts. For each idea the model picks one, shared by the idea's posts: a card (a short headline
 * and an optional line drawn over the site's own look, with a picture of the page), a screenshot of the page,
 * scrolled to a heading when it names one, or a drawing (an illustration or diagram the model writes as SVG, for what
 * no page shows). All are rendered in headless Chromium (the Chromium layer) on the site itself, so they use the fonts
 * and colours the site already loaded; cookie banners and other overlays are hidden first. Owners can have an image
 * made again (a drawing from a description: the model writes it then), upload their own or remove it.
 *
 * A drawing's SVG is the model's: it's checked here (size, no scripts, links or outside resources, the post rules for
 * its text) and again in the page, where it's parsed as XML and only an allowlist of SVG elements and attributes is
 * kept before it's shown.
 *
 * Images are stored as outreach/project_id=<pid>/<uuid>.<ext> (DataBucket, or the local store), the dashboard reads
 * them through the API, and sending a post uploads its image to Buffer first (media has to be on Buffer's servers).
 * Rendering runs where the batch runs (SiteReviewFunction); one image asked for from the dashboard is dispatched there
 * too (mode 'outreach_image').
 */

export const W = 1200, H = 675; // 16:9, what X, LinkedIn, Bluesky, Threads, Mastodon and Facebook show uncropped
const SCALE = 1.5;
const NAV_TIMEOUT_MS = 20_000;
const SETTLE_MS = 1_500;
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_HEADLINE = 70, MAX_SUBLINE = 110, MAX_ALT = 250, MAX_FOCUS = 120, MAX_ASK = 400;
export const MAX_SVG = 20_000;

/** svg: a drawing's markup; ask: what an owner asked to be drawn (the model writes svg from it before rendering). */
export interface ImageSpec { kind: 'card' | 'screenshot' | 'drawing'; headline: string; subline: string; focus: string; alt: string; svg?: string; ask?: string }
export interface Rendered { bytes: Uint8Array; mime: string; width: number; height: number }
/** style: the brand book's colours (#rrggbb) and fonts (company context, brand/visual.md), over what the page uses. */
export interface CardBrand { name: string; domain: string; icon: string | null; style?: { accent?: string; bg?: string; text?: string; headingFont?: string; bodyFont?: string } | null }
export interface Renderer { render(url: string, spec: ImageSpec, brand: CardBrand): Promise<Rendered>; close(): Promise<void> }

// ---------------------------------------------------------------- what the model asks for

const one = (t: unknown, max: number) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The model's image for an idea, kept only when its text holds up (`ok`: the post rules); null: no image. */
export function vetImage(raw: unknown, ok: (text: string) => boolean, fallbackAlt: string): ImageSpec | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.kind !== 'card' && r.kind !== 'screenshot' && r.kind !== 'drawing') return null;
  const headline = one(r.headline, MAX_HEADLINE), subline = one(r.subline, MAX_SUBLINE), focus = one(r.focus, MAX_FOCUS);
  const alt = one(r.alt, MAX_ALT) || fallbackAlt.slice(0, MAX_ALT);
  if (r.kind === 'card' && (headline.length < 3 || !ok(`${headline} ${subline}`))) return null;
  if (!ok(alt)) return null;
  if (r.kind === 'drawing') {
    const ask = one(r.ask, MAX_ASK);
    const svg = r.svg == null || r.svg === '' ? '' : vetSvg(r.svg);
    if (svg === null || (!svg && ask.length < 3) || (svg && !ok(svgText(svg))) || (ask && !ok(ask))) return null;
    return { kind: 'drawing', headline: '', subline: '', focus: '', alt, svg, ask };
  }
  return { kind: r.kind, headline: r.kind === 'card' ? headline : '', subline: r.kind === 'card' ? subline : '', focus: r.kind === 'screenshot' ? focus : '', alt };
}

const SVG_NS = /^(?:http:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink|XML\/1998\/namespace)\/?)$/;

/**
 * A drawing's SVG when it can be shown: one <svg> element, at most MAX_SVG characters, no scripts, event handlers,
 * embedded HTML, styles, images, entities or addresses outside the drawing. The page keeps only allowed elements and
 * attributes too (DRAW below); this refuses what should never be there, so the model's idea goes without an image.
 */
export function vetSvg(raw: unknown): string | null {
  const svg = typeof raw === 'string' ? raw.trim() : '';
  if (!svg || svg.length > MAX_SVG || !/^<svg[\s>]/i.test(svg) || !/<\/svg>$/i.test(svg)) return null;
  if (/<!|<\?|<\s*(script|foreignObject|style|image|iframe|object|embed|a|use|animate\w*|set)[\s>/]/i.test(svg)) return null;
  if (/\son\w+\s*=|javascript:|@import|expression\s*\(/i.test(svg)) return null;
  for (const m of svg.matchAll(/url\(\s*['"]?([^'")\s]*)/gi)) if (!m[1].startsWith('#')) return null;
  for (const m of svg.matchAll(/(?:href|src)\s*=\s*["']([^"']*)/gi)) if (!m[1].startsWith('#')) return null;
  for (const m of svg.matchAll(/https?:\/\/[^\s"'<>)]+/gi)) if (!SVG_NS.test(m[0])) return null;
  return svg;
}

/** The words in an SVG (its text, titles and descriptions), for the post rules. */
export const svgText = (svg: string) =>
  svg.replace(/<[^>]*>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

/** How to draw, for the model: the batch prompt and the drawing an owner asks for. */
export const DRAWING_RULES = `A drawing is SVG markup you write: <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 675">…</svg>, at most ${MAX_SVG} characters.
- Keep the bottom 90 px empty: WGO puts the brand and the site's address there. The background is painted for you.
- Simple, flat and clear, readable as a small thumbnail: a diagram (boxes and arrows for a flow, a before and after, a comparison, steps), or a simple scene of shapes and icons. A few large elements, plenty of space.
- Colours are the brand's: style="fill: var(--accent)" with --accent, --accent-soft (a light tint), --ink (text), --muted (secondary text), --surface (panels), --line (strokes) and --bg. Other colours sparingly.
- Text: class="heading" (the site's heading font) or class="body" on text elements; at least 26 px; a few words per label, at most 25 words in all, in the posts' language. Name products and brands as words; don't draw their logos or anyone's face.
- Only these elements: svg, g, defs, title, desc, rect, circle, ellipse, line, polyline, polygon, path, text, tspan, linearGradient, radialGradient, stop, clipPath, mask, marker, filter with feDropShadow or feGaussianBlur. No script, style, image, foreignObject, use, links or animation; url() only to your own ids (url(#arrow)).`;

export const IMAGE_PROMPT = `Each idea gets one image, shared by its posts (image):
- card: a designed image in the brand's look with a short headline (at most 60 characters) and an optional second line (subline, at most 100), next to a picture of the page. Good for tips, news, offers and questions: the headline is the hook, not the post repeated.
- screenshot: the page itself, at the top or scrolled to a section (focus: the exact text of a heading on the page). Good when the page shows the product or the answer well.
- drawing: an illustration or diagram you draw (svg). Good for what no page shows: how something works or connects, a flow, steps, a comparison, an idea, or a drawing the notes ask for. Not for every idea: it costs more to write.
- none: when no image helps. Never for an idea with an Instagram post: Instagram takes no post without a picture.
The image's text follows the same rules as the posts and is in their language. alt describes what the image shows, for people using screen readers.
${DRAWING_RULES}`;

// ---------------------------------------------------------------- rendering

/** Runs in the page (plain JavaScript in a string, see lib/screenshot.ts): hides cookie banners, dialogs and other overlays. */
const HIDE_OVERLAYS = `(() => {
  const vw = innerWidth, vh = innerHeight; let n = 0;
  // every element, inside open shadow roots too (banners are often web components)
  const all = []; const walk = (root) => { for (const e of root.querySelectorAll('*')) { all.push(e); if (e.shadowRoot) walk(e.shadowRoot); } };
  walk(document.body);
  for (const el of all) {
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
    const r = el.getBoundingClientRect();
    const text = (el.innerText || '').slice(0, 3000);
    const overlay = el.matches('[role=dialog],[aria-modal=true],[id*=cookie i],[class*=cookie i],[id*=consent i],[class*=consent i],[class*=banner i],[id*=banner i]')
      || /cookie|consent|gdpr|we use|samtycke|kakor|newsletter|subscribe|dismiss|no thanks|accept all|donate/i.test(text)
      || (cs.position === 'fixed' && (r.width * r.height > vw * vh * 0.25 || r.top > vh * 0.35));
    if (overlay) { el.style.setProperty('display', 'none', 'important'); n++; }
  }
  for (const el of [document.documentElement, document.body]) if (el) el.style.setProperty('overflow', 'auto', 'important');
  return n;
})()`;

/** Scrolls to the heading whose text contains `focus`; whether it found one. */
const focusScript = (focus: string) => `((want) => {
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const w = norm(want);
  for (const el of document.querySelectorAll('h1, h2, h3, h4, [role=heading]')) {
    if (!norm(el.textContent).includes(w)) continue;
    window.scrollTo(0, Math.max(0, el.getBoundingClientRect().top + window.scrollY - 40));
    return true;
  }
  return false;
})(${JSON.stringify(focus)})`;

/** The site's look: fonts, background, text and accent colour (theme-color, else a coloured button, else a link). */
const STYLE = `(() => {
  const parse = (c) => { const m = /rgba?\\(([^)]+)\\)/.exec(c || ''); if (!m) return null; const p = m[1].split(/[\\s,\\/]+/).filter(Boolean).map(Number); if (p.length > 3 && p[3] < 0.5) return null; return [p[0], p[1], p[2]]; };
  const sat = (c) => { const mx = Math.max(...c), mn = Math.min(...c); return mx === 0 ? 0 : (mx - mn) / mx; };
  const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c) return c; } return [255, 255, 255]; };
  const h = document.querySelector('h1') || document.querySelector('h2') || document.body;
  const hs = getComputedStyle(h), bs = getComputedStyle(document.body);
  let accent = null;
  const theme = document.querySelector('meta[name="theme-color"]');
  if (theme && theme.content) { const d = document.createElement('div'); d.style.color = theme.content; document.body.appendChild(d); accent = parse(getComputedStyle(d).color); d.remove(); }
  if (!accent || sat(accent) < 0.25) {
    accent = null;
    for (const el of document.querySelectorAll('button, a[class*=btn i], a[class*=button i], [role=button], input[type=submit]')) {
      const r = el.getBoundingClientRect(); if (r.width < 40 || r.height < 20) continue;
      const c = parse(getComputedStyle(el).backgroundColor); if (c && sat(c) >= 0.25) { accent = c; break; }
    }
  }
  if (!accent) for (const el of document.querySelectorAll('a')) { const c = parse(getComputedStyle(el).color); if (c && sat(c) >= 0.35) { accent = c; break; } }
  const site = document.querySelector('meta[property="og:site_name"]');
  return {
    headingFont: hs.fontFamily, headingWeight: Number(hs.fontWeight) || 700, bodyFont: bs.fontFamily,
    bg: bgOf(document.body), text: parse(hs.color) || parse(bs.color) || [20, 20, 20], accent: accent || [37, 99, 235],
    siteName: site && site.content ? site.content : null,
  };
})()`;
interface SiteStyle { headingFont: string; headingWeight: number; bodyFont: string; bg: number[]; text: number[]; accent: number[]; siteName: string | null }

const rgbOf = (hex: string | undefined): number[] | null => {
  const m = hex?.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
};
/** A font name for CSS, quoted, before the page's own font (the fallback when the page didn't load it). */
const fontFirst = (name: string | undefined, fallback: string) => (name && /^[\p{L}\p{N}\s'-]{1,60}$/u.test(name) ? `"${name.replace(/["']/g, '')}", ${fallback}` : fallback);
/** The page's look with the brand book's colours and fonts over it. */
export function withBrand(s: SiteStyle, b: CardBrand['style']): SiteStyle {
  if (!b) return s;
  return {
    ...s, accent: rgbOf(b.accent) ?? s.accent, bg: rgbOf(b.bg) ?? s.bg, text: rgbOf(b.text) ?? s.text,
    headingFont: fontFirst(b.headingFont, s.headingFont), bodyFont: fontFirst(b.bodyFont, s.bodyFont),
  };
}

/** Draws the card over the page (in a fixed layer on top, so the site's fonts stay loaded) and hides the rest. */
const cardScript = (d: object) => `(async (d) => {
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const rgb = (c, a = 1) => 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')';
  const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const mix = (a, b, t) => a.map((v, i) => Math.round(v * (1 - t) + b[i] * t));
  const bg = d.style.bg, dark = lum(bg) < 0.4;
  let fg = d.style.text; if (contrast(bg, fg) < 4.5) fg = dark ? [250, 250, 250] : [17, 17, 17];
  const accent = d.style.accent;
  const el = (tag, css, text) => { const e = document.createElement(tag); e.style.cssText = 'all: initial; box-sizing: border-box; display: block; font-family: inherit; font-size: inherit; font-weight: inherit; line-height: inherit; color: inherit; ' + css; if (text != null) e.textContent = text; return e; };
  const root = el('div', 'position: fixed; left: 0; top: 0; width: ' + d.W + 'px; height: ' + d.H + 'px; z-index: 2147483647; overflow: hidden;'
    + 'background: linear-gradient(135deg, ' + rgb(bg) + ' 0%, ' + rgb(mix(bg, accent, dark ? 0.22 : 0.12)) + ' 100%); color: ' + rgb(fg) + '; font-family: ' + d.style.bodyFont + ';');
  root.id = 'wgo-card';
  root.appendChild(el('div', 'position: absolute; right: -160px; bottom: -220px; width: 720px; height: 720px; border-radius: 50%; background: ' + rgb(accent, dark ? 0.28 : 0.16) + ';'));
  const frame = el('div', 'position: absolute; left: 668px; top: 150px; width: 640px; border-radius: 14px; overflow: hidden; background: #fff;'
    + 'box-shadow: 0 30px 70px ' + rgb([0, 0, 0], dark ? 0.5 : 0.22) + '; border: 1px solid ' + rgb(fg, 0.14) + ';');
  const bar = el('div', 'height: 26px; background: ' + (dark ? '#2a2a2e' : '#f1f1f3') + '; padding: 9px 12px;');
  for (let i = 0; i < 3; i++) bar.appendChild(el('span', 'display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 6px; background: ' + (dark ? '#55555c' : '#d4d4d8') + ';'));
  frame.appendChild(bar);
  const shot = el('img', 'width: 640px; height: 360px; display: block; object-fit: cover; object-position: top;'); shot.src = d.shot; frame.appendChild(shot);
  root.appendChild(frame);
  const col = el('div', 'position: absolute; left: 72px; top: 64px; bottom: 64px; width: 560px; display: flex; flex-direction: column;');
  // the brand at the top (its icon, and its name unless that's just the domain, which is at the bottom)
  const named = d.name && d.name.toLowerCase().replace(/^www\\./, '') !== d.domain.toLowerCase();
  if (d.icon || named) {
    const brand = el('div', 'display: flex; align-items: center; gap: 14px; font-family: ' + d.style.bodyFont + '; font-size: 24px; font-weight: 600; color: ' + rgb(fg, 0.8) + ';');
    if (d.icon) { const i = el('img', 'width: 44px; height: 44px; border-radius: 10px; object-fit: contain; display: block;'); i.src = d.icon; brand.appendChild(i); }
    if (named) brand.appendChild(el('span', 'display: block;', d.name));
    col.appendChild(brand);
  }
  const n = d.headline.length, size = n <= 28 ? 72 : n <= 45 ? 60 : n <= 60 ? 52 : 46;
  col.appendChild(el('div', 'margin-top: auto; font-family: ' + d.style.headingFont + '; font-weight: ' + Math.max(600, d.style.headingWeight) + '; font-size: ' + size + 'px; line-height: 1.08; letter-spacing: -0.01em;'
    + 'color: ' + rgb(fg) + '; display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden;', d.headline));
  if (d.subline) col.appendChild(el('div', 'margin-top: 22px; font-family: ' + d.style.bodyFont + '; font-size: 28px; line-height: 1.3; color: ' + rgb(fg, 0.75) + ';'
    + 'display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;', d.subline));
  const foot = el('div', 'margin-top: auto; padding-top: 28px; display: flex; align-items: center; gap: 16px; font-family: ' + d.style.bodyFont + '; font-size: 22px; color: ' + rgb(fg, 0.7) + ';');
  foot.appendChild(el('span', 'display: block; width: 64px; height: 8px; border-radius: 4px; background: ' + rgb(accent) + ';'));
  foot.appendChild(el('span', 'display: block;', d.domain));
  col.appendChild(foot);
  root.appendChild(col);
  document.body.appendChild(root);
  for (const c of Array.from(document.body.children)) if (c !== root) c.style.setProperty('visibility', 'hidden', 'important');
  window.scrollTo(0, 0);
  await Promise.all(Array.from(root.querySelectorAll('img')).map((i) => i.decode().catch(() => { i.style.display = 'none'; })));
  await document.fonts.ready;
  return true;
})(${JSON.stringify(d)})`;

/**
 * Shows a drawing over the page: the SVG is parsed as XML (nothing in it runs), only allowed elements and attributes
 * are copied into the page, and the brand's colours and fonts are CSS variables and classes it can use.
 */
const drawingScript = (d: object) => `(async (d) => {
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const rgb = (c, a = 1) => 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')';
  const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const mix = (a, b, t) => a.map((v, i) => Math.round(v * (1 - t) + b[i] * t));
  const bg = d.style.bg, dark = lum(bg) < 0.4;
  let ink = d.style.text; if (contrast(bg, ink) < 4.5) ink = dark ? [250, 250, 250] : [17, 17, 17];
  const accent = d.style.accent;
  const NS = 'http://www.w3.org/2000/svg';
  const ELEMENTS = new Set(['svg', 'g', 'defs', 'title', 'desc', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path', 'text', 'tspan',
    'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'marker', 'filter', 'fedropshadow', 'fegaussianblur']);
  const ATTRS = new Set(['id', 'class', 'style', 'viewbox', 'preserveaspectratio', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy', 'width', 'height',
    'd', 'points', 'transform', 'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray',
    'stroke-dashoffset', 'opacity', 'font-family', 'font-size', 'font-weight', 'font-style', 'letter-spacing', 'text-anchor', 'dominant-baseline', 'alignment-baseline',
    'dx', 'dy', 'offset', 'stop-color', 'stop-opacity', 'gradientunits', 'gradienttransform', 'spreadmethod', 'clip-path', 'clippathunits', 'mask', 'maskunits',
    'marker-start', 'marker-mid', 'marker-end', 'markerwidth', 'markerheight', 'markerunits', 'refx', 'refy', 'orient', 'filter', 'filterunits',
    'stddeviation', 'flood-color', 'flood-opacity', 'textlength', 'lengthadjust', 'visibility', 'display']);
  const VAR_ATTRS = new Set(['fill', 'stroke', 'stop-color', 'flood-color', 'font-family']);
  const bad = (v) => /url\\(\\s*['"]?(?!#)|javascript:|@import|expression\\s*\\(/i.test(v);
  const doc = new DOMParser().parseFromString(d.svg, 'image/svg+xml');
  const src = doc.documentElement;
  if (!src || src.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) throw new Error('the drawing isn’t valid SVG');
  const copy = (from) => {
    if (!ELEMENTS.has(from.localName.toLowerCase())) return null;
    const to = document.createElementNS(NS, from.localName);
    for (const a of Array.from(from.attributes)) {
      const name = a.localName.toLowerCase();
      if (a.namespaceURI || !ATTRS.has(name) || bad(a.value)) continue;
      // presentation attributes don't take var(): those go in style
      if (VAR_ATTRS.has(name) && a.value.includes('var(')) to.style.setProperty(name, a.value);
      else to.setAttribute(a.localName, a.value);
    }
    for (const c of Array.from(from.childNodes)) {
      if (c.nodeType === 3) to.appendChild(document.createTextNode(c.nodeValue));
      else if (c.nodeType === 1) { const k = copy(c); if (k) to.appendChild(k); }
    }
    return to;
  };
  const svg = copy(src);
  svg.setAttribute('width', String(d.W)); svg.setAttribute('height', String(d.H));
  if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', '0 0 ' + d.W + ' ' + d.H);
  svg.style.cssText = 'position: absolute; left: 0; top: 0; overflow: hidden;';
  const el = (tag, css, text) => { const e = document.createElement(tag); e.style.cssText = 'all: initial; box-sizing: border-box; display: block; font-family: inherit; font-size: inherit; font-weight: inherit; line-height: inherit; color: inherit; ' + css; if (text != null) e.textContent = text; return e; };
  const root = el('div', 'position: fixed; left: 0; top: 0; width: ' + d.W + 'px; height: ' + d.H + 'px; z-index: 2147483647; overflow: hidden;'
    + 'background: linear-gradient(135deg, ' + rgb(bg) + ' 0%, ' + rgb(mix(bg, accent, dark ? 0.16 : 0.07)) + ' 100%); color: ' + rgb(ink) + '; font-family: ' + d.style.bodyFont + ';');
  root.id = 'wgo-drawing';
  const vars = { '--bg': rgb(bg), '--ink': rgb(ink), '--muted': rgb(ink, 0.68), '--accent': rgb(accent), '--accent-soft': rgb(mix(bg, accent, dark ? 0.3 : 0.16)),
    '--surface': rgb(dark ? mix(bg, [255, 255, 255], 0.08) : mix(bg, [255, 255, 255], 0.7)), '--line': rgb(ink, 0.22), '--heading-font': d.style.headingFont, '--body-font': d.style.bodyFont };
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  const css = document.createElement('style');
  css.textContent = '#wgo-drawing svg { font-family: var(--body-font); fill: var(--ink); }'
    + '#wgo-drawing svg .heading { font-family: var(--heading-font); font-weight: ' + Math.max(600, d.style.headingWeight) + '; }'
    + '#wgo-drawing svg .body { font-family: var(--body-font); }';
  root.appendChild(css);
  root.appendChild(svg);
  const foot = el('div', 'position: absolute; left: 64px; right: 64px; bottom: 30px; display: flex; align-items: center; gap: 16px; font-size: 22px; color: ' + rgb(ink, 0.7) + ';');
  foot.appendChild(el('span', 'display: block; width: 64px; height: 8px; border-radius: 4px; background: ' + rgb(accent) + ';'));
  const named = d.name && d.name.toLowerCase().replace(/^www\\./, '') !== d.domain.toLowerCase();
  if (d.icon) { const i = el('img', 'width: 32px; height: 32px; border-radius: 7px; object-fit: contain; display: block;'); i.src = d.icon; foot.appendChild(i); }
  if (named) foot.appendChild(el('span', 'display: block; font-weight: 600; color: ' + rgb(ink, 0.85) + ';', d.name));
  foot.appendChild(el('span', 'display: block;', d.domain));
  root.appendChild(foot);
  document.body.appendChild(root);
  for (const c of Array.from(document.body.children)) if (c !== root) c.style.setProperty('visibility', 'hidden', 'important');
  window.scrollTo(0, 0);
  await Promise.all(Array.from(root.querySelectorAll('img')).map((i) => i.decode().catch(() => { i.style.display = 'none'; })));
  await document.fonts.ready;
  return true;
})(${JSON.stringify(d)})`;

interface FullPage extends Page { setBypassCSP?(on: boolean): Promise<void>; screenshot(opts: { type: 'jpeg'; quality: number }): Promise<Uint8Array> }

/** Opens headless Chromium for one site's pages. */
export async function openRenderer(origin: string): Promise<Renderer> {
  const siteHost = new URL(origin).hostname;
  const { browser, ua } = await launchBrowser({ width: W, height: H, deviceScaleFactor: SCALE, isMobile: false, hasTouch: false, isLandscape: true });
  const dns = new Map<string, Promise<boolean>>();
  return {
    render: (url, spec, brand) => renderOne(browser, ua, dns, siteHost, url, spec, brand),
    close: () => browser.close(),
  };
}

async function renderOne(browser: Browser, ua: string, dns: Map<string, Promise<boolean>>, siteHost: string, url: string, spec: ImageSpec, brand: CardBrand): Promise<Rendered> {
  const page = (await browser.newPage()) as FullPage;
  try {
    await page.setUserAgent(ua);
    await page.setBypassCSP?.(true); // the card's images are data: URLs, which a site's img-src may not allow
    await guardPage(page, dns, (u, req) => !isWgoRequest(u, siteHost) && (!req.isNavigationRequest() || sameSite(u.hostname, siteHost)));
    const res = await page.goto(url, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
    if (!res) throw new Error('the page didn’t load');
    if (res.status() >= 400) throw new Error(`the page answered ${res.status()}`);
    if (!/text\/html|xhtml/i.test(res.headers()['content-type'] ?? '')) throw new Error('it isn’t an HTML page');
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    // accept the cookie banner first (the site then shows what visitors see), and hide whatever overlay is left
    await acceptCookies(page);
    await page.evaluate(HIDE_OVERLAYS).catch(() => 0);
    if (spec.kind === 'screenshot' && spec.focus) await page.evaluate(focusScript(spec.focus)).catch(() => false);
    await new Promise((r) => setTimeout(r, 400));
    if (spec.kind === 'screenshot') return done(await page.screenshot({ type: 'jpeg', quality: 85 }));
    if (spec.kind === 'drawing') {
      if (!spec.svg) throw new Error('nothing was drawn');
      const style = withBrand(await page.evaluate<SiteStyle>(STYLE), brand.style);
      await page.evaluate(drawingScript({ W, H, style, svg: spec.svg, icon: brand.icon, name: brand.name || style.siteName || brand.domain, domain: brand.domain }));
      await new Promise((r) => setTimeout(r, 200));
      return done(await page.screenshot({ type: 'jpeg', quality: 92 }));
    }
    const shot = await page.screenshot({ type: 'jpeg', quality: 70 });
    const style = withBrand(await page.evaluate<SiteStyle>(STYLE), brand.style);
    await page.evaluate(cardScript({
      W, H, style, shot: `data:image/jpeg;base64,${Buffer.from(shot).toString('base64')}`, icon: brand.icon,
      name: brand.name || style.siteName || brand.domain, domain: brand.domain, headline: spec.headline, subline: spec.subline,
    }));
    await new Promise((r) => setTimeout(r, 200));
    return done(await page.screenshot({ type: 'jpeg', quality: 90 }));
  } finally {
    await page.close().catch(() => undefined);
  }
}
const done = (bytes: Uint8Array): Rendered => ({ bytes, mime: 'image/jpeg', width: Math.round(W * SCALE), height: Math.round(H * SCALE) });

/** Seam for tests: the browser. */
export const seam: { open: (origin: string) => Promise<Renderer> } = { open: openRenderer };

// ---------------------------------------------------------------- storing

const imageKey = (pid: string, ext: string) => `outreach/project_id=${pid}/${randomUUID()}.${ext}`;
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

async function store(pid: string, r: Rendered): Promise<string> {
  const key = imageKey(pid, EXT[r.mime] ?? 'jpg');
  await location().put(key, r.bytes);
  return key;
}

/** Deletes a stored image when no post uses it any more. */
async function release(pid: string, key: string | undefined): Promise<void> {
  if (!key) return;
  const [used] = await query<{ n: string }>(`SELECT count(*) AS n FROM outreach_posts WHERE project_id = $1 AND image->>'key' = $2`, [pid, key]);
  if (Number(used?.n ?? 0) === 0) await location().remove([key]).catch(() => undefined);
}

/** The project's images, for the maintenance job's purge of a deleted project. */
export async function purgeOutreachImages(pid: string): Promise<void> {
  const files = await location().list(`outreach/project_id=${pid}/`).catch(() => []);
  if (files.length) await location().remove(files.map((f) => f.key));
}

const toImage = (key: string, kind: OutreachImageKind, r: Pick<Rendered, 'mime' | 'width' | 'height'>, spec: Partial<ImageSpec> & { alt: string; source?: string }): OutreachImage => ({
  key, kind, mime: r.mime, width: r.width || null, height: r.height || null, alt: spec.alt,
  headline: spec.headline || null, subline: spec.subline || null, focus: spec.focus || null, ask: spec.ask || null, source: spec.source || null,
});

async function brandOf(pid: string, origin: string): Promise<CardBrand> {
  const [s, [site], [project], style] = await Promise.all([
    aiSettings(pid), query<{ icon: string | null }>('SELECT icon FROM project_sites WHERE project_id = $1', [pid]),
    query<{ name: string }>('SELECT name FROM projects WHERE id = $1', [pid]),
    brandStyleFor(pid),
  ]);
  return { name: s.brand || project?.name || '', domain: new URL(origin).hostname.replace(/^www\./, ''), icon: site?.icon ?? null, ...(style ? { style } : {}) };
}

/**
 * Renders the images of a batch's ideas and puts each on the idea's posts (in the batch's function). When images are
 * off, or the browser can't start, the posts stay without one (the error is on the posts). Never throws.
 */
export async function renderIdeaImages(pid: string, batchId: string, ideas: Array<{ suggestionId: string; path: string; spec: ImageSpec | null }>): Promise<void> {
  const want = ideas.filter((i): i is { suggestionId: string; path: string; spec: ImageSpec } => !!i.spec);
  if (!want.length) return;
  try {
    if ((await outreachSettings(pid)).images === 'off') return;
  } catch { return; }
  const where = (sid: string): Where => ['project_id = $1 AND batch_id = $2 AND suggestion_id = $3', [pid, batchId, sid]];
  for (const i of want) {
    const [w, p] = where(i.suggestionId);
    await execute(`UPDATE outreach_posts SET image_status = 'rendering', image_error = NULL, image_request = $4::jsonb WHERE ${w}`, [...p, JSON.stringify(i.spec)]);
  }
  await renderAll(pid, want.map((i) => ({ path: i.path, spec: i.spec, where: where(i.suggestionId) })));
}

type Where = [string, unknown[]];

async function renderAll(pid: string, jobs: Array<{ path: string; spec: ImageSpec; where: Where }>): Promise<void> {
  const fail = async (where: Where, message: string) =>
    execute(`UPDATE outreach_posts SET image_status = 'failed', image_error = $${where[1].length + 1} WHERE ${where[0]}`, [...where[1], message.slice(0, 300)]).catch(() => 0);
  const origin = await siteOrigin(pid).catch(() => null);
  if (!origin) {
    for (const j of jobs) await fail(j.where, 'WGO doesn’t know the site’s address yet, so it can’t picture its pages');
    return;
  }
  let renderer: Renderer;
  try {
    renderer = await seam.open(origin);
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'outreach images: the browser didn’t start', projectId: pid, error: String(err).slice(0, 300) }));
    for (const j of jobs) await fail(j.where, 'The browser that makes images didn’t start. Try again, or upload an image');
    return;
  }
  try {
    const brand = await brandOf(pid, origin);
    for (const j of jobs) {
      try {
        const r = await renderer.render(new URL(j.path, origin).toString(), j.spec, brand);
        const key = await store(pid, r);
        const n = j.where[1].length;
        await execute(
          `UPDATE outreach_posts SET image = $${n + 1}::jsonb, image_status = NULL, image_error = NULL, image_request = NULL, updated_at = now() WHERE ${j.where[0]}`,
          [...j.where[1], JSON.stringify(toImage(key, j.spec.kind, r, j.spec))]);
      } catch (err) {
        await fail(j.where, `Couldn’t picture ${j.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    await renderer.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------- one post (the dashboard, owners)

interface ImageRow { status: string; link: string | null; finding_path: string | null; image: OutreachImage | null; image_status: string | null; image_request: ImageSpec | null }

async function imageRow(pid: string, id: string): Promise<ImageRow> {
  const [r] = isUuid(id) ? await query<ImageRow>('SELECT status, link, finding_path, image, image_status, image_request FROM outreach_posts WHERE project_id = $1 AND id = $2', [pid, id]) : [];
  if (!r) throw new HttpError(404, 'Post not found');
  return r;
}
const openOnly = (r: ImageRow) => { if (r.status !== 'open') throw new HttpError(409, `That post was ${r.status} already`); };
/** The page a post leads to. */
const pathOf = (r: Pick<ImageRow, 'link' | 'finding_path'>) => { try { return r.link ? new URL(r.link).pathname : r.finding_path ?? '/'; } catch { return '/'; } };

/** GET …/outreach/posts/{id}/image (members): the image as a data URL. */
export async function imageData(pid: string, id: string): Promise<{ image: string }> {
  const r = await imageRow(pid, id);
  if (!r.image) throw new HttpError(404, 'That post has no image');
  const bytes = await location().get(r.image.key);
  if (!bytes) throw new HttpError(404, 'The image file is gone');
  return { image: `data:${r.image.mime};base64,${Buffer.from(bytes).toString('base64')}` };
}

/** The bytes to send to Buffer, or null without an image. */
export async function imageBytes(image: OutreachImage | null): Promise<{ bytes: Uint8Array; mime: string; filename: string; alt: string } | null> {
  if (!image) return null;
  const bytes = await location().get(image.key);
  if (!bytes) throw new HttpError(409, 'The post’s image file is gone: remove the image or make a new one');
  return { bytes, mime: image.mime, filename: image.key.split('/').pop()!, alt: image.alt };
}

let lambda: LambdaClient | undefined;

/** POST …/outreach/posts/{id}/image {kind, headline?, subline?, focus?, alt?} (owners): makes the image again, in the background. */
export async function requestImage(pid: string, id: string, body: Record<string, unknown>): Promise<void> {
  const r = await imageRow(pid, id);
  openOnly(r);
  if (r.image_status === 'rendering') throw new HttpError(409, 'An image is being made for that post already');
  const spec = vetImage(body, (t) => !/https?:\/\/|www\./i.test(t), r.image?.alt || (typeof body.ask === 'string' ? body.ask : ''));
  if (!spec) {
    throw new HttpError(400, body.kind === 'card' ? 'A card needs a headline (3 to 70 characters, no links)'
      : body.kind === 'drawing' && body.svg ? `The SVG can’t be shown: one <svg> of at most ${MAX_SVG} characters, plain shapes and text only (no scripts, styles, images, links or outside url()), and no links, competitors or personal data in its text`
        : body.kind === 'drawing' ? `Say what to draw (3 to ${MAX_ASK} characters, no links)` : 'kind is card, screenshot or drawing');
  }
  if (!(await siteOrigin(pid))) throw new HttpError(409, 'WGO doesn’t know the site’s address yet, so it can’t picture its pages');
  // in a Lambda the image must be made in SiteReviewFunction: this one freezes once it has answered (see outreachPosts dispatch)
  if (!process.env.SITE_REVIEW_FUNCTION && process.env.AWS_LAMBDA_FUNCTION_NAME) {
    console.error(`${process.env.AWS_LAMBDA_FUNCTION_NAME} has no SITE_REVIEW_FUNCTION to make images in`);
    throw new HttpError(502, 'Couldn’t start making the image. Try again later');
  }
  await execute(`UPDATE outreach_posts SET image_status = 'rendering', image_error = NULL, image_request = $3::jsonb, updated_at = now() WHERE project_id = $1 AND id = $2`,
    [pid, id, JSON.stringify(spec)]);
  const fn = process.env.SITE_REVIEW_FUNCTION;
  if (!fn) {
    void runImageRequest(pid, id).catch((err) => console.error('outreach image failed', err));
    return;
  }
  try {
    lambda ??= new LambdaClient({});
    await lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ mode: 'outreach_image', projectId: pid, id })) }));
  } catch (err) {
    await execute(`UPDATE outreach_posts SET image_status = 'failed', image_error = 'Couldn’t start. Try again' WHERE project_id = $1 AND id = $2`, [pid, id]);
    throw err;
  }
}

/**
 * In SiteReviewFunction: the image one post asked for. A drawing asked for in words is written by the model first.
 * The old image is replaced once the new one is stored.
 */
export async function runImageRequest(pid: string, id: string, deps?: import('./outreachPosts').Deps): Promise<void> {
  const r = await imageRow(pid, id);
  if (r.image_status !== 'rendering' || !r.image_request) return;
  const old = r.image?.key;
  const spec = r.image_request;
  if (spec.kind === 'drawing' && !spec.svg) {
    try {
      const drawn = await (await import('./outreachPosts')).writeDrawing(pid, id, spec.ask ?? '', deps);
      Object.assign(spec, drawn, { alt: drawn.alt || spec.alt });
    } catch (err) {
      const message = err instanceof HttpError ? err.message : `The model couldn’t draw it: ${err instanceof Error ? err.message : String(err)}`;
      await execute(`UPDATE outreach_posts SET image_status = 'failed', image_error = $3 WHERE project_id = $1 AND id = $2`, [pid, id, message.slice(0, 300)]);
      return;
    }
  }
  await renderAll(pid, [{ path: pathOf(r), spec, where: ['project_id = $1 AND id = $2', [pid, id]] }]);
  if (old && (await imageRow(pid, id)).image?.key !== old) await release(pid, old);
}

/** What kind of image the bytes are (by their first bytes), or null. */
export function sniff(b: Uint8Array): string | null {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}

/** Width and height of a PNG, JPEG or GIF (null when it can't tell). */
export function dimensions(b: Uint8Array, mime: string): { width: number; height: number } | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    if (mime === 'image/png') return { width: v.getUint32(16), height: v.getUint32(20) };
    if (mime === 'image/gif') return { width: v.getUint16(6, true), height: v.getUint16(8, true) };
    if (mime === 'image/jpeg') {
      for (let i = 2; i + 9 < b.length;) {
        if (b[i] !== 0xff) return null;
        const m = b[i + 1], len = v.getUint16(i + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: v.getUint16(i + 7), height: v.getUint16(i + 5) };
        i += 2 + len;
      }
    }
  } catch { /* too short */ }
  return null;
}

/** PUT …/outreach/posts/{id}/image {data (a data URL or base64), alt?} (owners): an image of the owner's own. */
export async function uploadImage(pid: string, id: string, body: { data?: unknown; url?: unknown; alt?: unknown }): Promise<void> {
  const r = await imageRow(pid, id);
  openOnly(r);
  if (r.image_status === 'rendering') throw new HttpError(409, 'An image is being made for that post: wait for it, then replace it');
  let bytes: Uint8Array, source: string | undefined;
  if (typeof body.url === 'string' && body.url) {
    source = body.url;
    bytes = await fetchImage(body.url);
  } else {
    const raw = typeof body.data === 'string' ? body.data.replace(/^data:[^,]*,/, '') : '';
    bytes = new Uint8Array(Buffer.from(raw, 'base64'));
  }
  if (!bytes.length) throw new HttpError(400, 'Attach an image');
  if (bytes.length > MAX_UPLOAD_BYTES) throw new HttpError(400, `The image is too large: at most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  const mime = sniff(bytes);
  if (!mime) throw new HttpError(400, 'Use a PNG, JPEG, GIF or WebP image');
  const dim = dimensions(bytes, mime);
  const key = await store(pid, { bytes, mime, width: dim?.width ?? 0, height: dim?.height ?? 0 });
  const alt = one(body.alt, MAX_ALT) || r.image?.alt || '';
  await execute(`UPDATE outreach_posts SET image = $3::jsonb, image_status = NULL, image_error = NULL, image_request = NULL, updated_at = now() WHERE project_id = $1 AND id = $2`,
    [pid, id, JSON.stringify(toImage(key, 'upload', { mime, width: dim?.width ?? 0, height: dim?.height ?? 0 }, { alt, source }))]);
  await release(pid, r.image?.key);
}

const FETCH_MS = 15_000, MAX_REDIRECTS = 3;
/** Seam for tests: whether a host may be fetched (only names that resolve to public addresses), and on which ports. */
export const urlSeam = { publicHost: (host: string) => publicAddress(host, new Map()), ports: new Set(['80', '443']) };

/**
 * An image from a public http(s) URL (an assistant's photo, from Wikimedia Commons say): every hop of a redirect must
 * resolve to public addresses, the default ports only, no credentials, at most MAX_UPLOAD_BYTES read.
 */
async function fetchImage(raw: string): Promise<Uint8Array> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new HttpError(400, 'That isn’t a URL'); }
  const signal = AbortSignal.timeout(FETCH_MS);
  for (let hop = 0; ; hop++) {
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || (url.port && !urlSeam.ports.has(url.port))) {
      throw new HttpError(400, 'Use an http or https URL on the default port, without a user name');
    }
    if (!(await urlSeam.publicHost(url.hostname))) throw new HttpError(400, `Can’t fetch from ${url.hostname}: it isn’t a public address`);
    let res: Response;
    try {
      res = await fetch(url, { redirect: 'manual', signal, headers: { 'User-Agent': 'WGO-outreach/1.0 (+https://github.com/ljacobsson/wgo-analytics)', Accept: 'image/*' } });
    } catch (err) {
      throw new HttpError(400, `Couldn’t fetch the image: ${err instanceof Error && err.name === 'TimeoutError' ? 'it took too long' : 'the address didn’t answer'}`);
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      if (hop >= MAX_REDIRECTS) throw new HttpError(400, 'The image URL redirects too many times');
      url = new URL(res.headers.get('location')!, url);
      continue;
    }
    if (!res.ok || !res.body) throw new HttpError(400, `The image URL answered ${res.status}`);
    if (Number(res.headers.get('content-length') ?? 0) > MAX_UPLOAD_BYTES) throw new HttpError(400, `The image is too large: at most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB. Use a smaller version (for Wikimedia Commons, a thumbnail such as …/1600px-…)`);
    const chunks: Uint8Array[] = [];
    let n = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > MAX_UPLOAD_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(400, `The image is too large: at most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB. Use a smaller version (for Wikimedia Commons, a thumbnail such as …/1600px-…)`);
      }
      chunks.push(value);
    }
    return new Uint8Array(Buffer.concat(chunks));
  }
}

/** PATCH …/outreach/posts/{id} {alt}: the image's alt text (owners). */
export async function setAlt(pid: string, id: string, alt: unknown): Promise<void> {
  const r = await imageRow(pid, id);
  openOnly(r);
  if (!r.image) throw new HttpError(409, 'That post has no image');
  await execute(`UPDATE outreach_posts SET image = $3::jsonb, updated_at = now() WHERE project_id = $1 AND id = $2`, [pid, id, JSON.stringify({ ...r.image, alt: one(alt, MAX_ALT) })]);
}

/** DELETE …/outreach/posts/{id}/image (owners): the post goes without an image. */
export async function removeImage(pid: string, id: string): Promise<void> {
  const r = await imageRow(pid, id);
  openOnly(r);
  await execute(`UPDATE outreach_posts SET image = NULL, image_status = NULL, image_error = NULL, image_request = NULL, updated_at = now() WHERE project_id = $1 AND id = $2`, [pid, id]);
  await release(pid, r.image?.key);
}
