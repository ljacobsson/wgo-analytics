import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/demo/simulate', () => ({
  DEFAULT_DURATION_MS: 90_000,
  simulate: vi.fn(async (o: { onEvent: (e: unknown) => void }) => {
    o.onEvent({ type: 'page', visitor: 'mobile', path: '/', title: 'Home', status: 200, loadMs: 300 });
    o.onEvent({ type: 'screenshot', visitor: 'mobile', jpeg: '/9j/4AAQ' });
    return { outcome: 'done', startUrl: 'https://example.com/', visitors: [], network: { bytes: 0, connections: 0, refused: 0, overBudget: false, refusedHosts: [] }, durationMs: 1, error: null };
  }),
}));

describe('runDemo', () => {
  it('sends the screenshot as its own report, before the finish, and the rest as progress events', async () => {
    const { runDemo } = await import('../src/handlers/demosim');
    const bodies: Array<{ kind: string; events?: Array<{ type: string }>; jpeg?: string }> = [];
    await runDemo({ id: 'r', url: 'https://example.com/', writeKey: 'wk', secret: 's', visitors: undefined } as never, async (b) => { bodies.push(b as never); });
    expect(bodies.map((b) => b.kind)).toEqual(['start', 'screenshot', 'events', 'finish']);
    expect(bodies[1].jpeg).toBe('/9j/4AAQ');
    expect(bodies[2].events?.map((e) => e.type)).toEqual(['page']);
  });
});
