/**
 * AI search's opportunity checks (lib/aiSearch/opportunityChecks.ts) as pure functions: coverage gaps per topic,
 * competitor page types the site lacks, converting pages no answer cites, robots.txt rules for the assistants'
 * crawlers, and pages with next to no text without JavaScript. Each also says which keys it could judge.
 */
import { describe, expect, it } from 'vitest';
import {
  coverageGaps, jsFindings, pageTypeGaps, robotsBlocks, robotsFindings, uncitedPages, wordsWithoutJs, type AnswerRow, type CitedPage,
} from '../src/lib/aiSearch/opportunityChecks';

const RIVAL = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222', GONE = '33333333-3333-4333-8333-333333333333';
const competitors = [{ id: RIVAL, name: 'Rival', aliases: [], domains: ['rival.io'] }, { id: OTHER, name: 'Other Co', aliases: [], domains: ['other.co'] }];
const P1 = 'aaaaaaaa-0000-4000-8000-000000000001', P2 = 'aaaaaaaa-0000-4000-8000-000000000002', P3 = 'aaaaaaaa-0000-4000-8000-000000000003';
const prompts = new Map([[P1, 'Best table tennis club?'], [P2, 'Where to play table tennis?'], [P3, 'Cheapest rackets?']]);

let n = 0;
/** An answer: who's in it (brand, rival, other, gone), mentioned (m) or cited (c). */
const answer = (prompt: string, topic: string | null, who: Record<string, 'm' | 'c'>, model = 'gpt-5-mini'): AnswerRow => {
  const id = `bbbbbbbb-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const ids: Record<string, string> = { rival: RIVAL, other: OTHER, gone: GONE };
  return {
    id, prompt_id: prompt, topic, provider: 'openai', model,
    brand_mentioned: who.brand === 'm' ? 1 : 0, brand_cited: who.brand === 'c' ? 1 : 0,
    entities: JSON.stringify([
      { id: 'brand', mentioned: who.brand === 'm', cited: who.brand === 'c' },
      ...Object.entries(who).filter(([k]) => k !== 'brand').map(([k, v]) => ({ id: ids[k], mentioned: v === 'm', cited: v === 'c' })),
    ]),
  };
};
const times = <T>(k: number, f: () => T) => Array.from({ length: k }, f);

describe('coverage gaps', () => {
  const ctx = { brand: 'Pingis', competitors, prompts };

  it('reports a topic where the brand is rarely in the answers and a competitor often is', () => {
    const rows = [
      answer(P1, 'Clubs', { brand: 'm', rival: 'm' }),
      ...times(4, () => answer(P1, 'Clubs', { rival: 'm', other: 'm' })),
      answer(P2, 'clubs', { rival: 'c' }, 'claude-sonnet-5-5'), // same topic, any case
      answer(P2, 'clubs', { other: 'm' }),
      answer(P2, 'clubs', {}),
    ];
    const out = coverageGaps(rows, ctx);
    expect(out.found).toHaveLength(1);
    const f = out.found[0];
    expect(f.impact).toBe(8);
    expect(f.draft).toMatchObject({
      key: 'ai:coverage:topic:clubs', category: 'ai_visibility', source: 'ai_search', severity: 'medium', path: '/', before: null, after: null,
      title: 'AI answers about “Clubs” name Rival, not Pingis',
    });
    expect(f.draft.evidence).toContain('Pingis was in 1 of 8 answers about “Clubs” (13%); Rival was mentioned or cited in 6 (75%), Other Co in 5.');
    expect(f.draft.evidence).toContain('Models: gpt-5-mini, claude-sonnet-5-5.');
    expect(f.draft.evidence).toContain('Questions: “Best table tennis club?”; “Where to play table tennis?”.');
    // the answers it rests on: without the brand, with the competitor
    expect(f.draft.refs).toEqual({ responses: rows.slice(1, 6).map((r) => r.id), prompts: [P1, P2], metrics: { answers: 8, brandAnswers: 1, competitorAnswers: 6 } });
    expect(out.judged('ai:coverage:topic:clubs')).toBe(true);
  });

  it('is high when the brand is (almost) never there and the competitor nearly always', () => {
    const out = coverageGaps([...times(7, () => answer(P1, 'Clubs', { rival: 'm' })), answer(P1, 'Clubs', {})], ctx);
    expect(out.found[0].draft.severity).toBe('high');
  });

  it('groups questions without a topic per question', () => {
    const out = coverageGaps(times(6, () => answer(P3, null, { other: 'c' })), ctx);
    expect(out.found[0].draft.key).toBe(`ai:coverage:prompt:${P3}`);
    expect(out.found[0].draft.title).toBe('AI answers to “Cheapest rackets?” name Other Co, not Pingis');
  });

  it('needs 6 answers, the brand absent from 80% and a competitor in 50%', () => {
    expect(coverageGaps(times(5, () => answer(P1, 'Clubs', { rival: 'm' })), ctx).found).toEqual([]);
    // brand in 2 of 8: absent from 75%
    expect(coverageGaps([...times(2, () => answer(P1, 'Clubs', { brand: 'm', rival: 'm' })), ...times(6, () => answer(P1, 'Clubs', { rival: 'm' }))], ctx).found).toEqual([]);
    // rival in 3 of 8
    expect(coverageGaps([...times(3, () => answer(P1, 'Clubs', { rival: 'm' })), ...times(5, () => answer(P1, 'Clubs', {}))], ctx).found).toEqual([]);
    // a competitor removed from the settings doesn't count
    expect(coverageGaps(times(8, () => answer(P1, 'Clubs', { gone: 'm' })), ctx).found).toEqual([]);
  });

  it('judges topics with enough answers, and topics no longer asked; not those with too few', () => {
    const out = coverageGaps([...times(8, () => answer(P1, 'Clubs', { brand: 'm' })), ...times(3, () => answer(P2, 'Venues', { rival: 'm' }))], ctx);
    expect(out.found).toEqual([]);
    expect(out.judged('ai:coverage:topic:clubs')).toBe(true);
    expect(out.judged('ai:coverage:topic:venues')).toBe(false);
    expect(out.judged('ai:coverage:topic:gone')).toBe(true);
    expect(out.judged('ai:robots-blocked')).toBe(false);
  });
});

describe('competitor page types', () => {
  const ctx = { brand: 'Pingis', competitors };
  const page = (competitor_id: string, host: string, path: string, answers: string[]): CitedPage => ({ competitor_id, host, path, answers, prompts: [P1] });
  const cited = [
    page(RIVAL, 'rival.io', '/compare/pingis-vs-rival', ['a1', 'a2']),
    page(OTHER, 'other.co', '/blog/rival-alternatives', ['a2', 'a3']),
    page(RIVAL, 'rival.io', '/pricing', ['a4', 'a5', 'a6']),
  ];

  it('reports comparisons competitors are cited for when the site has none', () => {
    const out = pageTypeGaps(cited, ['/', '/pricing', '/clubs'], ctx);
    expect(out.found).toHaveLength(1);
    expect(out.found[0].impact).toBe(3);
    expect(out.found[0].draft).toMatchObject({ key: 'ai:pagetype:comparison', severity: 'medium', path: '/', title: 'Answers cite competitors’ comparison pages; the site has none' });
    expect(out.found[0].draft.evidence).toContain('- rival.io/compare/pingis-vs-rival (Rival, 2 answers)');
    expect(out.found[0].draft.suggestion).toContain('for example Pingis vs Rival');
    expect(out.found[0].draft.refs).toEqual({ responses: ['a1', 'a2', 'a3'], prompts: [P1], metrics: { answers: 3, pages: 2 } });
    expect(out.judged('ai:pagetype:guide')).toBe(true);
  });

  it('doesn’t when the site has a page of that kind, or fewer than 3 answers cite them', () => {
    expect(pageTypeGaps(cited, ['/', '/pingis-vs-rival'], ctx).found).toEqual([]);
    expect(pageTypeGaps([page(RIVAL, 'rival.io', '/guides/serve', ['a1', 'a2'])], ['/'], ctx).found).toEqual([]);
    expect(pageTypeGaps([page(RIVAL, 'rival.io', '/guides/serve', ['a1', 'a2', 'a3'])], ['/'], ctx).found[0].draft.key).toBe('ai:pagetype:guide');
    // words that only contain the patterns
    expect(pageTypeGaps([page(RIVAL, 'rival.io', '/versions', ['a1', 'a2', 'a3']), page(RIVAL, 'rival.io', '/learning-centre', ['a4'])], ['/'], ctx).found).toEqual([]);
  });

  it('judges nothing when nothing is known about the site', () => {
    const out = pageTypeGaps(cited, [], ctx);
    expect(out.found).toEqual([]);
    expect(out.judged('ai:pagetype:comparison')).toBe(false);
  });
});

describe('converting pages no answer cites', () => {
  const landings = [
    { path: '/signup', sessions: 300, conversions: 40 },
    { path: '/pricing', sessions: 200, conversions: 20 },
    { path: '/clubs/', sessions: 150, conversions: 9 },
    { path: '/login', sessions: 90, conversions: 8 }, // a sign-in page: left out
    { path: '/blog', sessions: 500, conversions: 2 },
  ];

  it('reports the top converting landing pages never cited', () => {
    const out = uncitedPages(landings, new Set(['/pricing/', '/clubs']), 40, 12);
    expect(out.found.map((f) => f.draft.key)).toEqual(['ai:uncited:/signup']);
    expect(out.found[0].impact).toBe(40);
    expect(out.found[0].draft).toMatchObject({ severity: 'medium', path: '/signup', title: '/signup converts, but AI answers never cite it' });
    expect(out.found[0].draft.evidence).toBe('40 visits that started on /signup in the last 14 days converted (any goal), of 300. Of 40 answers in the last 30 days, 12 cited the site’s pages, none this one.');
    expect(out.found[0].draft.refs?.metrics).toEqual({ conversions: 40, sessions: 300, answers: 40, citingOwn: 12 });
    expect(out.judged('ai:uncited:/blog')).toBe(true);
  });

  it('needs goals and 20 answers to judge', () => {
    expect(uncitedPages(null, new Set(), 40, 0)).toMatchObject({ found: [] });
    expect(uncitedPages(null, new Set(), 40, 0).judged('ai:uncited:/signup')).toBe(false);
    expect(uncitedPages(landings, new Set(), 19, 0).found).toEqual([]);
  });
});

describe('robots.txt', () => {
  it('follows a crawler’s own group, else *', () => {
    const all = 'User-agent: *\nDisallow: /';
    expect(robotsBlocks(all, 'OAI-SearchBot', '/')).toBe(true);
    const allowOne = `${all}\n\nUser-agent: OAI-SearchBot\nAllow: /\n`;
    expect(robotsBlocks(allowOne, 'OAI-SearchBot', '/')).toBe(false);
    expect(robotsBlocks(allowOne, 'Claude-SearchBot', '/')).toBe(true);
    // a training crawler's rule isn't the search crawler's
    expect(robotsBlocks('User-agent: GPTBot\nDisallow: /', 'OAI-SearchBot', '/')).toBe(false);
    // one group for several agents, matched in any case
    const shared = 'user-agent: oai-searchbot\nUser-agent: PerplexityBot\nDisallow: /private # not this\n';
    expect(robotsBlocks(shared, 'PerplexityBot', '/')).toBe(false);
    expect(robotsBlocks(shared, 'OAI-SearchBot', '/private/x')).toBe(true);
  });

  it('takes the longest matching rule, allow on a tie, with * and $', () => {
    const t = 'User-agent: *\nDisallow: /\nAllow: /pricing\nDisallow: /*.pdf$\nDisallow:\n';
    expect(robotsBlocks(t, 'Claude-User', '/')).toBe(true);
    expect(robotsBlocks(t, 'Claude-User', '/pricing')).toBe(false);
    expect(robotsBlocks('User-agent: *\nAllow: /\nDisallow: /*.pdf$', 'Claude-User', '/a.pdf')).toBe(true);
    expect(robotsBlocks('User-agent: *\nAllow: /\nDisallow: /*.pdf$', 'Claude-User', '/a.pdfx')).toBe(false);
    expect(robotsBlocks('User-agent: *\nDisallow:\n', 'Claude-User', '/')).toBe(false);
    expect(robotsBlocks('User-agent: *\nDisallow: /\nAllow: /', 'Claude-User', '/')).toBe(false);
  });

  it('reports the crawlers kept off the site or its most viewed pages', () => {
    const out = robotsFindings('User-agent: *\nDisallow: /\n\nUser-agent: Claude-SearchBot\nUser-agent: Claude-User\nUser-agent: ChatGPT-User\nUser-agent: Perplexity-User\nAllow: /\nDisallow: /clubs', ['/clubs', '/pricing']);
    expect(out.found).toHaveLength(1);
    const f = out.found[0];
    expect(f.draft).toMatchObject({ key: 'ai:robots-blocked', severity: 'high', path: '/robots.txt', title: 'robots.txt keeps OAI-SearchBot, PerplexityBot off the site' });
    expect(f.draft.evidence).toContain('- OAI-SearchBot (ChatGPT search): the whole site');
    expect(f.draft.evidence).toContain('- Claude-SearchBot (Claude’s web search): /clubs');
    expect(f.impact).toBe(6);
    const pages = robotsFindings('User-agent: *\nDisallow: /clubs', ['/clubs']);
    expect(pages.found[0].draft).toMatchObject({ severity: 'medium', title: 'robots.txt keeps AI search crawlers off some of the most viewed pages' });
  });

  it('judges a site without robots.txt, not one whose robots.txt couldn’t be read', () => {
    expect(robotsFindings('', ['/']).found).toEqual([]);
    expect(robotsFindings('', ['/']).judged('ai:robots-blocked')).toBe(true);
    expect(robotsFindings(null, ['/']).judged('ai:robots-blocked')).toBe(false);
  });
});

describe('pages that need JavaScript', () => {
  const shell = '<!doctype html><html><head><title>Pingis</title><script>window.x = "lots of words in a script that crawlers never read as text at all"</script></head><body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript><script src="/app.js"></script></body></html>';
  const rendered = `<html><body><h1>Pingis</h1><p>${'Table tennis clubs and rankings across Sweden, updated every week. '.repeat(4)}</p><script src="/app.js"></script></body></html>`;

  it('counts the words a crawler that doesn’t run JavaScript reads', () => {
    expect(wordsWithoutJs(shell)).toBe(0);
    expect(wordsWithoutJs(rendered)).toBe(41);
    expect(wordsWithoutJs('<p>Hej &amp; välkommen — 2026</p><!-- a comment with words -->')).toBe(2);
  });

  it('reports pages with next to no text drawn by scripts, and judges the pages it could read', () => {
    const out = jsFindings([{ path: '/', html: shell }, { path: '/clubs', html: rendered }, { path: '/blog', html: null }, { path: '/static', html: '<p>Short.</p>' }]);
    expect(out.found.map((f) => [f.draft.key, f.draft.severity])).toEqual([['ai:js:/', 'high']]);
    expect(out.found[0].draft.evidence).toContain('/ has 0 words of text');
    expect(out.judged('ai:js:/clubs')).toBe(true);
    expect(out.judged('ai:js:/blog')).toBe(false);
  });
});
