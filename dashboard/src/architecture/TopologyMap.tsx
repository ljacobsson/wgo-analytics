import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, AppWindow, Cloud, Database, EyeOff, FileText, Layers, MousePointerClick, Server, Users, Workflow, Zap } from 'lucide-react';
import type { TopologyNodeKind, TopologyTriggerType } from '../api/contract';
import { cn, fmtMs } from '../lib/format';
import { ERROR_COLOR, NODE_H, ROLE, ROLE_COLOR, type Layout, type PlacedEdge, type PlacedNode } from './layout';
import { edgeSeries, KIND_LABEL, rateLabel, triggerId, triggersAt, triggerVerb, valueAt } from './model';

export const KIND_ICON: Record<TopologyNodeKind, typeof Users> = {
  visitors: Users, web: AppWindow, callers: Workflow, service: Server, database: Database, queue: Layers, external: Cloud,
};
export const TRIGGER_ICON: Record<TopologyTriggerType, typeof Users> = { pageview: FileText, click: MousePointerClick, request: Zap };

/** The map's own surface: it stays dark in both themes, like a control-room screen, so the glow reads. */
export const SURFACE = '#08080d';

export interface MapProps {
  layout: Layout;
  t: number;
  bucketMs: number;
  vmax: number;
  follow: string | null;
  selected: string | null; // node or edge id
  onSelect: (id: string | null) => void;
  scale: number; // the CSS scale the map is shown at (pointer positions are divided by it)
  onHide?: (id: string) => void; // right-click on a node: hide it until it's discovered again
}

interface EdgeState { p: PlacedEdge; v: number; i: number; width: number; err: number; speed: number; color1: string; color2: string; dim: boolean; on: boolean }

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function TopologyMap({ layout, t, bucketMs, vmax, follow, selected, onSelect, scale, onHide }: MapProps) {
  const [hover, setHover] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const menuEl = useRef<HTMLDivElement>(null);
  // the menu closes on a click elsewhere, Escape, scrolling and a new layout
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const down = (e: MouseEvent) => { if (!menuEl.current?.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', down);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [menu]);
  useEffect(() => setMenu(null), [layout]);
  const [tip, setTip] = useState<{ id: string; x: number; y: number } | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const nodeById = useMemo(() => new Map(layout.nodes.map((n) => [n.id, n])), [layout]);

  // what the pointer (or the selection) brings forward: a node with its edges and neighbours, or one edge
  const focus = hover ?? selected;
  const focusSet = useMemo(() => {
    if (!focus) return null;
    const ids = new Set<string>([focus]);
    for (const e of layout.edges) {
      if (e.edge.id === focus) { ids.add(e.edge.source); ids.add(e.edge.target); }
      if (e.edge.source === focus || e.edge.target === focus) { ids.add(e.edge.id); ids.add(e.edge.source); ids.add(e.edge.target); }
    }
    return ids;
  }, [focus, layout]);

  const edges: EdgeState[] = layout.edges.map((p) => {
    const s = p.ghost ? null : edgeSeries(p.edge, follow);
    const v = s ? valueAt(s.series, t) : 0;
    const i = Math.min(1, Math.sqrt(v / vmax));
    const err = s ? Math.min(1, s.errorShare(t)) : 0;
    const a = nodeById.get(p.edge.source)!, b = nodeById.get(p.edge.target)!;
    return {
      p, v, i, err, on: v > 0.05 || !!p.ghost,
      width: p.ghost ? 1.5 : v > 0.05 ? 1.2 + 10.5 * i : 0,
      speed: 26 + 130 * i,
      color1: ROLE_COLOR[ROLE[a.kind]], color2: ROLE_COLOR[ROLE[b.kind]],
      dim: (!!focusSet && !focusSet.has(p.edge.id)) || (!!follow && !s),
    };
  });

  // node activity at t: what comes in (for the entry points, which nothing calls: what goes out)
  const inbound = new Map<string, { v: number; err: number }>(), outbound = new Map<string, number>();
  for (const e of edges) {
    const a = inbound.get(e.p.edge.target) ?? { v: 0, err: 0 };
    a.v += e.v; a.err += e.v * e.err;
    inbound.set(e.p.edge.target, a);
    outbound.set(e.p.edge.source, (outbound.get(e.p.edge.source) ?? 0) + e.v);
  }
  const activity = new Map(layout.nodes.map((n) => [n.id, inbound.get(n.id) ?? { v: outbound.get(n.id) ?? 0, err: 0 }]));
  const nodeMax = Math.max(1, ...[...activity.values()].map((a) => a.v));

  // particles: one loop moves every edge's dots at its own speed, so speed changes never make them jump
  const dots = useRef(new Map<string, SVGPathElement>());
  const speeds = useRef(new Map<string, number>());
  speeds.current = new Map(edges.map((e) => [e.p.edge.id, e.on ? e.speed : 0]));
  useEffect(() => {
    if (reduceMotion()) return;
    let raf = 0, last = performance.now();
    const offsets = new Map<string, number>();
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000); last = now;
      for (const [id, el] of dots.current) {
        const o = (offsets.get(id) ?? 0) - (speeds.current.get(id) ?? 0) * dt;
        offsets.set(id, o % 1200);
        el.style.strokeDashoffset = String(o % 1200);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  const labels = placeLabels(edges, t, bucketMs, layout, focusSet, follow);
  const tipEdge = tip ? edges.find((e) => e.p.edge.id === tip.id) : undefined;

  return (
    <div ref={wrap} className="topo-surface relative overflow-hidden" style={{ height: layout.height }}
      onMouseLeave={() => { setHover(null); setTip(null); }}
      onClick={(e) => { if (e.target === e.currentTarget || (e.target as Element).tagName === 'svg') onSelect(null); }}>
      <svg width={layout.width} height={layout.height} className="absolute inset-0 block" role="img" aria-label="Architecture map">
        <defs>
          <filter id="topo-glow" filterUnits="userSpaceOnUse" x="0" y="0" width={layout.width} height={layout.height}>
            <feGaussianBlur stdDeviation="7" />
          </filter>
          <filter id="topo-soft" filterUnits="userSpaceOnUse" x="0" y="0" width={layout.width} height={layout.height}>
            <feGaussianBlur stdDeviation="2.2" />
          </filter>
          {edges.map((e) => (
            <linearGradient key={e.p.edge.id} id={gid(e.p.edge.id)} gradientUnits="userSpaceOnUse" x1={e.p.x1} y1="0" x2={e.p.x2} y2="0">
              <stop offset="0" stopColor={e.color1} /><stop offset="1" stopColor={e.color2} />
            </linearGradient>
          ))}
        </defs>

        {/* the structure: every connection seen in the range, quiet when idle */}
        {edges.map((e) => (
          <path key={'base' + e.p.edge.id} d={e.p.d} fill="none" stroke={e.p.ghost ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.07)'} strokeWidth={1.2}
            strokeDasharray={e.p.ghost ? '5 7' : undefined} className="transition-opacity duration-300" opacity={e.dim ? 0.35 : 1} />
        ))}
        {/* the glow */}
        <g style={{ mixBlendMode: 'screen' }}>
          {edges.map((e) => e.on && !e.p.ghost && (
            <path key={'halo' + e.p.edge.id} d={e.p.d} fill="none" stroke={`url(#${gid(e.p.edge.id)})`} strokeWidth={e.width * 2.6 + 6} strokeLinecap="round"
              filter="url(#topo-glow)" opacity={e.dim ? 0.04 : 0.18 + 0.5 * e.i} />
          ))}
        </g>
        {/* the lines */}
        {edges.map((e) => e.on && !e.p.ghost && (
          <g key={'core' + e.p.edge.id} opacity={e.dim ? 0.12 : 1} className="transition-opacity duration-300">
            <path d={e.p.d} fill="none" stroke={`url(#${gid(e.p.edge.id)})`} strokeWidth={e.width} strokeLinecap="round" opacity={0.55 + 0.4 * e.i} />
            {e.err > 0.005 && <path d={e.p.d} fill="none" stroke={ERROR_COLOR} strokeWidth={e.width} strokeLinecap="round" opacity={Math.min(0.95, 0.15 + e.err * 3)} />}
            <path d={e.p.d} fill="none" stroke="#fff" strokeWidth={Math.max(0.6, e.width * 0.22)} strokeLinecap="round" opacity={0.18 + 0.3 * e.i} filter="url(#topo-soft)" />
          </g>
        ))}
        {/* what flows */}
        {edges.map((e) => (e.on || e.p.ghost) && (
          <path key={'dots' + e.p.edge.id} ref={(el) => { if (el) dots.current.set(e.p.edge.id, el); else dots.current.delete(e.p.edge.id); }}
            d={e.p.d} fill="none" stroke={e.p.ghost ? 'rgba(255,255,255,0.5)' : e.err > 0.25 ? '#ffd2d2' : '#ffffff'} strokeLinecap="round"
            strokeWidth={e.p.ghost ? 2 : Math.max(2, Math.min(5, e.width * 0.5))} strokeDasharray={`0 ${e.p.ghost ? 40 : period(e.i)}`}
            opacity={e.dim ? 0.06 : e.p.ghost ? 0.5 : 0.5 + 0.5 * e.i} style={{ filter: e.p.ghost ? undefined : `drop-shadow(0 0 3px ${e.color2})` }} />
        ))}
        {/* hit areas */}
        {edges.map((e) => !e.p.ghost && (
          <path key={'hit' + e.p.edge.id} d={e.p.d} fill="none" stroke="transparent" strokeWidth={Math.max(16, e.width + 10)} className="cursor-pointer"
            onMouseEnter={() => setHover(e.p.edge.id)}
            onMouseMove={(ev) => { const r = wrap.current!.getBoundingClientRect(); setTip({ id: e.p.edge.id, x: (ev.clientX - r.left) / scale, y: (ev.clientY - r.top) / scale }); }}
            onMouseLeave={() => { setHover(null); setTip(null); }}
            onClick={(ev) => { ev.stopPropagation(); onSelect(e.p.edge.id); }} />
        ))}
        {/* what started it, on the line */}
        {labels.map((l) => (
          <g key={'lbl' + l.id} transform={`translate(${l.x},${l.y})`} className="pointer-events-none transition-opacity duration-200" opacity={l.dim ? 0.15 : 1}>
            <rect x={-l.w / 2} y={-15} width={l.w} height={30} rx={8} fill={SURFACE} fillOpacity={0.82} stroke="rgba(255,255,255,0.09)" />
            <l.Icon x={-l.w / 2 + 8} y={-11} width={12} height={12} color={l.color} strokeWidth={2.2} />
            <text x={-l.w / 2 + 25} y={-1} fontSize={11.5} fontWeight={500} fill="#f0efec">{l.text}</text>
            <text x={-l.w / 2 + 25} y={11} fontSize={10} fill="#8d8c9c" className="tnum">{l.sub}</text>
          </g>
        ))}
      </svg>

      {layout.nodes.map((n) => {
        const a = activity.get(n.id) ?? { v: 0, err: 0 };
        return <NodeCard key={n.id} n={n} w={layout.nodeW} v={a.v} errShare={a.v ? a.err / a.v : 0} glow={Math.sqrt(a.v / nodeMax)} bucketMs={bucketMs}
          dim={!!focusSet && !focusSet.has(n.id)} selected={selected === n.id}
          onEnter={() => setHover(n.id)} onLeave={() => setHover(null)} onClick={() => onSelect(n.ghost ? null : n.id)}
          onMenu={onHide && !n.ghost && n.kind !== 'visitors' ? (ev) => {
            ev.preventDefault();
            const r = wrap.current!.getBoundingClientRect();
            // from the keyboard (no pointer position): at the node
            const at = ev.clientX || ev.clientY ? { x: (ev.clientX - r.left) / scale, y: (ev.clientY - r.top) / scale } : { x: n.x, y: n.y };
            setTip(null); setMenu({ id: n.id, ...at });
          } : undefined} />;
      })}

      {menu && onHide && (
        <div ref={menuEl} role="menu" aria-label="Node actions" className="anim-pop absolute z-40 min-w-[250px] rounded-xl border border-white/10 bg-[#12121a]/95 p-1 text-[12.5px] text-[#f0efec] shadow-2xl backdrop-blur"
          style={{ left: Math.max(4, Math.min(menu.x, layout.width - 262)), top: Math.max(4, Math.min(menu.y, layout.height - 70)) }}
          onClick={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
          <button type="button" role="menuitem" autoFocus onClick={() => { onHide(menu.id); setMenu(null); }}
            className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-white/[0.07] focus:bg-white/[0.07] focus:outline-none cursor-pointer">
            <EyeOff size={14} className="mt-0.5 shrink-0 text-[#a3a2b0]" />
            <span>
              <span className="block">Hide until it’s discovered again</span>
              <span className="mt-0.5 block text-[11px] text-[#8d8c9c]">It comes back when it gets new traffic</span>
            </span>
          </button>
        </div>
      )}

      {tip && tipEdge && <EdgeTip e={tipEdge} t={t} bucketMs={bucketMs} x={tip.x} y={tip.y} w={layout.width} h={layout.height} from={nodeById.get(tipEdge.p.edge.source)!} to={nodeById.get(tipEdge.p.edge.target)!} />}
    </div>
  );
}

const gid = (id: string) => 'tg-' + id.replace(/[^a-zA-Z0-9_-]/g, (c) => c.charCodeAt(0).toString(36));
/** Distance between dots: busier lines carry more of them. */
const period = (i: number) => (i > 0.7 ? 18 : i > 0.45 ? 24 : i > 0.25 ? 32 : i > 0.1 ? 46 : 70);

function NodeCard({ n, w, v, errShare, glow, bucketMs, dim, selected, onEnter, onLeave, onClick, onMenu }: {
  n: PlacedNode; w: number; v: number; errShare: number; glow: number; bucketMs: number; dim: boolean; selected: boolean; onEnter: () => void; onLeave: () => void; onClick: () => void;
  onMenu?: (e: React.MouseEvent) => void;
}) {
  const Icon = KIND_ICON[n.kind];
  const c = n.ghost ? '#6c6b7a' : ROLE_COLOR[ROLE[n.kind]];
  const g = n.ghost ? 0 : glow;
  return (
    <button type="button" onMouseEnter={onEnter} onMouseLeave={onLeave} onClick={(e) => { e.stopPropagation(); onClick(); }} onContextMenu={onMenu}
      className={cn('topo-node absolute flex items-center rounded-[14px] text-left', w < 180 ? 'gap-2 px-2' : 'gap-2.5 px-2.5', 'transition-[opacity,box-shadow,border-color] duration-300 cursor-pointer', n.ghost && 'topo-ghost', dim && 'opacity-35', selected && 'topo-selected', errShare >= 0.05 && 'topo-failing')}
      style={{
        left: n.x - w / 2, top: n.y - NODE_H / 2, width: w, height: NODE_H, '--c': c, '--g': g.toFixed(3),
      } as React.CSSProperties}
      aria-label={`${n.label}, ${KIND_LABEL[n.kind]}`}>
      <span className={cn('topo-icon relative grid shrink-0 place-items-center rounded-[11px]', w < 180 ? 'h-[30px] w-[30px]' : 'h-9 w-9')}>
        <Icon size={w < 180 ? 15 : 17} strokeWidth={1.9} />
        {g > 0.04 && <span className="topo-ping absolute inset-0 rounded-[11px]" style={{ animationDuration: `${2.6 - 1.4 * g}s` }} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className={cn('block truncate font-medium leading-tight text-[#f0efec]', w < 180 ? 'text-[12px]' : 'text-[12.5px]')} title={n.label}>{n.label}</span>
        <span className="mt-0.5 block truncate text-[10.5px] leading-tight text-[#8d8c9c]">
          {n.ghost || v <= 0.05 ? n.sub ?? KIND_LABEL[n.kind] : (
            <>
              <span className="tnum">{rateLabel(v, bucketMs)}</span>
              {errShare >= 0.005
                ? <span className="tnum" style={{ color: ERROR_COLOR }} title="Share of calls that failed"> · <AlertTriangle size={9} className="inline -translate-y-px" /> {(errShare * 100).toFixed(errShare >= 0.1 ? 0 : 1)}%</span>
                : <> · {n.sub ?? KIND_LABEL[n.kind]}</>}
            </>
          )}
        </span>
      </span>
    </button>
  );
}

interface Label { id: string; x: number; y: number; w: number; text: string; sub: string; Icon: typeof Users; color: string; dim: boolean }

/**
 * One label per active line: its busiest trigger right now. Busier lines place theirs first; a label that would
 * cover another (or a node) slides along its curve, and is left out when nowhere fits (hovering shows it).
 */
function placeLabels(edges: EdgeState[], t: number, bucketMs: number, layout: Layout, focus: Set<string> | null, follow: string | null): Label[] {
  const half = layout.nodeW / 2;
  const boxes: Array<[number, number, number, number]> = layout.nodes.map((n) => [n.x - half - 6, n.y - NODE_H / 2 - 6, n.x + half + 6, n.y + NODE_H / 2 + 6]);
  const hit = (b: [number, number, number, number]) => boxes.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]);
  const out: Label[] = [];
  const order = [...edges].filter((e) => e.on && !e.p.ghost).sort((a, b) => Number(!!focus?.has(b.p.edge.id)) - Number(!!focus?.has(a.p.edge.id)) || b.v - a.v);
  for (const e of order) {
    const busy = triggersAt(e.p.edge, t);
    const top = follow ? busy.find((x) => triggerId(x.trigger) === follow) : busy[0];
    if (!top) continue;
    const name = top.trigger.label.length > 26 ? top.trigger.label.slice(0, 25) + '…' : top.trigger.label;
    const text = `${triggerVerb(top.trigger.type)} ${name}`;
    const more = follow ? 0 : busy.length - 1;
    const sub = `${rateLabel(e.v, bucketMs)}${more > 0 ? ` · +${more} more` : ''}${e.err >= 0.01 ? ` · ${Math.round(e.err * 100)}% failed` : ''}`;
    const w = Math.max(text.length * 6.3, sub.length * 5.5) + 34;
    for (const f of [0.5, 0.38, 0.62, 0.28, 0.72]) {
      const p = e.p.at(f);
      const b: [number, number, number, number] = [p.x - w / 2 - 4, p.y - 18, p.x + w / 2 + 4, p.y + 18];
      if (p.x - w / 2 < 4 || p.x + w / 2 > layout.width - 4 || hit(b)) continue;
      boxes.push(b);
      out.push({ id: e.p.edge.id, x: p.x, y: p.y, w, text, sub, Icon: TRIGGER_ICON[top.trigger.type], color: e.color1, dim: e.dim });
      break;
    }
  }
  return out;
}

function EdgeTip({ e, t, bucketMs, x, y, w, h, from, to }: { e: EdgeState; t: number; bucketMs: number; x: number; y: number; w: number; h: number; from: PlacedNode; to: PlacedNode }) {
  const busy = triggersAt(e.p.edge, t).slice(0, 5);
  const left = x + 300 > w ? x - 296 : x + 16;
  // below the pointer, or above it when it would run off the map
  const tall = 92 + busy.length * 20;
  const top = y + 14 + tall > h ? Math.max(4, y - tall - 10) : y + 14;
  return (
    <div className="pointer-events-none absolute z-20 w-[280px] rounded-xl border border-white/10 bg-[#12121a]/95 p-3 text-[12px] text-[#f0efec] shadow-2xl backdrop-blur" style={{ left, top }}>
      <div className="flex items-center gap-1.5 font-medium"><span className="truncate">{from.label}</span><span className="text-[#6c6b7a]">→</span><span className="truncate">{to.label}</span></div>
      <div className="mt-0.5 text-[11px] text-[#8d8c9c] tnum">{rateLabel(e.v, bucketMs)}{e.p.edge.avgMs != null && <> · avg {fmtMs(e.p.edge.avgMs)}</>}{e.err >= 0.005 && <> · <span style={{ color: ERROR_COLOR }}>{(e.err * 100).toFixed(1)}% failed</span></>}</div>
      {busy.length > 0 && <div className="mt-2 space-y-1 border-t border-white/10 pt-2">
        {busy.map(({ trigger: tr, value }) => {
          const Icon = TRIGGER_ICON[tr.type];
          return (
            <div key={tr.type + tr.key} className="flex items-center gap-2">
              <Icon size={12} className="shrink-0 text-[#8d8c9c]" />
              <span className="min-w-0 flex-1 truncate">{triggerVerb(tr.type)} {tr.label}</span>
              <span className="shrink-0 tnum text-[#8d8c9c]">{rateLabel(value, bucketMs)}</span>
            </div>
          );
        })}
      </div>}
      <div className="mt-2 text-[10.5px] text-[#6c6b7a]">Click for details</div>
    </div>
  );
}

