/**
 * Before/after measurement of deployed AI visibility changes (lib/aiSearch/outcomes.ts) without a database: the
 * windows, what is counted, which questions are compared, the verdict and how it reads; and the ai_visibility
 * trigger's Slack message (lib/slackTemplate.ts).
 */
import { describe, expect, it } from 'vitest';
import type { AiOutcomeMeasurement, AiOutcomeSide, TriggerWebhookPayload } from '../src/contract';
import { judge, metricFor, outcomeSummary, questionEdits, sides, windows } from '../src/lib/aiSearch/outcomes';
import { rate } from '../src/lib/aiSearch/metrics';
import { defaultSlackTemplate, sampleAiOutcome, slackMessage, templateVars } from '../src/lib/slackTemplate';

const DAY = 86_400_000;
const D = Date.parse('2026-11-01T12:00:00Z');
const side = (q: number, b: [number, number], a: [number, number]): AiOutcomeSide => ({ questions: q, before: rate(...b), after: rate(...a) });

describe('the windows', () => {
  it('are equal, either side of the deployment, and grow to 28 days', () => {
    expect(windows(D, D + 20 * 3_600_000)).toBeNull(); // not a day yet
    const w = windows(D, D + 10 * DAY + 5000)!;
    expect(w).toMatchObject({ days: 10, final: false });
    expect(w.before.from.toISOString()).toBe('2026-10-22T12:00:00.000Z');
    expect(w.after.to.toISOString()).toBe('2026-11-11T12:00:00.000Z');
    expect(windows(D, D + 40 * DAY)).toMatchObject({ days: 28, final: true });
  });
});

describe('what is counted', () => {
  it('follows the finding: naming the brand for topic gaps, its page, or the site', () => {
    expect(metricFor({ path: '/', refs: { responses: [], prompts: ['p'], metrics: { answers: 8, brandAnswers: 1, competitorAnswers: 7 } } })).toBe('mentioned');
    expect(metricFor({ path: '/pricing', refs: { responses: [], prompts: [], metrics: { conversions: 4 } } })).toBe('page');
    expect(metricFor({ path: '/about', refs: null })).toBe('page');
    expect(metricFor({ path: '/robots.txt', refs: { responses: [], prompts: [], metrics: { crawlers: 2 } } })).toBe('sourced');
    expect(metricFor({ path: '/', refs: { responses: [], prompts: ['p'], metrics: { answers: 9, pages: 2 } } })).toBe('sourced');
  });
});

describe('the questions compared', () => {
  const row = (w: 0 | 1, k1: string, n: number, m: number, s = 0, pg = 0) => ({ g: 'p' as const, w, k1, k2: null, k3: null, t: null, n, m, s, pg });
  const topics = new Map<string, string | null>([['a', 'Mugs'], ['b', 'mugs'], ['c', 'Care'], ['d', 'Care'], ['e', null], ['new', 'Shipping']]);
  const rows = [
    row(0, 'a', 10, 1), row(1, 'a', 10, 5),
    row(0, 'b', 10, 2), row(1, 'b', 10, 2), // same topic as a, other case: not a control
    row(0, 'c', 10, 3), row(1, 'c', 10, 4),
    row(0, 'd', 10, 4), row(1, 'd', 10, 4, 7),
    row(0, 'e', 6, 0), row(1, 'e', 6, 1),
    row(1, 'new', 30, 30), // added after the deployment: answered in one window only
  ];

  it('are the finding’s own against other topics, each answered in both windows', () => {
    const s = sides(rows, 'mentioned', new Set(['a']), topics);
    expect(s.target).toEqual({ questions: 1, before: rate(1, 10), after: rate(5, 10) });
    expect(s.control).toEqual({ questions: 3, before: rate(7, 26), after: rate(9, 26) }); // c, d and e: not b (same topic), not new
    expect(sides(rows, 'sourced', new Set(['a']), topics).control!.after.numerator).toBe(7);
  });

  it('are every question when the finding has none, without a control', () => {
    expect(sides(rows, 'mentioned', null, topics)).toEqual({ target: { questions: 5, before: rate(10, 46), after: rate(16, 46) }, control: null });
  });

  it('take every other question as control when the finding’s questions have no topic', () => {
    expect(sides(rows, 'mentioned', new Set(['e']), topics).control!.questions).toBe(4);
  });

  it('report edits to the questions in the windows', () => {
    const at = (days: number) => new Date(D + days * DAY);
    const prompts = [
      { id: 'a', topic: 'Mugs', created_at: at(-60), updated_at: at(3), deleted_at: null }, // edited, the finding's
      { id: 'b', topic: 'Mugs', created_at: at(-60), updated_at: at(-60), deleted_at: null },
      { id: 'new', topic: 'x', created_at: at(2), updated_at: at(2), deleted_at: null },
      { id: 'gone', topic: 'x', created_at: at(-60), updated_at: at(5), deleted_at: at(5) },
      { id: 'old', topic: 'x', created_at: at(-90), updated_at: at(-40), deleted_at: at(-40) },
    ];
    expect(questionEdits(prompts, at(-28), at(28), new Set(['a']))).toEqual({ added: 1, removed: 1, edited: 1, target: 1 });
  });
});

describe('the verdict', () => {
  it('waits for 14 days and for 20 answers each side', () => {
    expect(judge(side(2, [10, 100], [40, 100]), null, 13)).toEqual({ verdict: 'too_early', z: null });
    expect(judge(side(2, [1, 19], [15, 19]), null, 14)).toEqual({ verdict: 'too_few_answers', z: null });
  });

  it('says improved or regressed only beyond 95%', () => {
    expect(judge(side(2, [10, 100], [30, 100]), null, 28)).toMatchObject({ verdict: 'improved' });
    expect(judge(side(2, [30, 100], [10, 100]), null, 28)).toMatchObject({ verdict: 'regressed' });
    expect(judge(side(2, [10, 100], [14, 100]), null, 28)).toMatchObject({ verdict: 'no_clear_change' });
    // none of them before: still a variance, still a verdict
    expect(judge(side(1, [0, 40], [12, 40]), null, 28)).toMatchObject({ verdict: 'improved' });
  });

  it('takes away what the control questions did too', () => {
    const target = side(2, [10, 100], [30, 100]);
    expect(judge(target, side(6, [10, 300], [12, 300]), 28)).toMatchObject({ verdict: 'improved' });
    // everything rose as much: not the change
    expect(judge(target, side(6, [30, 300], [90, 300]), 28)).toMatchObject({ verdict: 'no_clear_change' });
    // a control with too few answers is left out
    const z = judge(target, null, 28).z;
    expect(judge(target, side(1, [0, 10], [10, 10]), 28).z).toBe(z);
  });
});

describe('the summary', () => {
  const m = (over: Partial<AiOutcomeMeasurement> = {}): AiOutcomeMeasurement => ({
    measuredAt: '', final: true, days: 28, before: { from: '', to: '' }, after: { from: '', to: '' }, metric: 'mentioned', scope: 'questions',
    target: side(2, [12, 100], [36, 100]), control: side(5, [60, 250], [64, 250]), verdict: 'improved', z: 3.4,
    confounders: { modelChanges: [], questionEdits: { added: 0, removed: 0, edited: 0, target: 0 } }, visits: null, ...over,
  });

  it('gives the numbers either side and never claims the change caused it', () => {
    const t = outcomeSummary({ path: '/' }, m(), 'Acme');
    expect(t).toBe('Improved after the deployment. Of the answers to the finding\'s 2 questions, 36% named Acme in the 28 days after the deployment and 12% in the 28 days before (36/100, was 12/100). Control questions in other topics: 24% before, 26% after (5 questions). This shows what changed after the deployment, not that the change caused it.');
    expect(t).not.toMatch(/\bcaused (the|an) (improvement|rise)/);
  });

  it('names what else changed meanwhile, and the visits', () => {
    const t = outcomeSummary({ path: '/pricing' }, m({
      metric: 'page', verdict: 'no_clear_change', control: null,
      confounders: {
        modelChanges: [{ at: '2026-11-10T08:00:00Z', kind: 'version', provider: 'openai', model: 'gpt-5-mini', from: '2026-08', to: '2026-11' }],
        questionEdits: { added: 2, removed: 0, edited: 1, target: 1 },
      },
      visits: { goal: null, page: '/pricing', before: { days: 14, sessions: 28, conversions: null, pageSessions: 7, pageConversions: null, allSessions: 1400 }, after: { days: 14, sessions: 42, conversions: null, pageSessions: 14, pageConversions: null, allSessions: 1540 } },
    }), 'Acme');
    expect(t).toContain('No clear change after the deployment. Of the answers to the finding\'s 2 questions, 36% cited /pricing');
    expect(t).toContain('There are no control questions in other topics to compare with.');
    expect(t).toContain('Visits from AI assistants per day: 2 → 3, landing on /pricing 0.5 → 1; all visits 100 → 110.');
    expect(t).toContain('Meanwhile: openai/gpt-5-mini changed version on 2026-11-10; questions were added (2), deleted (0) or edited (1), 1 of them the finding\'s.');
  });

  it('says why there is no verdict yet', () => {
    expect(outcomeSummary({ path: '/' }, m({ verdict: 'too_early', days: 6, final: false }), 'Acme')).toMatch(/^Too early to say: 6 days since the deployment, a verdict needs 14\./);
    const few = outcomeSummary({ path: '/' }, m({ verdict: 'too_few_answers', target: side(0, [0, 0], [0, 0]) }), null);
    expect(few).toContain('Too few answers to say. None of the finding\'s questions were answered in both windows.');
    expect(few).not.toContain('not that the change caused it');
  });
});

describe('the ai_visibility trigger’s Slack message', () => {
  const base: TriggerWebhookPayload = { trigger: { id: 't', name: 'AI outcomes' }, project: { id: 'p', name: 'Shop' }, firedAt: '2026-12-04T10:00:00Z', scope: 'events', matches: 1, events: [], url: 'https://wgo.example.com/#/p/p/ai-search?tab=opportunities' };

  it('says the verdict, the numbers and links the pull request', () => {
    const p = { ...base, ...sampleAiOutcome() };
    const msg = slackMessage(p);
    expect(msg.text).toBe('📈 AI outcomes: AI answers for “Example: AI answers about “care” name a competitor, not the brand” (/): improved after the deployment of pull request #57 (release 2026.11.06-2).');
    const blocks = JSON.stringify(msg.blocks);
    expect(blocks).toContain('Of the answers to the finding\'s 4 questions');
    expect(blocks).toContain('"url":"https://github.com/example/site/pull/57"');
    expect(blocks).toContain('Open the opportunities');
    expect(templateVars(p)['outcome.verdict'].plain).toBe('improved');
    expect(JSON.stringify(defaultSlackTemplate('ai_visibility'))).toContain('{{outcome.summary}}');
    expect(slackMessage({ ...base, ...sampleAiOutcome('regressed') }).text).toMatch(/^📉 AI outcomes: .*worse after the deployment/);
  });
});
