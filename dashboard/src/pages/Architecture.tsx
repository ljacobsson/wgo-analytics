import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Crosshair, EyeOff, Network, Settings2, Split, X } from 'lucide-react';
import type { TopologyEdge, TopologyHiddenNode, TopologyNode, TopologyResponse } from '../api/contract';
import { useHideTopologyNode, useTopology } from '../api/hooks';
import { GroupEditor } from '../architecture/GroupEditor';
import { Inspector } from '../architecture/Inspector';
import { ERROR_COLOR, layout as layoutGraph, ROLE_COLOR } from '../architecture/layout';
import { initialBucket, maxValue, triggerId, triggerVerb } from '../architecture/model';
import { Timeline } from '../architecture/Timeline';
import { KIND_ICON, TopologyMap } from '../architecture/TopologyMap';
import { fmtDateTime, fmtNum } from '../lib/format';
import { isKiosk } from '../lib/kiosk';
import { useProject } from '../lib/project';
import { navigate, pageHref, useRoute } from '../lib/router';
import { useTime } from '../lib/time';
import { FilterBar } from '../ui/FilterBar';
import { InfoTip } from '../ui/InfoTip';
import { Popover } from '../ui/Popover';
import { Button, EmptyState, ErrorState, Skeleton } from '../ui/kit';

/** Seconds a play-through of the whole range takes. */
const PLAY_SECONDS = 24;
const MIN_SCALE = 0.72;
const OTEL_DOCS = '#/docs/opentelemetry';

/** Stand-ins for the backend when it sends no traces: the map shows where it would be. */
function withGhosts(d: TopologyResponse): { nodes: TopologyNode[]; edges: TopologyEdge[]; ghosts: Set<string> } {
  if (d.backend) return { nodes: d.nodes, edges: d.edges, ghosts: new Set() };
  const z = () => new Array<number>(d.buckets).fill(0);
  const ghost = (id: string, kind: TopologyNode['kind'], label: string, sub: string): TopologyNode => ({ id, kind, label, sub, calls: 0, errors: 0, depType: null });
  const nodes = [...d.nodes, ghost('svc:~api', 'service', 'Your services', 'No traces yet'), ghost('db:~db', 'database', 'Your databases', 'Seen in traces')];
  const edge = (source: string, target: string): TopologyEdge => ({ id: `${source}>${target}`, source, target, count: 0, errors: 0, avgMs: null, series: z(), errorSeries: z(), triggers: [], otherTriggers: 0, operations: [] });
  const sites = d.nodes.filter((n) => n.kind === 'web');
  const edges = [...d.edges, ...sites.map((s) => edge(s.id, 'svc:~api')), edge('svc:~api', 'db:~db')];
  return { nodes, edges, ghosts: new Set(['svc:~api', 'db:~db', ...edges.filter((e) => e.target === 'svc:~api' || e.source === 'svc:~api').map((e) => e.id)]) };
}

export function ArchitecturePage() {
  const { project } = useProject();
  const { range } = useTime();
  const route = useRoute();
  const q = useTopology(project.id, range);
  const data = q.data;
  const hide = useHideTopologyNode(project.id);
  const onHide = isKiosk() ? undefined : (id: string) => hide.mutate({ id, hidden: true });

  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el); setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [!!data]); // eslint-disable-line react-hooks/exhaustive-deps

  const graph = useMemo(() => (data ? withGhosts(data) : null), [data]);
  // without a backend, the right side holds the callout on connecting one
  const lay = useMemo(() => (graph && width && data ? layoutGraph(graph.nodes, graph.edges, width, graph.ghosts, data.backend ? 0 : 420) : null), [graph, width, data]);
  // a map wider than the room shrinks to fit, down to MIN_SCALE; below that it scrolls
  const scale = lay && width ? Math.max(MIN_SCALE, Math.min(1, width / lay.width)) : 1;
  const vmax = useMemo(() => (data ? maxValue(data.edges) : 1), [data]);

  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [follow, setFollow] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  // the choice of how dependencies split into nodes: closed (false), or open, on one kind or none
  const [grouping, setGrouping] = useState<string | null | false>(false);
  const latest = data ? initialBucket(data) : 0;
  // a new range opens on its latest complete bucket
  useEffect(() => { if (data) { setT(initialBucket(data)); setPlaying(false); } }, [data?.from, data?.to, data?.buckets]); // eslint-disable-line react-hooks/exhaustive-deps
  // a selection or followed trigger the new data no longer has goes away
  useEffect(() => {
    if (!data) return;
    if (selected && !data.edges.some((e) => e.id === selected) && !data.nodes.some((n) => n.id === selected)) setSelected(null);
    if (follow && !data.edges.some((e) => e.triggers.some((tr) => triggerId(tr) === follow))) setFollow(null);
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  // playback: glide through the buckets, stopping at the end
  useEffect(() => {
    if (!playing || !data) return;
    let raf = 0, last = performance.now();
    const step = (now: number) => {
      const dt = (now - last) / 1000; last = now;
      let done = false;
      setT((cur) => {
        const next = cur + (dt * data.buckets) / PLAY_SECONDS;
        if (next >= data.buckets - 1) { done = true; return data.buckets - 1; }
        return next;
      });
      if (done) setPlaying(false); else raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, data]);
  const togglePlay = (b: boolean) => {
    if (b && data && t >= data.buckets - 1.01) setT(0); // from the start again
    setPlaying(b);
  };

  // keyboard: space plays, escape lets go of the followed trigger, then the selection
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('input,textarea,select,[contenteditable],button,[role=slider]')) return;
      if (e.key === ' ') { e.preventDefault(); togglePlay(!playing); }
      if (e.key === 'Escape') { if (follow) setFollow(null); else setSelected(null); }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  });

  // the timeline: requests entering the backend (or, without one, what visitors did), of the followed trigger when following
  const timeline = useMemo(() => {
    if (!data) return null;
    const entries = data.backend ? data.edges.filter((e) => e.source.startsWith('web:') || e.source === 'callers') : data.edges.filter((e) => e.source === 'visitors');
    const series = new Array<number>(data.buckets).fill(0), errors = new Array<number>(data.buckets).fill(0);
    for (const e of entries) {
      const tr = follow ? e.triggers.find((x) => triggerId(x) === follow) : null;
      if (follow && !tr) continue;
      const s = tr ? tr.series : e.series;
      s.forEach((v, i) => { series[i] += v; errors[i] += tr ? (tr.count ? (v * tr.errors) / tr.count : 0) : e.errorSeries[i]; });
    }
    return { series, errors: errors.map(Math.round), unit: data.backend ? 'Requests' : 'Pageviews and clicks' };
  }, [data, follow]);

  const followed = useMemo(() => {
    if (!follow || !data) return null;
    const hops = data.edges.filter((e) => e.triggers.some((tr) => triggerId(tr) === follow));
    const tr = hops[0]?.triggers.find((x) => triggerId(x) === follow);
    return tr ? { tr, hops: hops.length } : null;
  }, [follow, data]);

  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;

  const services = data?.nodes.filter((n) => n.kind === 'service').length ?? 0;
  const stores = data?.nodes.filter((n) => n.kind === 'database' || n.kind === 'queue' || n.kind === 'external').length ?? 0;
  const linkedShare = data && data.linked + data.unlinked ? data.linked / (data.linked + data.unlinked) : 0;
  const empty = data && !data.nodes.length && !data.backendEver;

  return (
    <div className="space-y-4">
      <FilterBar scope="events" />

      {empty ? (
        <div className="glass p-2"><EmptyState icon={<Network size={20} />} title="Nothing to map yet">
          The map draws itself from your site's pageviews and clicks and your backend's OpenTelemetry traces. Once the web script sends
          events, your site appears here; <a href={OTEL_DOCS} target="_blank" rel="noreferrer" className="text-accent hover:underline">send traces from your services</a> to see the rest of the system.
        </EmptyState></div>
      ) : (
        <section className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#08080d] shadow-[0_30px_80px_-30px_rgba(0,0,0,0.7)]" aria-label="Architecture">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-white/[0.07] px-4 py-3 text-[12px] text-[#8d8c9c]">
            <div className="min-w-0">
              <h2 className="text-[13.5px] font-semibold text-[#f0efec]">System architecture</h2>
              <p className="mt-0.5 tnum">
                {data ? (
                  data.backend
                    ? <>{services} {services === 1 ? 'service' : 'services'} · {stores} {stores === 1 ? 'data store or API' : 'data stores and APIs'} · {Math.round(linkedShare * 100)}% of backend requests started by a pageview or click</>
                    : <>Your sites, as visitors use them. Backend not connected.</>
                ) : <span className="skeleton inline-block h-3 w-72 align-middle" />}
              </p>
            </div>
            <div className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <Legend color={ROLE_COLOR.client} label="Visitors and sites" />
              <Legend color={ROLE_COLOR.service} label="Services" />
              <Legend color={ROLE_COLOR.data} label="Data stores and APIs" />
              <Legend color={ERROR_COLOR} label="Failed" />
              {!!data?.hidden?.length && <HiddenNodes nodes={data.hidden} onShow={(id) => hide.mutate({ id, hidden: false })} disabled={!onHide} />}
              {data?.backend && (
                <button type="button" onClick={() => setGrouping(null)} title="Give each bucket, table or server its own node"
                  className="flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1 text-[12px] text-[#d6d5de] transition hover:border-white/20 hover:bg-white/5 cursor-pointer">
                  <Split size={13} />Split dependencies
                </button>
              )}
              <InfoTip align="end" label="How is the map built?">
                Lines are calls seen in the range; their width is the traffic at the moment under the playhead. Spans join the
                pageview or click that started them: the web script begins each request's trace id with that event's id (a click in
                the 1.5 seconds before the request, otherwise the page's pageview), so every line, down to the database, knows which
                visitor actions caused its traffic. Requests to an API on another domain carry no trace id from the page (unless it's in
                traceOrigins): those join what the same signed-in visitor last did on your sites, by the user.id or enduser.id on the
                API's spans. Traces nothing on your sites started come from <b className="text-fg">Other callers</b>.
                Filters apply to the website traffic. To hide a node that's gone from your code until it's discovered again, click it and choose Hide (or right-click it).
              </InfoTip>
            </div>
          </div>

          <div ref={box} className="overflow-x-auto">
            {lay && data && timeline ? (
              <div className="relative" style={{ width: lay.width * scale, height: lay.height * scale, minWidth: '100%' }}>
                <div className="absolute left-0 top-0 origin-top-left" style={{ width: lay.width, transform: scale < 1 ? `scale(${scale})` : undefined }}>
                  <TopologyMap layout={lay} t={t} bucketMs={data.bucketMs} vmax={vmax} follow={follow} selected={selected} onSelect={setSelected} scale={scale} onHide={onHide} />
                </div>
                {/* overlays stay full size */}
                <div className="pointer-events-none absolute inset-y-0 left-0 [&>*]:pointer-events-auto" style={{ width: Math.min(lay.width * scale, width) }}>
                  {followed && (
                    <div className="anim-pop absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-[#9887ef]/40 bg-[#14121f]/90 py-1.5 pl-3 pr-1.5 text-[12px] text-[#e4e0ff] shadow-[0_0_40px_-8px_#9887ef] backdrop-blur">
                      <Crosshair size={13} className="text-[#c9c0ff]" />
                      <span>Following <b className="font-semibold">{triggerVerb(followed.tr.type)} {followed.tr.label}</b> through {followed.hops} {followed.hops === 1 ? 'connection' : 'connections'}</span>
                      <button type="button" onClick={() => setFollow(null)} aria-label="Stop following" className="rounded-md p-1 text-[#a49cd6] hover:bg-white/10 hover:text-white cursor-pointer"><X size={13} /></button>
                    </div>
                  )}
                  {!data.backend && <ConnectBackend ever={data.backendEver} pid={project.id} params={route.params} />}
                  {selected && <Inspector pid={project.id} params={route.params} layout={lay} id={selected} t={t} bucketMs={data.bucketMs} follow={follow} setFollow={setFollow} onSelect={setSelected} onSplit={(type) => setGrouping(type)} onHide={onHide}
                    atLabel={new Date(Date.parse(data.from) + Math.round(t) * data.bucketMs).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} />}
                </div>
              </div>
            ) : <div className="p-4"><Skeleton className="h-[520px] !bg-white/[0.04]" /></div>}
          </div>

          {data && timeline && (
            <Timeline series={timeline.series} errors={timeline.errors} unit={timeline.unit} t={t} setT={setT} from={Date.parse(data.from)} bucketMs={data.bucketMs}
              playing={playing} setPlaying={togglePlay} latest={latest} />
          )}
        </section>
      )}

      <GroupEditor pid={project.id} range={range} open={grouping !== false} onClose={() => setGrouping(false)} focus={grouping || null} />

      {data?.backend && data.linked === 0 && data.nodes.some((n) => n.kind === 'web') && (
        <p className="px-1 text-[12.5px] leading-relaxed text-muted">
          None of the backend's requests are linked to your pages yet. The web script adds trace context to requests to your site's own origin.
          If your API is on another origin, list it in <code className="font-mono text-[12px]">traceOrigins</code> and allow the <code className="font-mono text-[12px]">traceparent</code> header
          in its CORS settings. <a href={OTEL_DOCS} target="_blank" rel="noreferrer" className="text-accent hover:underline">OpenTelemetry guide</a>
        </p>
      )}
      {data && data.backend && data.unlinked > 0 && data.linked > 0 && (
        <p className="px-1 text-[12px] text-faint tnum">{fmtNum(data.linked)} traces started by a pageview or click, {fmtNum(data.unlinked)} by other callers.</p>
      )}
    </div>
  );
}

/** The nodes hidden from this range's map, each with a way to show it again. */
function HiddenNodes({ nodes, onShow, disabled }: { nodes: TopologyHiddenNode[]; onShow: (id: string) => void; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={anchor} type="button" onClick={() => setOpen(!open)} aria-expanded={open}
        className="flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1 text-[12px] text-[#d6d5de] transition hover:border-white/20 hover:bg-white/5 cursor-pointer">
        <EyeOff size={13} />{nodes.length} hidden
      </button>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} width={340}>
        <p className="text-[12.5px] font-medium">Hidden until they’re discovered again</p>
        <p className="mt-1 text-[12px] leading-relaxed text-muted">They had traffic in this range, but none since they were hidden. Each comes back on its own when it gets new traffic.</p>
        <ul className="mt-2.5 space-y-0.5">
          {nodes.map((n) => {
            const Icon = KIND_ICON[n.kind];
            return (
              <li key={n.id} className="flex items-center gap-2.5 rounded-lg px-1.5 py-1.5 hover:bg-[var(--hl)]">
                <Icon size={14} className="shrink-0 text-muted" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px]" title={n.label}>{n.label}{n.sub && <span className="text-muted"> · {n.sub}</span>}</span>
                  <span className="block truncate text-[11px] text-faint">Hidden by {n.hiddenBy}, {fmtDateTime(n.hiddenAt)}</span>
                </span>
                {!disabled && <Button size="sm" variant="ghost" onClick={() => { onShow(n.id); if (nodes.length === 1) setOpen(false); }}>Show</Button>}
              </li>
            );
          })}
        </ul>
      </Popover>
    </>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return <span className="flex items-center gap-1.5"><i className="inline-block h-[3px] w-3.5 rounded-full" style={{ background: color, boxShadow: `0 0 8px ${color}` }} />{label}</span>;
}

/** Shown where the backend would be, when it sends no traces (in the range, or at all). */
function ConnectBackend({ ever, pid, params }: { ever: boolean; pid: string; params: URLSearchParams }) {
  return (
    <div className="anim-pop absolute right-4 top-1/2 z-20 w-[min(380px,calc(100%-32px))] -translate-y-1/2 rounded-2xl border border-white/10 bg-[#101018]/90 p-4 text-[#f0efec] shadow-[0_20px_60px_-12px_rgba(0,0,0,0.85)] backdrop-blur-xl">
      <h3 className="text-[14px] font-semibold">{ever ? 'No backend traffic in this range' : 'Connect your backend'}</h3>
      <p className="mt-1.5 text-[12.5px] leading-relaxed text-[#a3a2b0]">
        {ever
          ? 'Your services sent traces before, but none in this time range. Pick a longer range, or check that their OpenTelemetry exporter is still running.'
          : 'Send OpenTelemetry traces from your services and the map fills in: every service, database, queue and external API, with the clicks and pageviews behind each call.'}
      </p>
      {!ever && (
        <ol className="mt-3 space-y-1.5 text-[12px] text-[#c9c8d3]">
          <li className="flex gap-2"><span className="w-4 shrink-0 text-right tnum text-[#6c6b7a]">1.</span>Add the OpenTelemetry SDK with auto-instrumentation to each service.</li>
          <li className="flex gap-2"><span className="w-4 shrink-0 text-right tnum text-[#6c6b7a]">2.</span>Point its OTLP exporter at this project with your write key.</li>
          <li className="flex gap-2"><span className="w-4 shrink-0 text-right tnum text-[#6c6b7a]">3.</span>Requests from your pages link up on their own: the web script sends trace context with them.</li>
        </ol>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <a href={OTEL_DOCS} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 rounded-lg bg-[#9887ef] px-3 py-1.5 text-[12.5px] font-medium text-[#0b0b12] shadow-[0_0_24px_-6px_#9887ef] transition hover:brightness-110">
          <BookOpen size={13} />OpenTelemetry setup guide
        </a>
        {!ever && (
          <button type="button" onClick={() => navigate(pageHref(pid, 'settings', params))} className="flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-1.5 text-[12.5px] text-[#d6d5de] transition hover:bg-white/5 cursor-pointer">
            <Settings2 size={13} />Endpoint and write key
          </button>
        )}
      </div>
    </div>
  );
}
