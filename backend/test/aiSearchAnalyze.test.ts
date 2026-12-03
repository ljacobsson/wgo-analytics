import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { analyze, analyzeEntities, classifyCitation, mentions, onDomain, orderedLists, withoutLinks, type Subject } from '../src/lib/aiSearch/analyze';
import { parseResponse } from '../src/lib/aiSearch/providers/openai';

const PINGIS: Subject = {
  brand: 'Pingis', aliases: ['Pingis.net', 'pingis net'], domains: ['pingis.net'],
  competitors: [{ id: 'c1', name: 'Bordtennis AB', aliases: [], domains: ['bordtennis.se'] }],
};
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/aiSearch/openai/${name}.json`, import.meta.url), 'utf8'));

describe('mentions', () => {
  const m = (text: string, s: Partial<Subject> = {}) => mentions(text, { ...PINGIS, ...s });

  it('finds the brand as a whole word, in any case', () => {
    for (const t of ['Pingis is a club.', 'Try pingis!', 'PINGIS.', '“Pingis”', 'Pingis’ coaches', '(Pingis)', 'Pingis\nis']) expect(m(t), t).toBe(true);
    for (const t of ['Pingisbord are tables', 'superpingis', 'pingis2go', 'Ping is fun', '']) expect(m(t), t).toBe(false);
  });

  it('handles letters outside ASCII', () => {
    const s = { brand: 'Malmö BTK', aliases: ['Åby IF'], domains: [] };
    expect(m('Malmö BTK är bäst', s)).toBe(true);
    expect(m('MALMÖ BTK', s)).toBe(true);
    expect(m('malmö  btk', s)).toBe(true); // any whitespace between words
    expect(m('Malmö BTKÄ', s)).toBe(false); // a letter after it, ASCII or not
    expect(m('Åby IF och', s)).toBe(true);
    expect(m('Ståby IF', s)).toBe(false);
    // composed and decomposed ö are the same letter
    expect(m('Malmö BTK', s)).toBe(true);
  });

  it('finds an alias with spaces across line breaks', () => {
    expect(m('see pingis\nnet')).toBe(true);
  });

  it('finds the domain as written, not inside another host', () => {
    for (const t of ['Visit pingis.net today', 'www.pingis.net', 'at PINGIS.NET.', 'pingis.net/shop']) expect(m(t, { brand: 'Zz', aliases: [] }), t).toBe(true);
    for (const t of ['notpingis.net', 'pingis.network', 'pingis.net.evil.com', 'pingis-net.se']) expect(m(t, { brand: 'Zz', aliases: [] }), t).toBe(false);
  });

  it('doesn’t count links as mentions, but does count a link’s own text', () => {
    const s = { brand: 'Zz', aliases: [] };
    expect(m('Great tables. ([pingis.net](https://pingis.net/tables?utm_source=openai))', s)).toBe(false);
    expect(m('More at https://pingis.net/shop and elsewhere', s)).toBe(false);
    expect(m('Read [the Pingis guide](https://example.com/guide)')).toBe(true);
    expect(m('Read [a guide](https://pingis.net/guide)')).toBe(false);
    expect(withoutLinks('a ([x.com](https://x.com)) b [c](https://d.com) e https://f.com/g h')).toBe('a   b c e   h');
  });

  it('ignores terms of one letter', () => {
    expect(m('a b c', { brand: 'b', aliases: [], domains: [] })).toBe(false);
  });
});

describe('ranks', () => {
  const rank = (text: string) => analyze(text, [], PINGIS).rank;

  it('is the position in the first numbered list that mentions the brand', () => {
    expect(rank('Top clubs:\n\n1. Spårvägen\n2. Halmstad\n3. Pingis\n4. Eslöv')).toBe(3);
    expect(rank('1) Pingis – great\n2) Other')).toBe(1);
    expect(rank('**1. Acme**\nbest\n**2. Pingis**\ngood')).toBe(2);
    expect(rank('### 1. Acme\nText\n\n### 2. Pingis\nText')).toBe(2);
    // an item's indented details belong to it
    expect(rank('1. Acme\n   - cheap\n   - near Pingis Arena?\n2. Pingis')).toBe(1);
  });

  it('is null for bullets, prose, a single numbered line, or a list without the brand', () => {
    expect(rank('- Acme\n- Pingis')).toBeNull();
    expect(rank('Pingis is the best club in Stockholm.')).toBeNull();
    expect(rank('1. Pingis is great.')).toBeNull();
    expect(rank('Pingis is fine.\n\n1. Acme\n2. Rival')).toBeNull();
  });

  it('uses a later list when the first doesn’t mention the brand', () => {
    expect(rank('Tables:\n1. Acme\n2. Rival\n\nClubs:\n1. Spårvägen\n2. Pingis')).toBe(2);
  });

  it('finds the lists of an answer', () => {
    expect(orderedLists('intro\n1. a\n2. b\n\nmiddle\n\n1. c\n2. d\ntail')).toEqual([['1. a', '2. b'], ['1. c', '2. d\ntail']]);
  });
});

describe('citations', () => {
  it('counts the project’s domains and their subdomains as its own', () => {
    expect(onDomain('pingis.net', ['pingis.net'])).toBe(true);
    expect(onDomain('www.pingis.net', ['pingis.net'])).toBe(true);
    expect(onDomain('shop.pingis.net', ['www.pingis.net'])).toBe(true);
    expect(onDomain('pingis.net.evil.com', ['pingis.net'])).toBe(false);
    expect(onDomain('notpingis.net', ['pingis.net'])).toBe(false);
    expect(classifyCitation('https://shop.pingis.net/x', PINGIS)).toEqual({ own: true, competitorId: null });
    expect(classifyCitation('https://www.bordtennis.se/', PINGIS)).toEqual({ own: false, competitorId: 'c1' });
    expect(classifyCitation('https://example.com/', PINGIS)).toEqual({ own: false, competitorId: null });
  });

  it('counts as cited only a citation in the text', () => {
    expect(analyze('Clubs.', [{ url: 'https://pingis.net/', inline: true }], PINGIS).cited).toBe(true);
    expect(analyze('Clubs.', [{ url: 'https://pingis.net/', inline: false }], PINGIS).cited).toBe(false);
  });
});

describe('a recorded answer', () => {
  it('finds the brand, its citation and its rank', () => {
    const r = parseResponse(fixture('success'), 'gpt-5-mini');
    const acme: Subject = { brand: 'Acme PM', aliases: [], domains: ['acme-pm.com'], competitors: [{ id: 'r', name: 'Rival', aliases: [], domains: ['rival.io'] }] };
    expect(analyze(r.text, r.citations, acme)).toEqual({ mentioned: true, cited: true, rank: 1 });
    const rival: Subject = { brand: 'Rival', aliases: [], domains: ['rival.io'], competitors: [] };
    // mentioned second in the list; its site was consulted, not cited in the text
    expect(analyze(r.text, r.citations, rival)).toEqual({ mentioned: true, cited: false, rank: 2 });
    expect(r.citations.map((c) => classifyCitation(c.url, acme))).toEqual([
      { own: true, competitorId: null }, { own: false, competitorId: null }, { own: false, competitorId: 'r' }, { own: true, competitorId: null },
    ]);
    // the citation markers name example-reviews.com, but that's no mention
    expect(analyze(r.text, r.citations, { brand: 'Zz', aliases: [], domains: ['example-reviews.com'] })).toEqual({ mentioned: false, cited: true, rank: null });
  });
});

describe('competitors', () => {
  const s: Subject = {
    brand: 'Pingis', aliases: [], domains: ['pingis.net'],
    competitors: [
      { id: 'c1', name: 'Bordtennis AB', aliases: ['Bordtennis'], domains: ['bordtennis.se'] },
      { id: 'c2', name: 'Spårvägen', aliases: [], domains: [] },
    ],
  };

  it('gives each competitor the brand’s facts, the brand first', () => {
    const text = 'Clubs:\n\n1. Spårvägen\n2. Bordtennis – great tables ([bordtennis.se](https://bordtennis.se/x))\n3. Pingis';
    expect(analyzeEntities(text, [{ url: 'https://bordtennis.se/x', inline: true }], s)).toEqual([
      { id: 'brand', mentioned: true, cited: false, rank: 3, method: 'match' },
      { id: 'c1', mentioned: true, cited: true, rank: 2, method: 'match' },
      { id: 'c2', mentioned: true, cited: false, rank: 1, method: 'match' },
    ]);
  });

  it('matches a competitor by its own names only', () => {
    // "Bordtennis" inside "bordtennisbord" isn't Bordtennis AB
    expect(analyzeEntities('Pingis sells a bordtennisbord.', [], s).map((e) => [e.id, e.mentioned])).toEqual([['brand', true], ['c1', false], ['c2', false]]);
    expect(analyzeEntities('Nothing here.', [], { ...s, competitors: [] })).toEqual([{ id: 'brand', mentioned: false, cited: false, rank: null, method: 'match' }]);
  });
});
