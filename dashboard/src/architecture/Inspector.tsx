import { ArrowRight, Crosshair, EyeOff, ListTree, ScrollText, Split, Waypoints, X } from 'lucide-react';
import type { Filter, TopologyEdge, TopologyTrigger } from '../api/contract';
import { Sparkline } from '../charts/Sparkline';
import { cn, fmtMs, fmtNum } from '../lib/format';
import { currentFilters, FILTER_PARAM, mergeFilters } from '../lib/filters';
import { navigate, pageHref } from '../lib/router';
import { ERROR_COLOR, ROLE, ROLE_COLOR, type Layout, type PlacedNode } from './layout';
import { KIND_LABEL, rateLabel, triggerId, triggerVerb, valueAt } from './model';
import { KIND_ICON, TRIGGER_ICON } from './TopologyMap';

interface Props {
  pid: string;
  params: URLSearchParams;
  layout: Layout;
  id: string;
  t: number;
  bucketMs: number;
  follow: string | null;
  setFollow: (id: string | null) => void;
  onSelect: (id: string | null) => void;
  atLabel: string; // the playhead's time, e.g. "21:31"
  onSplit: (depType: string) => void; // opens the choice of how a kind of dependency splits into nodes
  onHide?: (id: string) => void; // hides a node until it's discovered again
}

const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(a / b >= 0.1 ? 0 : 1)}%` : '–');
const svcName = (id: string) => (id.startsWith('svc:') ? id.slice(4) : null);

/** Details of the selected line or node, docked on the map's right. */
export function Inspector(p: Props) {
  const edge = p.layout.edges.find((e) => e.edge.id === p.id)?.edge;
  const node = p.layout.nodes.find((n) => n.id === p.id);
  if (!edge && !node) return null;
  return (
    <aside className="anim-pop absolute bottom-3 right-3 top-3 z-30 flex w-[min(360px,calc(100%-24px))] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#101018]/92 text-[#f0efec] shadow-[0_20px_60px_-10px_rgba(0,0,0,0.8)] backdrop-blur-xl"
      onClick={(e) => e.stopPropagation()}>
      {edge ? <EdgeDetails {...p} edge={edge} /> : <NodeDetails {...p} node={node!} />}
    </aside>
  );
}

function Header({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div className="flex items-start gap-2 border-b border-white/[0.07] px-4 py-3">
      <div className="min-w-0 flex-1">{children}</div>
      <button type="button" onClick={onClose} aria-label="Close" className="rounded-md p-1 text-[#8d8c9c] hover:bg-white/5 hover:text-[#f0efec] cursor-pointer"><X size={15} /></button>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: React.ReactNode; tone?: string }) {
  return (
    <div className="rounded-xl bg-white/[0.035] px-3 py-2">
      <div className="text-[10.5px] text-[#8d8c9c]">{label}</div>
      <div className="mt-0.5 text-[15px] font-semibold tnum" style={tone ? { color: tone } : undefined}>{value}</div>
    </div>
  );
}

const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <div className="space-y-1.5"><div className="text-[11.5px] font-medium text-[#8d8c9c]">{title}</div>{children}</div>
);

function LinkButton({ icon, children, onClick }: { icon: React.ReactNode; children: React.ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1.5 text-[12px] text-[#d6d5de] transition hover:border-white/20 hover:bg-white/5 cursor-pointer">
      {icon}{children}
    </button>
  );
}

/** Where a trigger's own events are: the page or click on Events, or (a request nothing on the site started) Traces. */
function triggerHref(pid: string, params: URLSearchParams, tr: TopologyTrigger): string {
  if (tr.type === 'request') return pageHref(pid, 'traces', params, { q: tr.key });
  const f: Filter[] = tr.type === 'click'
    ? [{ field: 'type', op: 'eq', value: 'click' }, { field: 'selector', op: 'eq', value: tr.key }]
    : [{ field: 'type', op: 'eq', value: 'pageview' }, { field: 'path', op: 'eq', value: tr.key }];
  return pageHref(pid, 'events', params, { [FILTER_PARAM.events]: JSON.stringify(mergeFilters(currentFilters('events'), f)) });
}

function EdgeDetails({ pid, params, layout, edge, t, bucketMs, follow, setFollow, onSelect, atLabel }: Props & { edge: TopologyEdge }) {
  const from = layout.nodes.find((n) => n.id === edge.source)!, to = layout.nodes.find((n) => n.id === edge.target)!;
  const now = valueAt(edge.series, t);
  const color = ROLE_COLOR[ROLE[from.kind]];
  const target = svcName(edge.target), source = svcName(edge.source);
  return (
    <>
      <Header onClose={() => onSelect(null)}>
        <div className="flex items-center gap-1.5 text-[13.5px] font-semibold">
          <button type="button" className="truncate hover:underline cursor-pointer" onClick={() => onSelect(from.id)}>{from.label}</button>
          <ArrowRight size={13} className="shrink-0 text-[#6c6b7a]" />
          <button type="button" className="truncate hover:underline cursor-pointer" onClick={() => onSelect(to.id)}>{to.label}</button>
        </div>
        <div className="mt-0.5 text-[11.5px] text-[#8d8c9c]">{edge.source === 'visitors' ? 'Pageviews and clicks' : 'Calls'} in the range</div>
      </Header>
      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3">
        <div className="grid grid-cols-2 gap-2">
          <Stat label="In the range" value={fmtNum(edge.count)} />
          <Stat label={`At ${atLabel}`} value={rateLabel(now, bucketMs)} />
          <Stat label={edge.source === 'visitors' ? 'JavaScript errors' : 'Failed'} value={<>{fmtNum(edge.errors)} <span className="text-[11px] font-normal text-[#8d8c9c]">{pct(edge.errors, edge.count)}</span></>} tone={edge.errors ? ERROR_COLOR : undefined} />
          <Stat label="Avg duration" value={edge.avgMs != null ? fmtMs(edge.avgMs) : '–'} />
        </div>

        <Section title="What triggered it">
          <div className="space-y-0.5">
            {edge.triggers.map((tr) => {
              const Icon = TRIGGER_ICON[tr.type];
              const tid = triggerId(tr), on = follow === tid;
              return (
                <div key={tid} className={cn('group rounded-lg px-2 py-1.5 transition', on ? 'bg-[#9887ef]/15' : 'hover:bg-white/[0.04]')}>
                  <div className="flex items-center gap-2">
                    <Icon size={13} className="shrink-0 text-[#8d8c9c]" />
                    <button type="button" className="min-w-0 flex-1 truncate text-left text-[12.5px] hover:underline cursor-pointer" title={`${tr.key}: show these events`} onClick={() => navigate(triggerHref(pid, params, tr))}>
                      {triggerVerb(tr.type)} {tr.label}
                    </button>
                    <span className="shrink-0 text-[11.5px] tnum text-[#8d8c9c]">{fmtNum(tr.count)}</span>
                    <button type="button" onClick={() => setFollow(on ? null : tid)} title={on ? 'Stop following' : 'Follow it through the system'} aria-pressed={on}
                      className={cn('shrink-0 rounded-md p-1 transition cursor-pointer', on ? 'text-[#c9c0ff]' : 'text-[#6c6b7a] hover:bg-white/5 hover:text-[#f0efec]')}>
                      <Crosshair size={13} />
                    </button>
                  </div>
                  <div className="mt-1 flex items-center gap-2 pl-[21px]">
                    <div className="h-5 min-w-0 flex-1"><Sparkline data={tr.series} color={color} height={20} /></div>
                    <span className="w-[120px] shrink-0 truncate text-right text-[10.5px] text-[#6c6b7a]">
                      {tr.errors > 0 ? <span style={{ color: ERROR_COLOR }}>{pct(tr.errors, tr.count)} failed</span> : tr.page ? <>on {tr.page}</> : null}
                    </span>
                  </div>
                </div>
              );
            })}
            {edge.otherTriggers > 0 && <div className="px-2 pt-1 text-[11.5px] text-[#6c6b7a]">{fmtNum(edge.otherTriggers)} more from other triggers</div>}
          </div>
        </Section>

        {edge.operations.length > 0 && (
          <Section title={edge.target.startsWith('svc:') ? 'Operations' : 'Calls made'}>
            <div className="space-y-1">
              {edge.operations.map((o) => (
                <div key={o.name} className="flex items-center gap-2 text-[12px]">
                  <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[#d6d5de]" title={o.name}>{o.name}</span>
                  <span className="relative h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-white/5"><i className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${(o.count / edge.operations[0].count) * 100}%`, background: color }} /></span>
                  <span className="w-12 shrink-0 text-right tnum text-[#8d8c9c]">{fmtNum(o.count)}</span>
                </div>
              ))}
            </div>
          </Section>
        )}
      </div>
      {(target || source) && (
        <div className="flex flex-wrap gap-2 border-t border-white/[0.07] px-4 py-3">
          <LinkButton icon={<Waypoints size={13} />} onClick={() => navigate(pageHref(pid, 'traces', params, { service: (target ?? source)!, ...(edge.operations[0] && target ? { q: edge.operations[0].name } : {}) }))}>Traces</LinkButton>
          <LinkButton icon={<ScrollText size={13} />} onClick={() => navigate(pageHref(pid, 'logs', params, { service: (target ?? source)! }))}>Logs</LinkButton>
        </div>
      )}
    </>
  );
}

function NodeDetails({ pid, params, layout, node, t, bucketMs, onSelect, onSplit, onHide }: Props & { node: PlacedNode }) {
  const Icon = KIND_ICON[node.kind];
  const color = ROLE_COLOR[ROLE[node.kind]];
  const ins = layout.edges.filter((e) => e.edge.target === node.id).map((e) => e.edge);
  const outs = layout.edges.filter((e) => e.edge.source === node.id).map((e) => e.edge);
  const label = (id: string) => layout.nodes.find((n) => n.id === id)?.label ?? id;
  const svc = svcName(node.id);
  const list = (edges: TopologyEdge[], other: (e: TopologyEdge) => string) => (
    <div className="space-y-0.5">
      {edges.map((e) => (
        <button key={e.id} type="button" onClick={() => onSelect(e.id)} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] transition hover:bg-white/[0.04] cursor-pointer">
          <span className="min-w-0 flex-1 truncate">{label(other(e))}</span>
          <span className="shrink-0 text-[11px] tnum text-[#8d8c9c]">{rateLabel(valueAt(e.series, t), bucketMs)}</span>
          <span className="w-14 shrink-0 text-right text-[11.5px] tnum">{fmtNum(e.count)}</span>
        </button>
      ))}
    </div>
  );
  return (
    <>
      <Header onClose={() => onSelect(null)}>
        <div className="flex items-center gap-2.5">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px]" style={{ background: `${color}26`, color }}><Icon size={16} /></span>
          <div className="min-w-0">
            <div className="truncate text-[13.5px] font-semibold">{node.label}</div>
            <div className="truncate text-[11.5px] text-[#8d8c9c]">{KIND_LABEL[node.kind]}{node.sub && node.kind !== 'callers' ? ` · ${node.sub}` : ''}</div>
          </div>
        </div>
      </Header>
      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3">
        <div className="grid grid-cols-2 gap-2">
          <Stat label={node.kind === 'visitors' ? 'Sessions' : node.kind === 'web' ? 'Pageviews and clicks' : 'Calls received'} value={fmtNum(node.kind === 'visitors' || node.kind === 'callers' ? node.calls || outs.reduce((s, e) => s + e.count, 0) : node.calls)} />
          <Stat label={node.kind === 'web' ? 'JavaScript errors' : 'Failed'} value={<>{fmtNum(node.errors)} <span className="text-[11px] font-normal text-[#8d8c9c]">{pct(node.errors, node.calls)}</span></>} tone={node.errors ? ERROR_COLOR : undefined} />
        </div>
        {node.kind === 'callers' && <p className="text-[12px] leading-relaxed text-[#8d8c9c]">Traces that no pageview or click on your sites started: other API clients, scheduled jobs, mobile apps, and requests from pages running an older web script.</p>}
        {ins.length > 0 && <Section title="Called by">{list(ins, (e) => e.source)}</Section>}
        {outs.length > 0 && <Section title={node.kind === 'visitors' ? 'Visits' : 'Calls'}>{list(outs, (e) => e.target)}</Section>}
      </div>
      {node.depType && (
        <div className="border-t border-white/[0.07] px-4 py-3">
          <p className="mb-2 text-[11.5px] leading-relaxed text-[#8d8c9c]">Give each bucket, table or server its own node: split <span className="font-mono text-[#c9c8d3]">{node.depType}</span> by a span attribute.</p>
          <LinkButton icon={<Split size={13} />} onClick={() => onSplit(node.depType!)}>Split into nodes…</LinkButton>
        </div>
      )}
      {svc && (
        <div className="flex flex-wrap gap-2 border-t border-white/[0.07] px-4 py-3">
          <LinkButton icon={<Waypoints size={13} />} onClick={() => navigate(pageHref(pid, 'traces', params, { service: svc }))}>Traces</LinkButton>
          <LinkButton icon={<ScrollText size={13} />} onClick={() => navigate(pageHref(pid, 'logs', params, { service: svc }))}>Logs</LinkButton>
        </div>
      )}
      {node.kind === 'web' && (
        <div className="flex flex-wrap gap-2 border-t border-white/[0.07] px-4 py-3">
          <LinkButton icon={<ListTree size={13} />} onClick={() => navigate(pageHref(pid, 'events', params))}>Events</LinkButton>
        </div>
      )}
      {onHide && node.kind !== 'visitors' && (
        <div className="border-t border-white/[0.07] px-4 py-3">
          <p className="mb-2 text-[11.5px] leading-relaxed text-[#8d8c9c]">Gone from your code? Hide it, and its lines, until it gets new traffic.</p>
          <LinkButton icon={<EyeOff size={13} />} onClick={() => { onHide(node.id); onSelect(null); }}>Hide until it’s discovered again</LinkButton>
        </div>
      )}
    </>
  );
}
