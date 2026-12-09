import type { TopologyEdge, TopologyNode, TopologyNodeKind } from '../api/contract';

/**
 * Geometry of the architecture map: nodes in columns from left (visitors) to right (data stores and external APIs),
 * services in between by how deep they sit in the call graph, ordered within a column so edges cross as little as
 * possible, and edges as curves between spread-out ports on the nodes' sides.
 */

export type Role = 'client' | 'service' | 'data';
export const ROLE: Record<TopologyNodeKind, Role> = {
  visitors: 'client', web: 'client', callers: 'client', service: 'service', database: 'data', queue: 'data', external: 'data',
};
/** Validated (dataviz validate_palette.js, dark, all pairs) against the map's surface. */
export const ROLE_COLOR: Record<Role, string> = { client: '#9887ef', service: '#00a888', data: '#d28e05' };
export const ERROR_COLOR = '#f87171';

const NODE_MAX = 196;
const NODE_MIN = 150;
/** The least room between columns: the lines and their labels live there. */
const GAP_MIN = 80;
export const NODE_H = 62;
const PAD_X = 28;
const PAD_Y = 44;
const ROW = 104;

export interface PlacedNode extends TopologyNode { x: number; y: number; col: number; ghost?: boolean }
export interface PlacedEdge {
  edge: TopologyEdge;
  d: string; // the curve
  mid: { x: number; y: number; angle: number }; // where its label goes
  at: (t: number) => { x: number; y: number };
  length: number;
  x1: number; x2: number;
  ghost?: boolean;
}
export interface Layout { nodes: PlacedNode[]; edges: PlacedEdge[]; width: number; height: number; cols: number; nodeW: number }

const KIND_ORDER: TopologyNodeKind[] = ['visitors', 'web', 'callers', 'service', 'queue', 'database', 'external'];

/** Columns: visitors 0, sites and other callers 1, services by their longest path from an entry, sinks last. */
function columns(nodes: TopologyNode[], edges: TopologyEdge[]): Map<string, number> {
  const col = new Map<string, number>();
  for (const n of nodes) {
    if (n.kind === 'visitors') col.set(n.id, 0);
    else if (n.kind === 'web' || n.kind === 'callers') col.set(n.id, 1);
    else if (n.kind === 'service') col.set(n.id, 2);
  }
  // longest path, relaxed at most |nodes| times so cycles between services can't loop forever
  const svc = edges.filter((e) => col.has(e.source) && nodes.find((n) => n.id === e.target)?.kind === 'service');
  for (let i = 0; i < nodes.length; i++) {
    let changed = false;
    for (const e of svc) {
      const want = Math.max(2, (col.get(e.source) ?? 0) + 1);
      if (want > (col.get(e.target) ?? 2) && want <= nodes.length + 2) { col.set(e.target, want); changed = true; }
    }
    if (!changed) break;
  }
  const last = Math.max(1, ...[...col.values()]) + 1;
  for (const n of nodes) if (!col.has(n.id)) col.set(n.id, last);
  // close gaps (e.g. no services: sinks right after the sites)
  const used = [...new Set(col.values())].sort((a, b) => a - b);
  for (const [id, c] of col) col.set(id, used.indexOf(c));
  return col;
}

/** The minimum width `layout` needs for `cols` columns; wider containers get wider nodes and gaps. */
export const minWidth = (cols: number) => PAD_X * 2 + cols * NODE_MIN + (cols - 1) * GAP_MIN;

/** `reserve`: room kept free on the right (for a callout), outside the columns. */
export function layout(nodes: TopologyNode[], edges: TopologyEdge[], available: number, ghost: Set<string> = new Set(), reserve = 0): Layout {
  const col = columns(nodes, edges);
  const cols = Math.max(1, ...[...col.values()].map((c) => c + 1));
  const byCol: TopologyNode[][] = Array.from({ length: cols }, () => []);
  for (const n of nodes) byCol[col.get(n.id)!].push(n);
  for (const c of byCol) c.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || b.calls - a.calls || a.label.localeCompare(b.label));

  // barycentre sweeps: each node moves toward the mean position of its neighbours in the column before/after
  const pos = new Map<string, number>();
  const index = () => byCol.forEach((c) => c.forEach((n, i) => pos.set(n.id, (i + 0.5) / c.length)));
  index();
  const weight = new Map<string, number>(edges.map((e) => [e.id, Math.sqrt(e.count + 1)]));
  for (let it = 0; it < 6; it++) {
    const forward = it % 2 === 0;
    const order = forward ? byCol.keys() : [...byCol.keys()].reverse();
    for (const ci of order) {
      const bary = new Map<string, number>();
      for (const n of byCol[ci]) {
        let s = 0, w = 0;
        for (const e of edges) {
          const other = e.target === n.id ? e.source : e.source === n.id ? e.target : null;
          if (!other) continue;
          const oc = col.get(other)!;
          if (forward ? oc >= ci : oc <= ci) continue;
          const ew = weight.get(e.id) ?? 1;
          s += pos.get(other)! * ew; w += ew;
        }
        bary.set(n.id, w ? s / w : pos.get(n.id)!);
      }
      // the visitors and clients keep their kind order on top; services and sinks follow their neighbours
      byCol[ci].sort((a, b) => (ci <= 1 ? KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) : 0) || bary.get(a.id)! - bary.get(b.id)!);
      index();
    }
  }

  const width = Math.max(available, minWidth(cols) + reserve);
  const NODE_W = Math.max(NODE_MIN, Math.min(NODE_MAX, (width - reserve - PAD_X * 2 - (cols - 1) * GAP_MIN) / cols));
  const tallest = Math.max(...byCol.map((c) => c.length));
  // a tall column (e.g. dependencies split into one node per bucket) packs its nodes closer, down to 18px apart
  const row = tallest > 6 ? Math.max(NODE_H + 18, ROW - (tallest - 6) * 6) : ROW;
  const height = Math.max(520, tallest * row + PAD_Y * 2);
  const usable = width - reserve - PAD_X * 2 - NODE_W;
  const placed = new Map<string, PlacedNode>();
  byCol.forEach((c, ci) => {
    const x = PAD_X + NODE_W / 2 + (cols === 1 ? usable / 2 : (usable * ci) / (cols - 1));
    // spread a column over the height, but not further apart than a comfortable row
    const gap = Math.min(ROW * 1.5, (height - PAD_Y * 2) / Math.max(1, c.length));
    const top = height / 2 - (gap * (c.length - 1)) / 2;
    c.forEach((n, i) => placed.set(n.id, { ...n, x, y: top + gap * i, col: ci, ghost: ghost.has(n.id) }));
  });

  // ports: the edges leaving (entering) a node fan out along its right (left) side, ordered by the other end's height
  const outs = new Map<string, TopologyEdge[]>(), ins = new Map<string, TopologyEdge[]>();
  for (const e of edges) {
    if (!placed.has(e.source) || !placed.has(e.target)) continue;
    (outs.get(e.source) ?? outs.set(e.source, []).get(e.source)!).push(e);
    (ins.get(e.target) ?? ins.set(e.target, []).get(e.target)!).push(e);
  }
  const port = (list: TopologyEdge[] | undefined, e: TopologyEdge, other: (e: TopologyEdge) => string) => {
    if (!list || list.length < 2) return 0;
    const sorted = [...list].sort((a, b) => placed.get(other(a))!.y - placed.get(other(b))!.y);
    const step = Math.min(9, (NODE_H - 18) / (list.length - 1));
    return (sorted.indexOf(e) - (list.length - 1) / 2) * step;
  };

  const placedEdges: PlacedEdge[] = [];
  for (const e of edges) {
    const a = placed.get(e.source), b = placed.get(e.target);
    if (!a || !b) continue;
    const y1 = a.y + port(outs.get(e.source), e, (x) => x.target);
    const y2 = b.y + port(ins.get(e.target), e, (x) => x.source);
    let p0: [number, number], p1: [number, number], p2: [number, number], p3: [number, number];
    if (b.col > a.col) {
      const x1 = a.x + NODE_W / 2, x2 = b.x - NODE_W / 2, dx = Math.max(48, (x2 - x1) * 0.5);
      p0 = [x1, y1]; p1 = [x1 + dx, y1]; p2 = [x2 - dx, y2]; p3 = [x2, y2];
    } else {
      // same column or backwards (a cycle): loop out under the nodes
      const x1 = a.x, x2 = b.x, drop = Math.max(a.y, b.y) + NODE_H / 2 + 46;
      p0 = [x1, a.y + NODE_H / 2]; p1 = [x1 + 60, drop]; p2 = [x2 - 60, drop]; p3 = [x2, b.y + NODE_H / 2];
    }
    const at = (t: number) => {
      const u = 1 - t;
      return {
        x: u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
        y: u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
      };
    };
    let length = 0, prev = at(0);
    for (let i = 1; i <= 24; i++) { const q = at(i / 24); length += Math.hypot(q.x - prev.x, q.y - prev.y); prev = q; }
    const m = at(0.5), m2 = at(0.52);
    placedEdges.push({
      edge: e, at, length, x1: p0[0], x2: p3[0], ghost: a.ghost || b.ghost,
      d: `M${p0[0]},${p0[1]} C${p1[0]},${p1[1]} ${p2[0]},${p2[1]} ${p3[0]},${p3[1]}`,
      mid: { ...m, angle: Math.atan2(m2.y - m.y, m2.x - m.x) },
    });
  }
  return { nodes: [...placed.values()], edges: placedEdges, width, height, cols, nodeW: NODE_W };
}
