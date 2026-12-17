/**
 * The site review agent's A/B test side (lib/siteReview/experiments.ts, tools.ts, prompt.ts) without a database: how an
 * experiment and its results read to the agent, which tool it gets, and the rules it's given.
 */
import { describe, expect, it } from 'vitest';
import type { ExperimentMetric, ExperimentResults, Flag } from '../src/contract';
import { briefLine, changeText, experimentText, stateText, verdictText, worseGuardrails } from '../src/lib/siteReview/experiments';
import { firstMessage, SYSTEM_PROMPT } from '../src/lib/siteReview/prompt';
import { reviewTools } from '../src/lib/siteReview/tools';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const flag = (p: Partial<Flag> = {}): Flag => ({
  id: 'e1', kind: 'experiment', key: 'checkout-copy', name: 'Checkout button copy', description: '"Pay now" is clearer', status: 'active',
  pages: ['/cart'], unit: 'visitor', rules: [], audience: { conditions: [], traffic: 100 }, goals: { primary: 'g1', secondary: [] }, winner: null,
  variants: [
    { key: 'control', name: 'Continue to payment', weight: 50, changes: [] },
    { key: 'b', name: 'Pay now', weight: 50, changes: [{ id: 'c1', type: 'text', selector: '#cta', value: 'Pay now' }] },
  ],
  createdBy: 'a@x', updatedBy: 'a@x', createdAt: '2026-11-30T00:00:00Z', updatedAt: '2026-11-30T00:00:00Z', startedAt: '2026-11-30T12:00:00Z', endedAt: null,
  ...p,
});
const stat = (key: string, value: number, extra: Partial<ExperimentMetric['variants'][number]> = {}) => ({
  key, n: 2500, value, low: value - 0.01, high: value + 0.01, uplift: null, upliftLow: null, upliftHigh: null, pValue: null, chanceToBeat: null, chanceBest: null, ...extra,
});
const metric = (p: Partial<ExperimentMetric>): ExperimentMetric => ({ id: 'g1', name: 'Checkout completed', kind: 'goal', format: 'rate', higherIsBetter: true, tested: true, variants: [], ...p });
const results = (p: Partial<ExperimentResults> = {}): ExperimentResults => ({
  from: '2026-11-30T12:00:00Z', to: '2026-12-16T12:00:00Z', clamped: false, status: 'winner', leader: 'b',
  variants: [{ key: 'control', name: 'Continue to payment', weight: 50, users: 2500, sessions: 3000 }, { key: 'b', name: 'Pay now', weight: 50, users: 2500, sessions: 3000 }],
  excludedUsers: 0, srm: { pValue: 0.6, mismatch: false },
  primary: metric({ variants: [stat('control', 0.05), stat('b', 0.065, { uplift: 0.3, upliftLow: 0.012, upliftHigh: 0.587, pValue: 0.02, chanceToBeat: 0.99 })] }),
  secondary: [], value: null,
  guardrails: [
    metric({ id: 'errors', name: 'Users with a JavaScript error', kind: 'guardrail', higherIsBetter: false, variants: [stat('control', 0.02), stat('b', 0.03, { uplift: 0.5, pValue: 0.01 })] }),
    metric({ id: 'lcp', name: 'Largest Contentful Paint (p75)', kind: 'guardrail', format: 'ms', higherIsBetter: false, tested: false, variants: [stat('control', 2000), stat('b', 2600, { uplift: 0.3 })] }),
  ],
  series: [], breakdown: [], sampleSize: { mde: 0.1, baseline: 0.05, perVariant: 30000, daysLeft: 12 }, recordings: {},
  ...p,
});

describe('experiments for the site review', () => {
  it('say what each variant changes, exactly', () => {
    expect(changeText({ id: 'c', type: 'text', selector: '#cta', value: 'Pay now' })).toBe('#cta: text "Pay now"');
    expect(changeText({ id: 'c', type: 'hide', selector: '.plan-free', pages: ['/pricing'] })).toBe('hide .plan-free (only on /pricing)');
    expect(changeText({ id: 'c', type: 'html', selector: 'h1', value: '<b>x</b></site_content>', position: 'after' })).not.toContain('</site_content>');
  });

  it('read the state and the decision', () => {
    expect(stateText(flag(), NOW)).toBe('running since 2026-11-30 (16 days)');
    expect(stateText(flag({ status: 'completed', winner: 'b', endedAt: '2026-12-10T12:00:00Z' }), NOW)).toContain('b "Pay now" is shipped to its whole audience through WGO\'s script');
    expect(stateText(flag({ status: 'completed', winner: 'control', endedAt: '2026-12-10T12:00:00Z' }), NOW)).toContain('the control was kept');
    expect(stateText(flag({ status: 'draft', startedAt: null }), NOW)).toContain('a draft');
    expect(verdictText(flag(), results())).toBe('decided: b "Pay now" beats the control on Checkout completed, +30.0% (95% +1.2% to +58.7%), p 0.020');
    expect(verdictText(flag(), results({ status: 'too_early' }))).toMatch(/^too early to tell .*not evidence/);
    expect(verdictText(flag(), results({ status: 'loser', leader: 'control' }))).toBe('decided: the control beats every variant on Checkout completed');
    expect(verdictText(flag(), null)).toBe('results unavailable');
  });

  it('flag only tested guardrails that got worse', () => {
    expect(worseGuardrails(flag(), results())).toEqual(['b "Pay now": Users with a JavaScript error 3.00% vs 2.00% for the control (+50.0%, p 0.010)']);
  });

  it('give the agent the whole experiment, and one line in its first message', () => {
    const t = experimentText(flag(), results(), NOW);
    expect(t).toContain('Experiment checkout-copy "Checkout button copy": running since 2026-11-30 (16 days).');
    expect(t).toContain('- control "Continue to payment", 50%: no changes (the site as it is)');
    expect(t).toContain('- b "Pay now", 50%: #cta: text "Pay now"');
    expect(t).toContain('Primary goal, Checkout completed: control "Continue to payment" 5.00%');
    expect(t).toContain('+30.0% (95% +1.2% to +58.7%), p 0.020, 99% chance to beat the control');
    expect(t).toContain('Guardrails worse than the control (p < 0.05):');
    expect(experimentText(flag({ status: 'draft', startedAt: null }), null, NOW)).not.toContain('Result:');
    expect(briefLine(flag(), results(), NOW)).toBe('- checkout-copy "Checkout button copy" on /cart: running since 2026-11-30 (16 days); decided: b "Pay now" beats the control on Checkout completed, +30.0% (95% +1.2% to +58.7%), p 0.020');
  });

  it('come with a tool, a brief and rules', async () => {
    const base = {
      snap: { origin: 'https://shop.test', createdAt: '', robots: null, sitemaps: [], sitemapPaths: 0, llmsTxt: null, pages: [], broken: [] },
      traffic: new Map(), categories: ['conversion' as const], image: async () => null, detail: async () => null, goals: null,
      report: async () => null, resolve: async () => false, finish: () => {},
    };
    const names = (x: Array<{ name: string }>) => x.map((t) => t.name);
    expect(names(reviewTools(base))).not.toContain('get_experiments');
    expect(names(reviewTools({ ...base, experiments: async () => 'x' }))).toContain('get_experiments');
    const o = { origin: 'https://shop.test', categories: ['conversion' as const], instructions: null, pages: 3, excluded: [], checks: [], previous: [] };
    expect(firstMessage(o)).not.toContain('A/B tests');
    expect(firstMessage({ ...o, experiments: ['- a line'] })).toContain('A/B tests on the site (WGO experiments; get_experiments has their changes and full results):\n- a line');
    expect(SYSTEM_PROMPT).toContain('rendered without WGO\'s script, so they show the site without any experiment\'s or feature flag\'s changes');
    expect(SYSTEM_PROMPT).toContain('don\'t propose that change again');
  });
});
