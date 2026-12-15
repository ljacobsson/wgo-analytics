import { describe, expect, it } from 'vitest';
import { runCost, runDuration } from '../src/handlers/demosim';
import { nextVisit } from '../src/lib/demo/simulate';
import { applyEvents, emptyProgress } from '../src/lib/demo/progress';
import { DEFAULT_VISITORS } from '../src/lib/demo/profiles';
import { demoConfig, demoGoal, ipKey } from '../src/lib/demos';

const at = new Date('2026-12-14T12:00:00Z');

describe('demo progress from the simulator', () => {
  it('starts with every visitor waiting', () => {
    const p = emptyProgress(DEFAULT_VISITORS);
    expect(p.visitors.map((v) => [v.id, v.state])).toEqual(DEFAULT_VISITORS.map((id) => [id, 'waiting']));
    expect(p.visitors.find((v) => v.id === 'mobile')?.device).toBe('mobile');
  });

  it('follows visitors through pages, interactions and leaving', () => {
    const p = applyEvents(emptyProgress(DEFAULT_VISITORS), [
      { type: 'robots', allowed: true },
      { type: 'started', visitor: 'curious' },
      { type: 'page', visitor: 'curious', path: '/', title: 'Home', status: 200, loadMs: 300 },
      { type: 'page', visitor: 'curious', path: '/docs', title: 'Docs', status: 200, loadMs: 200 },
      { type: 'interaction', visitor: 'curious', kind: 'details', text: 'How does it work?' },
      { type: 'left', visitor: 'curious', reason: 'done' },
      { type: 'network', bytes: 1234 },
    ], at);
    expect(p).toMatchObject({ pages: 2, interactions: 1, robots: true, bytes: 1234 });
    expect(p.visitors.find((v) => v.id === 'curious')).toMatchObject({ state: 'left', pages: 2, interactions: 1, path: '/docs', reason: 'done' });
    expect(p.feed.map((f) => [f.kind, f.text])).toEqual([['page', '/'], ['page', '/docs'], ['interaction', 'How does it work?'], ['left', 'done']]);
    expect(p.feed[0].at).toBe(at.toISOString());
  });

  it('treats the reports as untrusted', () => {
    const before = emptyProgress(DEFAULT_VISITORS);
    const p = applyEvents(before, [
      null, 'x', 42,
      { type: 'page', visitor: 'intruder', path: '/x' },
      { type: 'page', visitor: '__proto__', path: '/x' },
      { type: 'page', visitor: 'explorer', path: '/a\u0000\u001b' + 'b'.repeat(500) },
      { type: 'interaction', visitor: 'explorer', text: { toString: () => 'nope' }, kind: 'tab' },
      { type: 'network', bytes: 'lots' },
      ...Array.from({ length: 300 }, () => ({ type: 'interaction', visitor: 'mobile', kind: 'menu', text: 'Menu' })),
    ], at);
    expect(p.visitors.map((v) => v.id)).toEqual(DEFAULT_VISITORS);
    const explorer = p.visitors.find((v) => v.id === 'explorer')!;
    expect(explorer.path!.length).toBe(200);
    expect(explorer.path).not.toMatch(/[\u0000-\u001f]/);
    expect(p.bytes).toBe(0);
    // 200 events per report at most, 40 feed items kept
    expect(p.interactions).toBe(1 + 192);
    expect(p.feed).toHaveLength(40);
    // the input isn't changed
    expect(before.pages).toBe(0);
    expect(before.visitors[0].pages).toBe(0);
  });
});

describe('who started a demo', () => {
  it('is a keyed hash, never the address', () => {
    const k = ipKey('198.51.100.7', 'salt');
    expect(k).toMatch(/^[0-9a-f]{32}$/);
    expect(k).not.toBe(ipKey('198.51.100.7', 'other'));
    expect(k).not.toBe(ipKey('198.51.100.8', 'salt'));
  });
  it('counts an IPv6 /64 as one caller', () => {
    expect(ipKey('2001:db8:1:2::1', 's')).toBe(ipKey('2001:db8:1:2:ffff:ffff:ffff:ffff', 's'));
    expect(ipKey('2001:DB8:1:2::1', 's')).toBe(ipKey('2001:0db8:0001:0002:0:0:0:9', 's'));
    expect(ipKey('2001:db8:1:2::1', 's')).not.toBe(ipKey('2001:db8:1:3::1', 's'));
  });
});

describe('demo settings', () => {
  it('has safe defaults and reads the template parameters', () => {
    expect(demoConfig({})).toMatchObject({ perIpPerHour: 3, perSitePerDay: 10, perDay: 300, maxWaiting: 20, monthlyBudgetUsd: 30, retentionHours: 24, queueUrl: null });
    expect(demoConfig({ DEMO_RUNS_PER_DAY: '50', DEMO_MONTHLY_BUDGET_USD: '0', DEMO_RUNS_PER_IP_PER_HOUR: 'many' })).toMatchObject({ perDay: 50, monthlyBudgetUsd: 0, perIpPerHour: 3 });
  });
});

describe('what a run costs', () => {
  it('is billed duration times memory, plus the request', () => {
    // 60 s at 3008 MB on arm64
    expect(runCost(60_000, 3008)).toBeCloseTo(60 * (3008 / 1024) * 0.0000133334 + 0.0000002, 9);
    expect(runCost(60_000, 3008)).toBeLessThan(0.003);
  });
  it('is unknown outside Lambda', () => expect(runCost(60_000, Number.NaN)).toBe(0));
});

describe('a 90-second run', () => {
  it('lasts 90 seconds unless development asks otherwise, within the function timeout', () => {
    expect(runDuration({})).toBe(90_000);
    expect(runDuration({ DEMO_DURATION_SECONDS: '45' })).toBe(45_000);
    expect(runDuration({ DEMO_DURATION_SECONDS: '9999' })).toBe(200_000);
    expect(runDuration({ DEMO_DURATION_SECONDS: 'x' })).toBe(90_000);
  });
  const visit = (reason: string, status = 200) => ({ visitor: 'explorer', pages: [{ path: '/', title: '', status, loadMs: 300 }], interactions: 0, reason, error: null, delivered: { ok: 1, failed: 0, why: {} }, pageErrors: 0 }) as never;
  it('sends the next visitor only after a normal visit', () => {
    for (const r of ['done', 'slow', 'no-links']) expect(nextVisit(visit(r))).toBe(true);
    for (const r of ['blocked', 'robots', 'error', 'http-error', 'deadline']) expect(nextVisit(visit(r))).toBe(false);
    expect(nextVisit(visit('done', 403))).toBe(false); // never got a page
  });
  it('counts the visits of each kind of visitor', () => {
    const p = applyEvents(emptyProgress(DEFAULT_VISITORS), [
      { type: 'started', visitor: 'impatient' }, { type: 'page', visitor: 'impatient', path: '/' }, { type: 'left', visitor: 'impatient', reason: 'done' },
      { type: 'started', visitor: 'impatient' }, { type: 'page', visitor: 'impatient', path: '/about' },
    ], at);
    expect(p.visitors.find((v) => v.id === 'impatient')).toMatchObject({ visits: 2, pages: 2, state: 'browsing', reason: null, path: '/about' });
  });
});

describe('the goal a demo funnel ends in', () => {
  const page = (path: string) => [{ field: 'type', op: 'eq', value: 'pageview' }, { field: 'path', op: 'eq', value: path }];
  it('goes from the start page, through a click, to a page visitors come for', () => {
    const g = demoGoal({ paths: { explorer: ['/en/', '/blog/', '/pricing/'], customer: ['/en/', '/blog/'], curious: ['/en/', '/blog/', '/blog/'] }, broken: [] }, 'https://shop.example/en/');
    expect(g).toEqual({
      name: 'Reached /pricing/', filters: page('/pricing/'),
      steps: [{ name: 'Landed on /en/', filters: page('/en/') }, { name: 'Clicked something', filters: [{ field: 'type', op: 'eq', value: 'click' }] }],
    });
  });
  it('otherwise the page most visitors reached, never a masked one', () => {
    const g = demoGoal({ paths: { explorer: ['/', '/about-us', '/order/…'], customer: ['/', '/news', '/order/…'], curious: ['/', '/news'] }, broken: [] }, 'https://x.example/');
    expect(g?.filters).toEqual(page('/news'));
  });
  it('makes none when the visitors saw only the start page', () => {
    expect(demoGoal({ paths: { impatient: ['/', '/'] }, broken: [] }, 'https://x.example/')).toBeNull();
  });
});
