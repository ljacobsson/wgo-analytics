import { describe, expect, it } from 'vitest';
import type { TopologyEdge, TopologyNode, TopologyResponse } from '../src/contract';
import { hideNodes, type HiddenNode } from '../src/lib/topology';

const FROM = Date.parse('2026-12-10T10:00:00Z');
const MIN = 60_000;

const node = (id: string, kind: TopologyNode['kind'], calls = 0): TopologyNode => ({ id, kind, label: id, sub: null, calls, errors: 0, depType: null });
/** An edge with traffic in the given minute buckets (one call each). */
const edge = (source: string, target: string, buckets: number[]): TopologyEdge => {
  const series = new Array<number>(10).fill(0);
  for (const b of buckets) series[b] += 1;
  return { id: `${source}>${target}`, source, target, count: buckets.length, errors: 0, avgMs: null, series, errorSeries: new Array<number>(10).fill(0), triggers: [], otherTriggers: 0, operations: [] };
};

/** visitors → shop → api → (pg, old-db); old-svc → old-db; old-svc is only called by api. */
function map(): TopologyResponse {
  const edges = [
    edge('visitors', 'web:shop', [0, 5, 9]),
    edge('web:shop', 'svc:api', [0, 5, 9]),
    edge('svc:api', 'db:pg', [0, 5, 9]),
    edge('svc:api', 'svc:old', [0, 1]),
    edge('svc:old', 'db:legacy', [0, 1]),
  ];
  return {
    from: new Date(FROM).toISOString(), to: new Date(FROM + 10 * MIN).toISOString(), bucketMs: MIN, buckets: 10,
    nodes: [node('visitors', 'visitors', 3), node('web:shop', 'web', 3), node('svc:api', 'service', 5), node('db:pg', 'database', 3), node('svc:old', 'service', 2), node('db:legacy', 'database', 2)],
    edges, backend: true, backendEver: true, linked: 3, unlinked: 0, hidden: [],
  };
}
const hidden = (entries: Array<[string, number]>) => new Map<string, HiddenNode>(entries.map(([id, at]) => [id, { by: 'a@example.com', at }]));
const ids = (t: TopologyResponse) => t.nodes.map((n) => n.id).sort();

describe('hideNodes', () => {
  it('leaves a node off with its lines and the nodes only it reached, and lists it', () => {
    const t = hideNodes(map(), hidden([['svc:old', FROM + 3 * MIN]]));
    expect(ids(t)).toEqual(['db:pg', 'svc:api', 'visitors', 'web:shop']);
    expect(t.edges.map((e) => e.id)).not.toContain('svc:api>svc:old');
    expect(t.edges.map((e) => e.id)).not.toContain('svc:old>db:legacy');
    expect(t.hidden).toEqual([{ id: 'svc:old', kind: 'service', label: 'svc:old', sub: null, hiddenBy: 'a@example.com', hiddenAt: new Date(FROM + 3 * MIN).toISOString() }]);
    expect(t.backend).toBe(true);
  });

  it('shows a node again once it has traffic in a bucket that starts after the hiding', () => {
    // hidden at 10:00:30: bucket 1 (10:01) has traffic, so it's discovered again
    const t = hideNodes(map(), hidden([['svc:old', FROM + 30_000]]));
    expect(ids(t)).toContain('svc:old');
    expect(t.hidden).toEqual([]);
    // traffic only in the bucket the hiding falls in doesn't count: it may be from before
    expect(ids(hideNodes(map(), hidden([['svc:old', FROM + 90_000]])))).not.toContain('svc:old');
  });

  it('counts traffic out of a node too, and a hiding before the range', () => {
    expect(ids(hideNodes(map(), hidden([['svc:api', FROM + 6 * MIN]])))).toContain('svc:api'); // bucket 9
    expect(ids(hideNodes(map(), hidden([['svc:old', FROM - 60 * MIN]])))).toContain('svc:old');
  });

  it('takes the calls of a hidden caller off the nodes it called', () => {
    const t = hideNodes(map(), hidden([['web:shop', FROM + 9.5 * MIN]]));
    expect(ids(t)).toEqual(['db:legacy', 'db:pg', 'svc:api', 'svc:old']);
    expect(t.nodes.find((n) => n.id === 'svc:api')!.calls).toBe(2);
  });

  it('never hides the visitors, and leaves the map alone without hidden nodes', () => {
    expect(ids(hideNodes(map(), hidden([['visitors', FROM + 20 * MIN]])))).toContain('visitors');
    const m = map();
    expect(hideNodes(m, new Map())).toBe(m);
  });
});
