/**
 * Cookie banners: finding a banner's "accept all" button in a page, for the Instant Demo's visitors (who press it like
 * a person, lib/demo/visitor.ts) and before every screenshot of a site (acceptCookies), so a picture shows the page
 * and not the banner. Runs in the page, so the search is plain JavaScript in a string (see ICON_CANDIDATES in
 * lib/screenshot.ts for why). No imports: lib/screenshot.ts and the demo both use it.
 */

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
 * Finds a cookie banner's "accept all" button. A button counts when it is a consent manager's own (CMP_ACCEPT), or
 * says only "Accept all" or the like (ACCEPT_TEXT) inside an element named like a cookie banner. Open shadow roots are
 * searched too (some consent managers draw in one). 'locate' scrolls it into view and returns its box and label (the
 * demo's visitor then presses it); 'click' clicks it in the page and returns its label. Null when there's none.
 */
export const acceptCookiesScript = (act: 'locate' | 'click') => `(() => {
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const shown = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05; };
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
  const label = text(found).slice(0, 60) || 'Accept cookies';
  ${act === 'click' ? `found.click();
  return label;` : `found.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const r = found.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height, text: label };`}
})()`;

const CLICK_ACCEPT = acceptCookiesScript('click');
/** A banner's script often shows it a moment after the page loads. */
const POLL_MS = 700;
/** After the click: banners fade out, and some reload the page. */
const AFTER_MS = 1_200;

/**
 * Accepts the page's cookie banner, when it has one, before a screenshot: looks now and once more a moment later,
 * then waits for the banner to go. Whether it accepted one. Never throws. `tries: 1` when the browser already accepted
 * this site's banner (its cookie keeps the banner away), so pages without one cost no wait.
 */
export async function acceptCookies(page: { evaluate<T>(expression: string): Promise<T> }, o: { tries?: number } = {}): Promise<boolean> {
  const tries = o.tries ?? 2;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, POLL_MS));
    const hit = await page.evaluate<string | null>(CLICK_ACCEPT).catch(() => null);
    if (hit) {
      await new Promise((r) => setTimeout(r, AFTER_MS));
      return true;
    }
  }
  return false;
}
