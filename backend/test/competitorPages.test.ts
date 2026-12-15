/**
 * Competitor watch without the network or the model (lib/competitors/pages.ts and prompt.ts verifyReading): which
 * pages a check reads, a page's text, what changed between two reads, prices, and what holds up of the model's reading.
 */
import { describe, expect, it } from 'vitest';
import { diffText, htmlText, newPaths, planPages, priceChange, prices, quoteOn, readable, roleOf, segments, textHash } from '../src/lib/competitors/pages';
import { checkMessage, verifyReading, type CheckInput } from '../src/lib/competitors/prompt';
import { originOf, sameOrigin } from '../src/lib/competitors';

describe('roleOf', () => {
  it('reads a page’s kind from its path', () => {
    expect(roleOf('/')).toBe('home');
    expect(roleOf('/en')).toBe('home');
    expect(roleOf('/pricing')).toBe('pricing');
    expect(roleOf('/sv/priser')).toBe('pricing');
    expect(roleOf('/features/api')).toBe('features');
    expect(roleOf('/integrations')).toBe('integrations');
    expect(roleOf('/blog/our-new-thing')).toBe('news');
    expect(roleOf('/changelog')).toBe('news');
    expect(roleOf('/customers/acme')).toBe('customers');
    expect(roleOf('/vs/rival')).toBe('compare');
    expect(roleOf('/about-us')).toBe('about');
    expect(roleOf('/something')).toBe('other');
    // a word that only contains a role's word isn't one
    expect(roleOf('/appsterdam')).toBe('other');
  });
  it('leaves out legal pages, accounts, feeds and files', () => {
    expect(readable('/privacy')).toBe(false);
    expect(readable('/blog/tag/news')).toBe(false);
    expect(readable('/cart')).toBe(false);
    expect(readable('/brochure.pdf')).toBe(false);
    expect(readable('/login')).toBe(false);
    expect(readable('/pricing')).toBe(true);
    expect(readable('/pricing', ['/pricing'])).toBe(false);
  });
});

describe('planPages', () => {
  const sitemap = ['/', '/pricing', '/pricing/enterprise', '/features', '/features/a', '/features/b', '/features/c', '/features/d', '/blog', '/blog/post-1',
    '/integrations', '/customers', '/about', '/privacy', '/careers', '/random'];
  it('reads the home page and one or two pages of each kind, index pages first', () => {
    const p = planPages({ pinned: [], kept: [], sitemap, previousSitemap: null, links: [], robots: null, maxPages: 12 });
    expect(p[0]).toMatchObject({ path: '/', chosenBy: 'home' });
    const paths = p.map((x) => x.path);
    expect(paths).toEqual(expect.arrayContaining(['/pricing', '/features', '/integrations', '/blog', '/customers', '/about']));
    expect(paths).not.toContain('/privacy');
    expect(paths).not.toContain('/careers');
    expect(paths.filter((x) => x.startsWith('/features')).length).toBeLessThanOrEqual(3);
    expect(p.length).toBeLessThanOrEqual(12);
  });
  it('keeps the pages it read last time, adds new ones from the sitemap, and the owner’s first', () => {
    const p = planPages({
      pinned: ['/special'], kept: ['/', '/features/d', '/pricing'], sitemap: [...sitemap, '/integrations/hubspot'], previousSitemap: sitemap, links: [], robots: null, maxPages: 6,
    });
    expect(p.map((x) => [x.path, x.chosenBy])).toEqual([
      ['/special', 'pinned'], ['/', 'home'], ['/features/d', 'kept'], ['/pricing', 'kept'], ['/integrations/hubspot', 'new'], ['/pricing/enterprise', 'sitemap'],
    ]);
  });
  it('takes the home page’s links without a sitemap, and skips what robots.txt disallows', () => {
    const p = planPages({ pinned: [], kept: [], sitemap: [], previousSitemap: null, links: ['/pricing', '/features', '/secret/x'], robots: 'User-agent: *\nDisallow: /features', maxPages: 10 });
    expect(p.map((x) => x.path)).toEqual(['/', '/pricing']);
  });
  it('says nothing is new when the sitemap was rebuilt', () => {
    const before = Array.from({ length: 60 }, (_, i) => `/old/${i}`);
    const after = Array.from({ length: 80 }, (_, i) => `/new/${i}`);
    expect(newPaths(after, before)).toEqual([]);
    expect(newPaths(['/a', '/pricing/new', '/blog/x'], ['/a'])).toEqual(['/pricing/new', '/blog/x']);
    expect(newPaths(['/a', '/b'], null)).toEqual([]);
  });
});

describe('a page’s text', () => {
  const html = `<html><head><title>Acme &amp; Co — Pricing</title><meta name="description" content="Plans for teams"><style>.x{}</style></head>
    <body><nav><a href="/features">Features</a><a href="https://other.example/x">x</a></nav><h1>Simple pricing</h1>
    <p>Pro costs $29/month. Billed yearly.</p><ul><li>Unlimited projects</li><li>SSO</li></ul><script>var s = "hidden";</script>
    <footer>© 2026 Acme</footer></body></html>`;
  it('keeps blocks on their own lines, without scripts, and the links', () => {
    const t = htmlText(html, 'https://acme.example/pricing');
    expect(t.title).toBe('Acme & Co — Pricing');
    expect(t.description).toBe('Plans for teams');
    expect(t.headings).toEqual(['Simple pricing']);
    expect(t.text).not.toContain('hidden');
    expect(t.text.split('\n')).toEqual(expect.arrayContaining(['Simple pricing', 'Pro costs $29/month. Billed yearly.', 'Unlimited projects', 'SSO']));
    expect(t.links).toEqual(['https://acme.example/features', 'https://other.example/x']);
  });
  it('splits sentences, and ignores noise when hashing', () => {
    expect(segments('Pro costs $29. Billed yearly.\nSSO')).toEqual(['Pro costs $29.', 'Billed yearly.', 'SSO']);
    expect(textHash('Pricing\n© 2025 Acme\nUpdated 3 days ago')).toBe(textHash('Pricing\n© 2026 Acme\nUpdated 5 days ago'));
    expect(textHash('Pro costs $29.')).not.toBe(textHash('Pro costs $39.'));
  });
  it('diffs two reads by sentence: what was removed and added, not what moved', () => {
    const a = 'Simple pricing\nPro costs $29/month. Billed yearly.\nUnlimited projects\nSSO\nFree trial';
    const b = 'Simple pricing\nPro costs $39/month. Billed yearly.\nSSO\nUnlimited projects\nAudit log';
    expect(diffText(a, b)).toEqual({ removed: ['Pro costs $29/month.', 'Free trial'], added: ['Pro costs $39/month.', 'Audit log'] });
    expect(diffText(a, a)).toEqual({ removed: [], added: [] });
  });
});

describe('prices', () => {
  it('finds prices as written, in several currencies', () => {
    expect(prices('Pro $29/month, Team $99 per user. Workshop SEK 650. Mug 249 kr. Lamp €1,299.00 or 49:- a month')).toEqual(
      ['$29/month', '$99 per user', 'SEK 650', '249 kr', '€1,299.00', '49:- a month']);
    expect(prices('We have 300 customers in 12 countries')).toEqual([]);
  });
  it('says which prices came and went', () => {
    expect(priceChange(['$29/month', '$99'], ['$39/month', '$99'])).toEqual({ before: ['$29/month'], after: ['$39/month'] });
    expect(priceChange(['$29'], ['$29'])).toBeNull();
  });
});

describe('quotes', () => {
  it('finds a quote word for word or nearly', () => {
    const text = 'Trusted by 10,000 teams worldwide.\nShip faster with “Autopilot” — our new AI agent.';
    expect(quoteOn('trusted by 10,000 teams', text)).toBe(true);
    expect(quoteOn('Ship faster with "Autopilot"', text)).toBe(true);
    expect(quoteOn('Ship faster with Autopilot, our brand new AI agent', text)).toBe(true);
    expect(quoteOn('Trusted by a million teams', text)).toBe(false);
  });
});

describe('competitor websites', () => {
  it('reads a website as typed', () => {
    expect(originOf('acme.com')).toBe('https://acme.com');
    expect(originOf('https://www.Acme.com/en?x=1')).toBe('https://www.acme.com');
    expect(originOf('http://acme.com:8080/')).toBe('http://acme.com:8080');
    expect(originOf('localhost')).toBeNull();
    expect(originOf('127.0.0.1')).toBeNull();
    expect(originOf('ftp://acme.com')).toBeNull();
    expect(originOf('not a site')).toBeNull();
    expect(sameOrigin('https://www.acme.com', 'https://acme.com')).toBe(true);
  });
});

describe('verifyReading', () => {
  const brand = { name: 'Brand', description: 'We sell lamps', customers: '', origin: 'https://brand.example', pages: [], context: '' };
  const competitor = { name: 'Acme', origin: 'https://acme.example', focus: null };
  const pricing = 'Simple pricing\nPro costs $39/month. Billed yearly.\nAudit log for every plan.';
  it('keeps a first check’s items only when their quote is on their page', () => {
    const i: CheckInput = { brand, competitor, baseline: true, ledger: [], summary: null, newPages: [], gonePages: [],
      pages: [{ ref: 'p1', url: 'https://acme.example/pricing', role: 'pricing', title: 'Pricing', text: pricing, diff: null }] };
    const r = verifyReading({ summary: 'Acme sells software.', items: [
      { key: 'Pricing Pro Plan', kind: 'pricing', text: 'Pro is $39 a month, billed yearly.', quote: 'Pro costs $39/month', page: 'p1', importance: 'high', why: 'Cheaper than you.', you: 'lack' },
      { key: 'made-up', kind: 'claim', text: 'Number one in Europe.', quote: 'The number one in Europe', page: 'p1', importance: 'high', why: 'x', you: 'unknown' },
      { key: 'elsewhere', kind: 'product', text: 'Audit log.', quote: 'Audit log for every plan', page: 'p9', importance: 'low', why: 'x', you: 'have' },
    ] }, i);
    expect(r.items).toEqual([expect.objectContaining({ key: 'pricing-pro-plan', url: 'https://acme.example/pricing', quote: 'Pro costs $39/month', you: 'lack' })]);
    expect(r.dropped).toBe(2);
    expect(r.summary).toBe('Acme sells software.');
  });
  it('keeps a later check’s changes that hold up: quotes in the added text, keys the ledger has, removals from changed pages', () => {
    const i: CheckInput = {
      brand, competitor, baseline: false, summary: 'Acme sells software.', newPages: [], gonePages: [],
      ledger: [
        { key: 'pricing-pro', kind: 'pricing', text: 'Pro is $29 a month.', url: 'https://acme.example/pricing' },
        { key: 'offer-trial', kind: 'offer', text: 'A 14-day free trial.', url: 'https://acme.example/pricing' },
        { key: 'customer-x', kind: 'customer', text: 'X uses it.', url: 'https://acme.example/customers' },
      ],
      pages: [{ ref: 'p1', url: 'https://acme.example/pricing', role: 'pricing', title: 'Pricing', text: pricing,
        diff: { removed: ['Pro costs $29/month.', 'Free 14-day trial.'], added: ['Pro costs $39/month.', 'Audit log for every plan.'] } }],
    };
    const r = verifyReading({ summary: null, items: [
      { change: 'changed', key: 'pricing-pro', kind: 'pricing', text: 'Pro is $39 a month.', quote: 'Pro costs $39/month', page: 'p1', importance: 'high', why: 'Up $10.', you: 'unknown' },
      { change: 'removed', key: 'offer-trial', kind: 'offer', text: 'A 14-day free trial.', quote: null, page: 'p1', importance: 'high', why: 'No trial.', you: 'have' },
      // its page wasn't read as changed: not removed
      { change: 'removed', key: 'customer-x', kind: 'customer', text: 'X uses it.', quote: null, page: 'p1', importance: 'low', why: 'x', you: 'unknown' },
      // "changed" to a key the ledger doesn't have: added
      { change: 'changed', key: 'feature-audit-log', kind: 'product', text: 'An audit log on every plan.', quote: 'Audit log for every plan', page: 'p1', importance: 'medium', why: 'New.', you: 'lack' },
      // in the page, but not in what was added: not a change
      { change: 'added', key: 'heading', kind: 'positioning', text: 'Simple pricing.', quote: 'Simple pricing', page: 'p1', importance: 'low', why: 'x', you: 'unknown' },
    ] }, i);
    expect(r.changes.map((c) => [c.type, c.key])).toEqual([['changed', 'pricing-pro'], ['removed', 'offer-trial'], ['added', 'feature-audit-log']]);
    expect(r.changes[1]).toMatchObject({ text: 'A 14-day free trial.', quote: null, url: 'https://acme.example/pricing' });
    expect(r.dropped).toBe(2);
  });
  it('sends the model the changed lines of a changed page, not the whole page, and the data as untrusted', () => {
    const m = checkMessage({
      brand, competitor, baseline: false, summary: null, ledger: [], newPages: [], gonePages: [],
      pages: [{ ref: 'p1', url: 'https://acme.example/pricing', role: 'pricing', title: 'Pricing', text: 'SECRET WHOLE PAGE', diff: { removed: ['a'], added: ['b'] } }],
    });
    expect(m).toContain('<untrusted_data source="competitor_pages">');
    expect(m).not.toContain('SECRET WHOLE PAGE');
    expect(m).toContain('"addedText": "b"');
  });
});
