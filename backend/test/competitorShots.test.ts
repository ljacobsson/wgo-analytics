/**
 * Competitor watch's screenshots without the network or the model: which of a check's pages are shot
 * (lib/competitors/shots.ts planShots), and where the digest's [[s1]] markers place them (prompt.ts placeShots).
 */
import { describe, expect, it } from 'vitest';
import type { CompetitorChange, CompetitorPage } from '../src/contract';
import { planShots } from '../src/lib/competitors/shots';
import { digestMessage, placeShots, type DigestInput, type ShotRef } from '../src/lib/competitors/prompt';

const page = (path: string, role: CompetitorPage['role'], extra: Partial<CompetitorPage> = {}): CompetitorPage => ({
  url: `https://acme.example${path}`, path, role, chosenBy: 'kept', status: 200, title: null, changed: null, rendered: false, error: null, ...extra,
});
const change = (url: string, extra: Partial<CompetitorChange>): CompetitorChange => ({
  type: 'added', key: 'k', kind: 'product', before: null, after: 'x', quote: null, url, importance: 'medium', why: 'y', you: 'unknown', ...extra,
});

describe('planShots', () => {
  const pages = [
    page('/', 'home'), page('/blog', 'news'), page('/pricing', 'pricing'), page('/features', 'features'), page('/shop', 'features'),
    page('/broken', 'customers', { status: 500, error: 'HTTP 500' }),
  ];

  it('on a first look shoots the home, pricing and product pages, at the top', () => {
    expect(planShots(pages, { baseline: true, changes: [], prices: [] })).toEqual([
      { path: '/', url: 'https://acme.example/', focus: null },
      { path: '/pricing', url: 'https://acme.example/pricing', focus: null },
      { path: '/features', url: 'https://acme.example/features', focus: null },
    ]);
  });

  it('later shoots the pages of the most important changes, scrolled to their quote, one shot a page', () => {
    const changes = [
      change('https://acme.example/blog', { importance: 'low', quote: 'A new post' }),
      change('https://acme.example/pricing', { type: 'removed', importance: 'high' }),
      change('https://acme.example/features', { importance: 'high', quote: '  Dimmable LEDs  ' }),
      change('https://acme.example/features', { importance: 'medium', quote: 'Another' }),
      change('https://acme.example/broken', { importance: 'high', quote: 'x' }),
    ];
    expect(planShots(pages, { baseline: false, changes, prices: [] })).toEqual([
      { path: '/features', url: 'https://acme.example/features', focus: 'Dimmable LEDs' },
      { path: '/blog', url: 'https://acme.example/blog', focus: 'A new post' },
      // a removed item's page comes last, at the top: it no longer shows the item
      { path: '/pricing', url: 'https://acme.example/pricing', focus: null },
    ]);
  });

  it('shoots pages whose prices changed when nothing else is there', () => {
    expect(planShots(pages, { baseline: false, changes: [], prices: [{ url: 'https://acme.example/pricing', before: ['$29'], after: ['$35'] }] }))
      .toEqual([{ path: '/pricing', url: 'https://acme.example/pricing', focus: '$35' }]);
  });
});

describe('placeShots', () => {
  const refs = new Map<string, ShotRef>([
    ['s1', { checkId: 'k1', competitorId: 'a', url: 'https://acme.example/', path: '/', caption: 'Acme lamps', name: 'Acme' }],
    ['s2', { checkId: 'k1', competitorId: 'a', url: 'https://acme.example/pricing', path: '/pricing', caption: 'Pricing', name: 'Acme' }],
    ['s3', { checkId: 'k1', competitorId: 'a', url: 'https://acme.example/features', path: '/features', caption: 'Features', name: 'Acme' }],
    ['s4', { checkId: 'k2', competitorId: 'b', url: 'https://bolt.example/', path: '/', caption: 'Bolt', name: 'Bolt' }],
  ]);

  it('takes the markers out and places the screenshots after their paragraph', () => {
    const out = placeShots('**Acme (c1)** sells lamps.\n\n[[s1]] [[s2]] [[s3]]\n\nBolt (c2) sells bulbs. [[s4]] [[s4]] [[s9]]\n\nYou stand out.', refs);
    expect(out.summary).toBe('**Acme** sells lamps.\n\nBolt sells bulbs.\n\nYou stand out.');
    // two per competitor, each once, unknown refs dropped
    expect(out.shots.map((s) => [s.after, s.path, s.competitorId])).toEqual([[0, '/', 'a'], [0, '/pricing', 'a'], [1, '/', 'b']]);
    expect(out.shots[0]).toEqual({ after: 0, checkId: 'k1', competitorId: 'a', url: 'https://acme.example/', path: '/', caption: 'Acme lamps' });
  });

  it('without markers, puts each competitor’s first two after the first paragraph that names it', () => {
    const out = placeShots('Everyone sells lamps.\n\nBolt sells bulbs too.\n\nAcme and Bolt both ship free.', refs);
    expect(out.summary).toBe('Everyone sells lamps.\n\nBolt sells bulbs too.\n\nAcme and Bolt both ship free.');
    expect(out.shots.map((s) => [s.after, s.competitorId, s.path])).toEqual([[1, 'b', '/'], [2, 'a', '/'], [2, 'a', '/pricing']]);
  });

  it('without screenshots leaves the summary as it is', () => {
    expect(placeShots('One.\n\nTwo.', new Map())).toEqual({ summary: 'One.\n\nTwo.', shots: [] });
  });
});

describe('digestMessage', () => {
  it('tells the model what each screenshot shows', () => {
    const i: DigestInput = {
      brand: { name: 'Lamps', description: '', customers: '', origin: null, pages: [], context: '' }, baseline: false,
      competitors: [{
        ref: 'c1', name: 'Acme', baseline: false, summary: null, items: [], changes: [], newPages: [], prices: [],
        shots: [{ ref: 's1', url: 'https://acme.example/', title: 'Acme', focus: null }, { ref: 's2', url: 'https://acme.example/pricing', title: 'Pricing', focus: 'Desk lamp costs $35' }],
      }],
    };
    const msg = digestMessage(i);
    expect(msg).toContain('"ref": "s1"');
    expect(msg).toContain('the top of the page');
    expect(msg).toContain('the part of the page with \\"Desk lamp costs $35\\"');
  });
});
