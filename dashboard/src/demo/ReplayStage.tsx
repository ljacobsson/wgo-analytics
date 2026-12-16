import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Monitor, Smartphone } from 'lucide-react';
import type { RecordingSummary } from '../api/contract';
import { recordingQuery, useGoals, useRecordings } from '../api/hooks';
import { DemoCtx, type ReplayClock } from '../lib/demo';
import { demoTrack } from '../lib/demoTrack';
import { cn } from '../lib/format';
import { useProject } from '../lib/project';
import { navigate } from '../lib/router';
import { TimeCtx } from '../lib/time';
import { ClicksPage } from '../pages/Clicks';
import { ErrorsPage } from '../pages/Errors';
import { EventsPage } from '../pages/Events';
import { FlowsPage } from '../pages/Flows';
import { GoalFunnelPage } from '../pages/GoalFunnel';
import { LivePage } from '../pages/LivePage';
import { NetworkPage } from '../pages/Network';
import { Overview } from '../pages/Overview';
import { usePlayback, Viewport } from '../replay/Player';
import { buildTimeline, frameAt, type Timeline } from '../replay/timeline';
import { DemoReportPage } from './DemoReport';
import { runRange } from './replay';
import { WgoFeatures } from './WgoFeatures';

/**
 * The landing page of a shared demo: a dashboard page, scaled down in the middle (tabs switch between them), filling
 * in as the run plays back, and six of the run's sessions on the sides, on laptops and phones, each at the moment the
 * replay is at, so what the visitors do is what the numbers count. A session that ended, or whose visitor switched
 * to another tab, hands its screen to one that's active at that moment; with none, it stays on its last frame.
 */
const TILES = 6;
/** the width pages are laid out at before they're scaled down, like a laptop screen */
const PAGE_WIDTH = 1280;
const PHONE_WIDTH = 640;
/** how long a screen may show nothing happening before another session takes it */
const IDLE_MS = 700;
/** a screen keeps a session at least this long, so they don't flicker between sessions */
const MIN_SHOWN_MS = 1500;
/** recordings loaded for the stage at most */
const MAX_RECORDINGS = 24;

type View = 'overview' | 'live' | 'events' | 'clicks' | 'flows' | 'funnel' | 'errors' | 'network' | 'report';
const VIEWS: Array<{ id: View; label: string }> = [
  { id: 'live', label: 'Live' }, { id: 'overview', label: 'Overview' }, { id: 'events', label: 'Events' }, { id: 'clicks', label: 'Clicks' },
  { id: 'flows', label: 'User flows' }, { id: 'funnel', label: 'Funnel' }, { id: 'errors', label: 'Errors' }, { id: 'network', label: 'Network' },
  { id: 'report', label: 'Report' },
];

/** Each screen's angle: the laptops face the middle, each a little differently. */
const TILTS = [{ y: 20, x: 7, z: -1.5 }, { y: 13, x: -3, z: 1 }, { y: 24, x: 4, z: -0.5 }];

/** Whether the visitor is on the page at `t`: within the session, and not on another tab. */
const visibleAt = (tl: Timeline | undefined, t: number) => !!tl && t >= tl.start && t <= tl.end && !frameAt(tl, t).hidden;

export function ReplayStage() {
  const demo = useContext(DemoCtx)!;
  const st = demo.state!;
  const clock = demo.replay!;
  const { project } = useProject();
  const qc = useQueryClient();
  const recs = useRecordings(project.id, useMemo(() => runRange(st), [st]));
  const all = useMemo(() => (recs.data?.pages.flatMap((p) => p.recordings) ?? [])
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)).slice(0, MAX_RECORDINGS), [recs.data]);
  const byId = useMemo(() => new Map(all.map((r) => [r.sessionId, r])), [all]);

  // every recording, so a screen can hand over to one that's active right then
  const loaded = useQueries({ queries: all.map((r) => recordingQuery(project.id, r.sessionId)) });
  const built = useRef(new Map<string, { data: unknown; tl: Timeline }>());
  const tls = new Map<string, Timeline>();
  loaded.forEach((q, i) => {
    const id = all[i].sessionId, hit = built.current.get(id);
    if (hit && hit.data === q.data) tls.set(id, hit.tl);
    else if (q.data?.chunks.length) { const tl = buildTimeline(q.data.chunks); built.current.set(id, { data: q.data, tl }); tls.set(id, tl); }
  });
  const tlsRef = useRef(tls);
  tlsRef.current = tls;

  // which session each screen shows; the first ones are the earliest, a phone among them
  const initial = useCallback(() => {
    const out = all.slice(0, TILES).map((r) => r.sessionId);
    const phone = all.find((r) => r.device === 'mobile');
    if (phone && !out.includes(phone.sessionId) && out.length) out[out.length - 1] = phone.sessionId;
    return out;
  }, [all]);
  const [slots, setSlots] = useState<string[]>([]);
  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const retired = useRef(new Set<string>());
  useEffect(() => { retired.current.clear(); setSlots(initial()); }, [initial, clock.round]);

  /** A screen's session went quiet: give the screen to one the visitor is on right now, if there is one. */
  const handOver = useCallback((sid: string): boolean => {
    const at = clock.at();
    const shown = new Set(slotsRef.current);
    let best: string | null = null, left = 0;
    for (const r of all) {
      const tl = tlsRef.current.get(r.sessionId);
      if (shown.has(r.sessionId) || retired.current.has(r.sessionId) || !visibleAt(tl, at)) continue;
      if (tl!.end - at > left) { best = r.sessionId; left = tl!.end - at; }
    }
    if (!best) return false;
    retired.current.add(sid);
    const next = best;
    setSlots((s) => s.map((x) => (x === sid ? next : x)));
    return true;
  }, [all, clock]);

  // the page in the middle
  const goals = useGoals(project.id);
  const goal = goals.data?.[0];
  const views = VIEWS.filter((v) => v.id !== 'funnel' || goal);
  const [view, setView] = useState<View>('live'); // the replay opens on the live feed: events as they happened
  const range = demo.range!;
  const time = useMemo(() => ({
    range, auto: false, setAuto: () => {},
    // the recordings and the replayed events don't change: reloading them would restart the players
    refresh: () => void qc.invalidateQueries({ predicate: (q) => !['recording', 'recordings', 'replay-events', 'demo-state'].includes(String(q.queryKey[0])) }),
  }), [range, qc]);
  const page = (() => {
    switch (view) {
      case 'live': return <LivePage />;
      case 'events': return <EventsPage />;
      case 'clicks': return <ClicksPage />;
      case 'flows': return <FlowsPage />;
      case 'funnel': return goal ? <GoalFunnelPage goalId={goal.id} /> : null;
      case 'errors': return <ErrorsPage />;
      case 'network': return <NetworkPage />;
      case 'report': return <DemoReportPage />;
      default: return <Overview />;
    }
  })();
  const open = () => {
    demoTrack('demo_replay_dashboard_opened', { view });
    navigate(`/p/${project.id}/${view === 'funnel' && goal ? `goals/${goal.id}` : view}`);
  };
  const pick = (v: View) => { setView(v); demoTrack('demo_replay_view', { view: v }); };

  const column = (side: 'left' | 'right') => (
    <div className="grid min-h-0 grid-rows-3 gap-3 max-lg:grid-cols-3 max-lg:grid-rows-none max-sm:grid-cols-2 lg:h-full">
      {[0, 1, 2].map((i) => {
        const n = side === 'left' ? i * 2 : i * 2 + 1;
        const rec = byId.get(slots[n] ?? '');
        const tilt = TILTS[i];
        return (
          <Screen key={n} side={side} index={i} tilt={side === 'left' ? tilt : { y: -tilt.y, x: tilt.x, z: -tilt.z }} pending={recs.isPending}>
            {rec && <Session key={rec.sessionId} rec={rec} tl={tls.get(rec.sessionId)} clock={clock} onIdle={handOver} />}
          </Screen>
        );
      })}
    </div>
  );

  // when the replay ends, the page goes on to everything WGO does (once per playthrough; "Watch again" comes back up)
  const scroller = useRef<HTMLDivElement>(null);
  const round = clock.round;
  const features = useRef<HTMLElement>(null);
  const clockRef = useRef(clock);
  clockRef.current = clock; // the clock object changes every tick; this runs once per playthrough
  useEffect(() => {
    if (round > 0) scroller.current?.scrollTo({ top: 0, behavior: 'smooth' });
    let shown = false, timer: ReturnType<typeof setTimeout> | undefined;
    const tick = setInterval(() => {
      const c = clockRef.current;
      if (shown || c.at() < c.t1) return;
      shown = true;
      timer = setTimeout(() => features.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 1500);
    }, 500);
    return () => { clearInterval(tick); clearTimeout(timer); };
  }, [round]);
  const again = () => { demoTrack('demo_replay_restarted', { from: 'features' }); clock.restart(); };

  return (
    <div ref={scroller} className="bg-atmos relative h-full overflow-y-auto overflow-x-hidden">
      <div className="mx-auto grid h-full max-w-[1920px] gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2.3fr)_minmax(0,1fr)] lg:gap-5 lg:p-6">
        <div className="max-lg:order-2">{column('left')}</div>
        <div className="relative flex min-h-[75vh] min-w-0 flex-col max-lg:order-1 lg:min-h-0">
          <div className="stage-glow pointer-events-none absolute -inset-10 rounded-[48px] bg-[radial-gradient(closest-side,color-mix(in_srgb,var(--accent)_22%,transparent),transparent)]" />
          <section className="stage-rise relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-[var(--line-strong)] bg-[var(--bg)] shadow-[0_40px_90px_-40px_rgba(0,0,0,.7)]">
            <header className="flex shrink-0 items-center gap-3 border-b border-line bg-[var(--hl)] px-3 py-2 sm:px-4">
              <span className="hidden shrink-0 gap-1.5 sm:flex"><i className="h-3 w-3 rounded-full bg-[#ff5f57]" /><i className="h-3 w-3 rounded-full bg-[#febc2e]" /><i className="h-3 w-3 rounded-full bg-[#28c840]" /></span>
              <Tabs views={views} value={view} onChange={pick} />
              <button onClick={open} title="Open this page in the dashboard" className="flex shrink-0 items-center gap-1.5 rounded-lg grad-bg px-3 py-1 text-[12.5px] font-medium text-white shadow-[0_6px_20px_-6px_rgba(124,108,240,.7)] transition hover:brightness-110 cursor-pointer">
                <span className="hidden xl:inline">Open the dashboard</span><span className="xl:hidden">Open</span><ArrowRight size={14} />
              </button>
            </header>
            <Scaled key={view}>
              <TimeCtx.Provider value={time}><div className="p-3 sm:p-6">{page}</div></TimeCtx.Provider>
            </Scaled>
          </section>
        </div>
        <div className="max-lg:order-3">{column('right')}</div>
      </div>
      <WgoFeatures ref={features} st={st} onAgain={again} />
    </div>
  );
}

/** The page tabs, with a highlight that slides to the chosen one. */
function Tabs({ views, value, onChange }: { views: Array<{ id: View; label: string }>; value: View; onChange: (v: View) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const el = box.current?.querySelector<HTMLElement>(`[data-view="${value}"]`);
      if (el) setPill({ left: el.offsetLeft, width: el.offsetWidth });
    };
    place();
    box.current?.querySelector<HTMLElement>(`[data-view="${value}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const ro = new ResizeObserver(place);
    ro.observe(box.current!);
    return () => ro.disconnect();
  }, [value, views.length]);
  return (
    <div ref={box} role="tablist" className="relative flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [mask-image:linear-gradient(to_right,#000_calc(100%-28px),transparent)] [scrollbar-width:none]">
      {pill && <i className="absolute top-0 h-full rounded-md bg-[var(--bg)] shadow-[0_0_0_1px_var(--line)] transition-[left,width] duration-300 ease-[cubic-bezier(.2,1,.3,1)]" style={pill} />}
      {views.map((v) => (
        <button key={v.id} data-view={v.id} role="tab" aria-selected={v.id === value} onClick={() => onChange(v.id)}
          className={cn('relative shrink-0 rounded-md px-2.5 py-1 text-[12.5px] transition-colors cursor-pointer', v.id === value ? 'font-medium text-fg' : 'text-muted hover:text-fg')}>
          {v.label}
        </button>
      ))}
    </div>
  );
}

/** A page at laptop width, scaled to the window (on a phone: its own phone layout). It scrolls; it can't be clicked. */
function Scaled({ children }: { children: ReactNode }) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(PAGE_WIDTH);
  const [s, setS] = useState(0.5);
  const [h, setH] = useState(0);
  useLayoutEffect(() => {
    const ro = new ResizeObserver(() => {
      if (outer.current) {
        // a laptop's layout would be too small to read on a phone
        const cw = outer.current.clientWidth, layout = cw < PHONE_WIDTH ? cw : PAGE_WIDTH;
        setW(layout); setS(cw / layout);
      }
      if (inner.current) setH(inner.current.offsetHeight);
    });
    ro.observe(outer.current!); ro.observe(inner.current!);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={outer} className="stage-view relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden [scrollbar-width:thin]">
      <div style={{ height: h * s }}>
        <div ref={inner} className="pointer-events-none origin-top-left select-none" style={{ width: w, transform: `scale(${s})` }} inert>
          {children}
        </div>
      </div>
    </div>
  );
}

/** One place on the side: it slides in, floats, and holds whichever session is on it. */
function Screen({ side, index, tilt, pending, children }: { side: 'left' | 'right'; index: number; tilt: { x: number; y: number; z: number }; pending: boolean; children: ReactNode }) {
  const style = {
    animationDelay: `${350 + index * 140 + (side === 'right' ? 70 : 0)}ms`,
    '--from': side === 'left' ? '-60px' : '60px',
    '--tilt': `rotateY(${tilt.y}deg) rotateX(${tilt.x}deg) rotateZ(${tilt.z}deg)`,
    '--float-delay': `${-index * 1.7 - (side === 'right' ? 0.9 : 0)}s`,
    '--float-dur': `${5.5 + index * 0.8}s`,
  } as CSSProperties;
  return (
    <div className="stage-side relative min-h-[190px]" style={style}>
      {children ?? <div className={cn('absolute inset-3 rounded-xl border border-dashed border-line', pending && 'skeleton')} />}
    </div>
  );
}

/**
 * One session on its device, without controls, at the moment the replay is at. Before the visitor arrived it shows
 * the first frame, dimmed; when the visitor left or switched tabs, the last frame they saw, and it asks the stage
 * for a session that's active instead (`onIdle`: true when another one takes the screen).
 */
function Session({ rec, tl, clock, onIdle }: { rec: RecordingSummary; tl: Timeline | undefined; clock: ReplayClock; onIdle: (sid: string) => boolean }) {
  const { project } = useProject();
  const { pb } = usePlayback(tl ?? null);
  const [phase, setPhase] = useState<'before' | 'live' | 'away' | 'ended'>('before');
  const onIdleRef = useRef(onIdle);
  onIdleRef.current = onIdle;

  useEffect(() => {
    if (!pb || !tl) return;
    const born = performance.now();
    let raf = 0, good = tl.start, shownAt = -1, checked = 0, hidden = true, idleSince = 0, handed = false, last = '';
    const set = (p: 'before' | 'live' | 'away' | 'ended') => { if (p !== last) { last = p; setPhase(p); } };
    const step = () => {
      const now = performance.now(), at = clock.at();
      // the tab's visibility needs a frame computed: often enough to notice, not on every animation frame. `good` is
      // the latest moment known to be visible, so a session that left stops on what the visitor saw, not on the
      // "switched to another tab" frame
      if (now - checked > 150 || at < good) {
        checked = now;
        hidden = !(at >= tl.start && at <= tl.end) || frameAt(tl, at).hidden;
        if (!hidden || at < good) good = Math.min(Math.max(at, tl.start), tl.end);
      }
      const visible = at >= tl.start && at <= tl.end && !hidden;
      // never past what the visitor saw: an ended session stays on its last frame instead of starting over
      const t = visible ? at : good;
      if (t !== shownAt) { pb.seek(t); shownAt = t; }
      set(at < tl.start ? 'before' : visible ? 'live' : at > tl.end ? 'ended' : 'away');
      if (visible) { idleSince = 0; handed = false; }
      else if (!handed) {
        idleSince ||= now;
        if (now - idleSince > IDLE_MS && now - born > MIN_SHOWN_MS) {
          handed = onIdleRef.current(rec.sessionId);
          if (!handed) idleSince = now + 1500; // nobody to hand over to: ask again in a moment
        }
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [pb, tl, clock, rec.sessionId]);

  const phone = rec.device === 'mobile';
  const Device = phone ? Smartphone : Monitor;
  const screen = tl && pb
    ? <Viewport bare tl={tl} pb={pb} className={cn('h-full bg-black transition-[filter,opacity] duration-700', phase === 'before' && 'opacity-50 grayscale', (phase === 'ended' || phase === 'away') && 'brightness-[.6]')} />
    : <div className="skeleton h-full" />;
  const href = `/p/${project.id}/recordings/${encodeURIComponent(rec.sessionId)}`;
  return (
    <a href={'#' + href} onClick={(e) => { e.preventDefault(); demoTrack('demo_recording_opened', { from: 'replay' }); navigate(href); }}
      className="stage-swap group absolute inset-0 flex flex-col items-center" title="Watch this session">
      <div className="relative min-h-0 w-full flex-1 [container-type:size]">
        <div className="stage-float absolute inset-0 grid place-items-center">
          <div className="stage-device">{phone ? <Phone>{screen}</Phone> : <Laptop>{screen}</Laptop>}</div>
        </div>
        <i className="stage-shadow pointer-events-none absolute inset-x-[18%] bottom-0 h-3 rounded-[50%] bg-black/50 blur-md" />
      </div>
      <div className="mt-1.5 flex max-w-full shrink-0 items-center gap-1.5 rounded-full border border-line bg-[var(--bg)]/80 px-2.5 py-0.5 text-[11px] text-muted backdrop-blur-sm">
        <Device size={11} className="shrink-0" />
        <span className="min-w-0 truncate font-mono">{rec.paths.length > 1 ? `${rec.paths[0]} → ${rec.paths.length - 1} more` : rec.entryPath ?? '/'}</span>
        <span className="flex shrink-0 items-center gap-1 text-fg">
          {phase === 'live' && <><i className="h-1.5 w-1.5 rounded-full bg-[#28c840] pulse-dot" />Live</>}
          {phase === 'before' && <span className="text-muted">Arriving</span>}
          {phase === 'away' && <span className="text-muted">Other tab</span>}
          {phase === 'ended' && <span className="text-muted">Left</span>}
        </span>
      </div>
    </a>
  );
}

/** A laptop: the screen in its bezel, and the edge of the keyboard below. Sized to fit its place. */
function Laptop({ children }: { children: ReactNode }) {
  return (
    <div style={{ width: 'min(86cqw, calc((100cqh - 16px) * 1.5))' }}>
      <div className="rounded-[10px] bg-[#0c0c11] px-[4%] pb-[3%] pt-[2%] shadow-[0_0_0_1px_rgba(255,255,255,.09),0_24px_40px_-22px_rgba(0,0,0,.8)]">
        <div className="mx-auto mb-[1.5%] h-[3px] w-[3px] rounded-full bg-white/15" />
        <div className="relative aspect-[16/10] overflow-hidden rounded-[3px] bg-black">{children}</div>
      </div>
      <div className="relative -mx-[7%] h-[9px] rounded-b-[12px] rounded-t-[2px] bg-gradient-to-b from-[#4a4a55] via-[#2a2a32] to-[#15151b] shadow-[0_10px_18px_-10px_rgba(0,0,0,.9)]">
        <i className="absolute left-1/2 top-0 h-[3px] w-[18%] -translate-x-1/2 rounded-b-md bg-black/45" />
      </div>
    </div>
  );
}

/** A phone: rounded body, a thin bezel and the camera island. */
function Phone({ children }: { children: ReactNode }) {
  return (
    <div className="relative rounded-[22px] bg-[#0c0c11] p-[5px] shadow-[0_0_0_1px_rgba(255,255,255,.12),0_24px_40px_-20px_rgba(0,0,0,.85)]"
      style={{ height: 'min(calc(100cqh - 8px), calc(100cqw * 1.9))', aspectRatio: '9 / 19' }}>
      <div className="relative h-full overflow-hidden rounded-[17px] bg-black">
        {children}
        <i className="absolute left-1/2 top-[6px] z-10 h-[7px] w-[30%] -translate-x-1/2 rounded-full bg-black" />
      </div>
      <i className="absolute -right-[2px] top-[22%] h-[12%] w-[2px] rounded-r bg-[#2a2a32]" />
    </div>
  );
}
