import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AnalyticsEvent, Span, TriggerWebhookPayload } from '../src/contract';
import { defaultSlackTemplate, describeKpi, renderSlackTemplate, sampleAggregate, sampleCompetitorReport, sampleExecutiveSummary, sampleRows, sampleSiteReview, slackMessage, slackTemplateProblem } from '../src/lib/slackTemplate';

const ev = (over: Partial<AnalyticsEvent> = {}): AnalyticsEvent => ({
  id: 'e1', type: 'error', ts: '2026-11-16T12:00:00.000Z', sessionId: 's', anonId: 'a', userId: 'u1', url: null, path: '/cart',
  title: null, referrer: null, selector: null, elementText: null, elementTag: null, trackName: null, errorMessage: 'Boom <b>', errorStack: null,
  errorSource: null, fingerprint: null, httpMethod: null, httpUrl: null, httpRoute: null, httpStatus: null, durationMs: null, name: null,
  props: { props: { plan: 'pro & co' } }, browser: 'Chrome', os: 'macOS', device: 'desktop', country: 'SE', region: null, city: 'Stockholm',
  lat: null, lon: null, bot: null, ...over,
});
const base: TriggerWebhookPayload = {
  trigger: { id: 't', name: 'Checkout errors' }, project: { id: 'p', name: 'Shop & co' }, firedAt: '2026-11-16T12:00:00.000Z', scope: 'events',
  matches: 2, events: [ev({ id: 'old', path: '/old' }), ev()], url: 'https://wgo.example.com/#/p/p/events',
};
const md = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } });
const render = (blocks: Array<Record<string, unknown>>, p: TriggerWebhookPayload = base) => renderSlackTemplate({ blocks }, p)?.blocks;

describe('Slack message templates', () => {
  it('fills in variables, escaped in mrkdwn and as typed in plain text', () => {
    expect(render([
      { type: 'header', text: { type: 'plain_text', text: '{{ headline }} for {{project.name}}' } },
      md('{{summary}}: {{event.errorMessage}} on {{event.path}} ({{matches}})'),
    ])).toEqual([
      { type: 'header', text: { type: 'plain_text', text: '🔔 Checkout errors for Shop & co' } },
      md('2 matching events in *Shop &amp; co*: Boom &lt;b&gt; on /cart (2)'),
    ]);
  });

  it('shows when it fired in each reader’s time zone in mrkdwn, and in UTC in plain text', () => {
    const unix = Date.parse(base.firedAt) / 1000;
    expect(render([{ type: 'header', text: { type: 'plain_text', text: 'At {{time}}' } }, md('At {{time}}')])).toEqual([
      { type: 'header', text: { type: 'plain_text', text: 'At 2026-11-16 12:00 UTC' } },
      md(`At <!date^${unix}^{date_short_pretty} {time}|2026-11-16 12:00 UTC>`),
    ]);
  });

  it('reads fields of the most recent match, nested props and dotted attribute keys', () => {
    const span: Span = { traceId: 't', spanId: 's', parentSpanId: null, name: 'GET /pay', kind: 2, service: 'api', start: '', end: '', durationMs: 812, statusCode: 2, statusMessage: null, attributes: { 'http.route': '/pay/:id', 'http.status_code': 502 }, resource: {}, events: [] };
    expect(render([md('{{event.props.props.plan}} {{event.userId}} {{event.nope}}|')])).toEqual([md('pro &amp; co u1 |')]);
    expect(render([md('{{span.attributes.http.route}} {{span.attributes.http.status_code}} {{span.durationMs}}')], { ...base, scope: 'spans', events: [], spans: [span] }))
      .toEqual([md('/pay/:id 502 812')]);
  });

  it('lists recent matches, newest first', () => {
    expect(render([md('{{matches_list}}')])).toEqual([md('• error: Boom &lt;b&gt;  (/cart · Stockholm, SE)\n• error: Boom &lt;b&gt;  (/old · Stockholm, SE)')]);
  });

  it('leaves out blocks, buttons and fields that come out empty, and links that are not links', () => {
    const blocks = [
      md('{{explanation}}'),
      { type: 'section', fields: [{ type: 'mrkdwn', text: '*Path*\n{{event.path}}' }, { type: 'mrkdwn', text: '{{state}}' }], text: { type: 'mrkdwn', text: '{{value}}' } },
      { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Open' }, url: '{{url}}' }, { type: 'button', text: { type: 'plain_text', text: 'Docs' }, url: 'https://docs.example.com' }] },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '{{state}}' }] },
      { type: 'image', image_url: '{{event.nope}}', alt_text: 'x' },
      { type: 'divider' },
    ];
    expect(render(blocks, { ...base, url: '' })).toEqual([
      { type: 'section', fields: [{ type: 'mrkdwn', text: '*Path*\n/cart' }] },
      { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Docs' }, url: 'https://docs.example.com' }] },
      { type: 'divider' },
    ]);
    expect(renderSlackTemplate({ blocks: [md('{{state}}')] }, base)).toBeNull();
  });

  it('cuts text to what Slack accepts', () => {
    const [h, s, a] = render([
      { type: 'header', text: { type: 'plain_text', text: 'h'.repeat(200) } }, md('{{event.errorMessage}}'),
      { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'b'.repeat(100) }, url: '{{url}}' }] },
    ], { ...base, events: [ev({ errorMessage: 'x'.repeat(5000) })] })!;
    expect((h.text as { text: string }).text).toHaveLength(150);
    expect((s.text as { text: string }).text).toHaveLength(3000);
    expect(((a.elements as Array<{ text: { text: string } }>)[0]).text.text).toHaveLength(75);
  });

  it('has threshold/anomaly variables', () => {
    const p = { ...base, ...sampleAggregate({ kind: 'threshold', scope: 'events', metric: { agg: 'count' }, condition: { op: 'above', value: 20 }, windowMinutes: 15 }) } as TriggerWebhookPayload;
    expect(render([md('{{state}} {{value}} | {{summary}} | {{matches_list}}|')], p)).toEqual([md('firing 30 | Count in the last 15 minutes is 30, above 20. Project *Shop &amp; co*. | |')]);
    const resolved = { ...base, ...sampleAggregate({ kind: 'threshold', scope: 'events', metric: { agg: 'count' }, condition: { op: 'above', value: 20 }, windowMinutes: 15 }, 'resolved') } as TriggerWebhookPayload;
    expect(render([{ type: 'header', text: { type: 'plain_text', text: '{{headline}}' } }, md('{{explanation}}')], resolved)).toEqual([{ type: 'header', text: { type: 'plain_text', text: '✅ Resolved Checkout errors' } }]);
  });

  it('has site review variables and a default message for them', () => {
    const p: TriggerWebhookPayload = { ...base, trigger: { id: 't', name: 'Nightly review' }, ...sampleSiteReview('https://shop.test') };
    const r = p.siteReview!;
    expect(render([md('{{review.found}} new, {{review.stillOpen}} open, {{review.resolved}} fixed on {{review.origin}} ({{review.status}})')], p))
      .toEqual([md(`${r.found} new, ${r.stillOpen} open, ${r.resolved} fixed on https://shop.test (done)`)]);
    const msg = slackMessage(p);
    expect(msg.text).toBe('🔎 Nightly review: Site review of https://shop.test: 6 new findings, 7 still open, 1 resolved (24 pages reviewed).');
    expect(msg.blocks[0]).toEqual({ type: 'header', text: { type: 'plain_text', text: '🔎 Nightly review', emoji: true } });
    expect(JSON.stringify(msg.blocks[2])).toContain('🔴 Most visitors never reach the plans table (`/pricing`)');
    expect(JSON.stringify(msg.blocks[2])).toContain('…and 3 more');
    expect(JSON.stringify(msg.blocks[3])).toContain('Open the review');
    const failed = slackMessage({ ...p, ...sampleSiteReview('https://shop.test', 'failed') });
    expect(failed.text).toMatch(/^⚠️ Nightly review: The site review of https:\/\/shop.test failed: Example: no page/);
    expect(failed.blocks).toHaveLength(3); // no findings: that block is left out
  });

  it('has competitor report variables and a default message for them', () => {
    const p: TriggerWebhookPayload = { ...base, trigger: { id: 't', name: 'Competitor report' }, ...sampleCompetitorReport() };
    expect(render([md('{{report.changes}} changes among {{report.competitors}} ({{report.status}}): {{report.headline}}')], p))
      .toEqual([md('7 changes among 5 (done): Example: Acme cut its Pro plan to $19 and launched a Slack integration')]);
    const msg = slackMessage(p);
    expect(msg.text).toMatch(/^🕵️ Competitor report: Competitor report: Example: Acme cut its Pro plan/);
    expect(JSON.stringify(msg.blocks[2])).toContain('• *Acme* changed: Pro plan now $19 per month (was $29)');
    expect(JSON.stringify(msg.blocks[2])).toContain('• *Globex* removed: Free plan');
    expect(JSON.stringify(msg.blocks[2])).toContain('…and 4 more');
    expect(JSON.stringify(msg.blocks[3])).toContain('Open the report');
    const failed = slackMessage({ ...p, ...sampleCompetitorReport('failed') });
    expect(failed.text).toMatch(/^⚠️ Competitor report: The competitor report failed: Example: none of the competitors/);
    expect(failed.blocks).toHaveLength(3); // no changes: that block is left out
  });

  it('reports an executive summary run with its KPIs and highlights', () => {
    const p: TriggerWebhookPayload = { ...base, trigger: { id: 't', name: 'Weekly numbers' }, ...sampleExecutiveSummary() };
    const msg = slackMessage(p);
    expect(msg.text).toBe('📊 Weekly numbers: The executive summary “Example: Weekly summary” for 7–13 Dec 2026 is ready.');
    expect(msg.blocks.map((b) => b.type)).toEqual(['header', 'section', 'section', 'section', 'actions']);
    expect(JSON.stringify(msg.blocks[2])).toContain('• Visitors 4,210 ▲ +12%');
    expect(JSON.stringify(msg.blocks[2])).toContain('• Bounce rate 41% ▼ −2.2 pts');
    expect(JSON.stringify(msg.blocks[3])).toContain('Search clicks up 18%');
    expect(JSON.stringify(msg.blocks[4])).toContain('Open the report');
    expect(render([md('{{summary.name}} · {{summary.period}} · {{summary.status}}')], p)).toEqual([md('Example: Weekly summary · 7–13 Dec 2026 · done')]);
    const failed = slackMessage({ ...p, ...sampleExecutiveSummary('failed') });
    expect(failed.text).toMatch(/^⚠️ Weekly numbers: The executive summary “Example: Weekly summary” for 7–13 Dec 2026 failed: Example: the project’s data couldn’t be read\.$/);
    expect(failed.blocks.map((b) => b.type)).toEqual(['header', 'section', 'actions']); // nothing to list
    expect(describeKpi({ id: 'x', label: 'Spend', unit: 'money', better: 'none', currency: 'EUR', value: 1240, previous: 1000, change: 0.24, delta: 240, trend: 'up', verdict: 'neutral' })).toBe('Spend 1,240 EUR ▲ +24%');
  });

  it('keeps the default message when a design renders to nothing', () => {
    expect(slackMessage(base, { blocks: [md('{{state}}')] })).toEqual(slackMessage(base));
    expect(slackMessage(base, defaultSlackTemplate('match'))).toEqual(slackMessage(base));
    const p = { ...base, scope: 'logs', ...sampleRows('logs') } as TriggerWebhookPayload;
    expect(slackMessage(p).blocks.map((b) => b.type)).toEqual(['header', 'section', 'section', 'actions']);
  });

  it('checks the shape of a design', () => {
    expect(slackTemplateProblem({ blocks: [md('x'), { type: 'divider' }] })).toBeNull();
    expect(slackTemplateProblem([])).toMatch(/blocks/);
    expect(slackTemplateProblem({ blocks: [] })).toMatch(/at least one/);
    expect(slackTemplateProblem({ blocks: Array.from({ length: 51 }, () => ({ type: 'divider' })) })).toMatch(/50/);
    expect(slackTemplateProblem({ blocks: [{ text: 'x' }] })).toBe('Block 1 needs a "type"');
    expect(slackTemplateProblem({ blocks: [{ type: 'input' }] })).toMatch(/"input" blocks aren't supported/);
    expect(slackTemplateProblem({ blocks: [md('x'.repeat(30_000))] })).toMatch(/too large/);
  });

  it('is the same code as the dashboard’s copy (its preview shows what is sent)', () => {
    const strip = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8').split('\n').slice(1).join('\n');
    expect(strip('../../dashboard/src/lib/slackTemplate.ts')).toBe(strip('../src/lib/slackTemplate.ts'));
  });
});
