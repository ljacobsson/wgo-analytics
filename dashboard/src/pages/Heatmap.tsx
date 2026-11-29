import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDownToLine, MousePointerClick } from 'lucide-react';
import { useHeatmap, usePages, useRecording, useScrollmap } from '../api/hooks';
import type { HeatmapPoint, ScrollmapResponse } from '../api/contract';
import { fmtNum } from '../lib/format';
import { useProject } from '../lib/project';
import { pageHref, useRoute, useSetParams } from '../lib/router';
import { useTime } from '../lib/time';
import { buildTimeline, snapshotHtml, type Snap, type Timeline } from '../replay/timeline';
import { Card, EmptyState, ErrorState, Segmented, Skeleton } from '../ui/kit';

const MAX_H = 20_000;
const FALLBACK_H = 1600;

/** colour ramp for density 0..1: blue, cyan, yellow, red */
const STOPS: Array<[number, [number, number, number]]> = [[0, [59, 130, 246]], [0.35, [34, 211, 238]], [0.65, [250, 204, 21]], [1, [239, 68, 68]]];
function ramp(t: number): [number, number, number] {
  for (let i = 1; i < STOPS.length; i++) {
    if (t <= STOPS[i][0]) {
      const [t0, c0] = STOPS[i - 1], [t1, c1] = STOPS[i];
      const f = (t - t0) / (t1 - t0);
      return [c0[0] + (c1[0] - c0[0]) * f, c0[1] + (c1[1] - c0[1]) * f, c0[2] + (c1[2] - c0[2]) * f];
    }
  }
  return STOPS[STOPS.length - 1][1];
}
const LUT = Array.from({ length: 256 }, (_, i) => ramp(i / 255));

/** Density map: radial blobs accumulate in the alpha channel, which is then coloured by the ramp. */
function paintHeat(canvas: HTMLCanvasElement, points: HeatmapPoint[], sx: number, sy: number, radius: number) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const max = Math.max(1, ...points.map((p) => p.n));
  for (const p of points) {
    const x = (p.x + 4) * sx, y = (p.y + 4) * sy;
    const a = Math.min(1, 0.12 + 0.55 * Math.sqrt(p.n / max));
    const g = ctx.createRadialGradient(x, y, 0, x, y, radius);
    g.addColorStop(0, `rgba(0,0,0,${a})`);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    if (!a) continue;
    const c = LUT[a];
    d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2];
    d[i + 3] = Math.min(235, a * 1.5);
  }
  ctx.putImageData(img, 0, 0);
}

const pathOf = (u: string | undefined) => { try { return u ? new URL(u).pathname : ''; } catch { return ''; } };

/** The snapshot of `path` closest to `at`. */
function pickSnap(tl: Timeline, path: string, at: number): Snap | null {
  let best: Snap | null = null;
  for (const s of tl.snaps) {
    if (pathOf(s.meta.u) !== path || s.meta.big) continue;
    if (!best || Math.abs(s.at - at) < Math.abs(best.at - at)) best = s;
  }
  return best;
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    setW(el.clientWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** Page box size (px) and its on-screen scale. */
type Geo = { W: number; H: number; s: number };

/** Canvas pixels per CSS pixel: the screen's, unless the page is so tall the canvas would get too large. */
const dprFor = ({ H, s }: Geo) => Math.min(2, window.devicePixelRatio || 1, 16_000 / Math.max(1, H * s));

/**
 * The page the layers are drawn on, scaled to fit: the recorded snapshot, or a blank page `vw` wide. It is at least
 * `contentH` tall so all the data fits.
 */
function PageSurface({ vw, html, snapW, snapH, contentH, children }: { vw: number; html: string | null; snapW: number; snapH: number; contentH: number; children: (g: Geo) => ReactNode }) {
  const [box, boxW] = useWidth();
  const frame = useRef<HTMLIFrameElement>(null);
  const [docH, setDocH] = useState(0);
  const W = html ? snapW : Math.max(vw, 320);
  const H = Math.min(MAX_H, Math.max(html ? docH || Math.max(snapH, FALLBACK_H) : 0, contentH, html ? 0 : 600));
  const s = boxW ? Math.min(1, boxW / W) : 1;

  useEffect(() => { setDocH(0); }, [html]);

  return (
    <div ref={box} className="w-full overflow-x-hidden">
      <div className="relative mx-auto overflow-hidden rounded-md border border-line" style={{ width: W * s, height: H * s, background: html ? '#fff' : 'var(--bg)' }}>
        {html ? (
          <iframe ref={frame} title="Page behind the heatmap" sandbox="allow-same-origin" tabIndex={-1} srcDoc={html}
            className="pointer-events-none absolute left-0 top-0 origin-top-left border-0 bg-white" style={{ width: W, height: H, transform: `scale(${s})` }}
            onLoad={() => { const h = frame.current?.contentDocument?.documentElement?.scrollHeight; if (h) setDocH(Math.min(MAX_H, h)); }} />
        ) : (
          <div className="absolute inset-0 opacity-60" style={{ backgroundImage: 'linear-gradient(var(--line) 1px, transparent 1px)', backgroundSize: `100% ${200 * s}px` }} />
        )}
        {boxW > 0 && children({ W, H, s })}
      </div>
    </div>
  );
}

function ClickLayer({ points, xScale, g }: { points: HeatmapPoint[]; xScale: number; g: Geo }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { W, H, s } = g;
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = dprFor({ W, H, s });
    c.width = Math.max(1, Math.round(W * s * dpr));
    c.height = Math.max(1, Math.round(H * s * dpr));
    paintHeat(c, points, s * dpr * xScale, s * dpr, 26 * Math.max(s, 0.6) * dpr);
  }, [points, W, H, s, xScale]);
  return <canvas ref={canvas} className="pointer-events-none absolute left-0 top-0" style={{ width: W * s, height: H * s }} />;
}

/**
 * Scroll depth as a vertical colour ramp: red where (nearly) every page view got to, through yellow and cyan to blue
 * where few did; below the deepest point nobody saw the page, so it is dimmed. `k`: canvas px per page px.
 */
function paintScroll(canvas: HTMLCanvasElement, { reach, views, step }: ScrollmapResponse, k: number) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const end = Math.min(canvas.height, reach.length * step * k);
  if (end > 0 && views > 0) {
    const g = ctx.createLinearGradient(0, 0, 0, end);
    reach.forEach((n, i) => {
      const [r, gr, b] = ramp(n / views);
      g.addColorStop(Math.min(1, ((i + 0.5) * step * k) / end), `rgba(${Math.round(r)},${Math.round(gr)},${Math.round(b)},0.42)`);
    });
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, canvas.width, end);
  }
  if (end < canvas.height) {
    ctx.fillStyle = 'rgba(15,23,42,0.55)';
    ctx.fillRect(0, end, canvas.width, canvas.height - end);
  }
}

const pct = (f: number) => `${Math.round(f * 100)}%`;

const LABEL_H = 22; // px a marker label needs above (or below) its line

/**
 * A line across the page at `top` (screen px), labelled above it (below when `below`, or when there's no room above):
 * at the left edge, the right edge (`right`), or `x` px from the left.
 */
function Marker({ top, label, hover, below, right, x }: { top: number; label: string; hover?: boolean; below?: boolean; right?: boolean; x?: number }) {
  const at = right ? { right: 8 } : { left: x ?? 8 };
  return (
    <div className={hover ? 'pointer-events-none absolute inset-x-0 border-t border-black/80' : 'pointer-events-none absolute inset-x-0 border-t border-dashed border-black/50'}
      style={{ top, boxShadow: '0 1px 0 rgba(255,255,255,0.6)' }}>
      <span className={`absolute ${below || top < LABEL_H ? 'top-0.5' : 'bottom-0.5'} whitespace-nowrap rounded-sm bg-black/75 px-1.5 py-0.5 text-[11px] font-medium text-white tnum`} style={at}>{label}</span>
    </div>
  );
}

function ScrollLayer({ data, g }: { data: ScrollmapResponse; g: Geo }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null); // pointer: screen px across, page px down
  const { W, H, s } = g;
  const { reach, views, step, fold } = data;
  const share = (y: number) => {
    const i = Math.floor(y / step);
    return views && i < reach.length ? reach[i] / views : 0;
  };
  // where the share of page views that got this far first drops below 75, 50 and 25%
  const marks = useMemo(() => [0.75, 0.5, 0.25].flatMap((p) => {
    const i = reach.findIndex((n) => n < p * views);
    return i > 0 ? [{ p, y: i * step }] : [];
  }), [reach, views, step]);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = dprFor({ W, H, s });
    c.width = Math.max(1, Math.round(W * s * dpr));
    c.height = Math.max(1, Math.round(H * s * dpr));
    paintScroll(c, data, s * dpr);
  }, [data, W, H, s]);

  return (
    <div className="absolute inset-0 cursor-crosshair"
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        setHover({ x: Math.min(e.clientX - r.left + 14, r.width - 300), y: Math.max(0, (e.clientY - r.top) / s) });
      }}
      onMouseLeave={() => setHover(null)}>
      <canvas ref={canvas} className="pointer-events-none absolute left-0 top-0" style={{ width: W * s, height: H * s }} />
      {fold > 0 && fold < H && <Marker right top={fold * s} label="Fold (median window height)" />}
      {/* a label too close to the one before it goes below its line */}
      {marks.map((m, i) => <Marker key={m.p} top={m.y * s} below={i > 0 && (m.y - marks[i - 1].y) * s < LABEL_H} label={`${pct(m.p)} of page views got this far`} />)}
      {hover && <Marker hover x={Math.max(8, hover.x)} top={hover.y * s} label={`${pct(share(hover.y))} of page views got this far · ${fmtNum(Math.round(hover.y))} px`} />}
    </div>
  );
}

export function HeatmapTab() {
  const { project } = useProject(); const { range } = useTime(); const route = useRoute(); const set = useSetParams();
  const pages = usePages(project.id, range, 50);
  const device = route.params.get('device') === 'mobile' ? 'mobile' : 'desktop';
  const path = route.params.get('hp') ?? pages.data?.[0]?.path ?? '';
  const mode = route.params.get('hm') === 'scroll' ? 'scroll' : 'clicks';
  const hm = useHeatmap(project.id, range, path, device, mode === 'clicks');
  const sm = useScrollmap(project.id, range, path, device, mode === 'scroll');
  const cur = mode === 'scroll' ? sm : hm;
  const snapshot = cur.data?.snapshot ?? null;
  const rec = useRecording(project.id, snapshot?.sessionId ?? '', !!snapshot);
  const tl = useMemo(() => (rec.data ? buildTimeline(rec.data.chunks) : null), [rec.data]);
  const snap = useMemo(() => (tl && snapshot ? pickSnap(tl, path, snapshot.at) : null), [tl, snapshot, path]);
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setHtml(null);
    if (tl && snap) void snapshotHtml(tl, snap).then((h) => { if (live) setHtml(h); });
    return () => { live = false; };
  }, [tl, snap]);

  if (pages.isError) return <ErrorState error={pages.error} retry={() => pages.refetch()} />;
  if (cur.isError) return <ErrorState error={cur.error} retry={() => cur.refetch()} />;
  const clicks = mode === 'clicks' ? hm.data : undefined;
  const depth = mode === 'scroll' ? sm.data : undefined;
  const data = clicks ?? depth;
  const loadingPage = !!snapshot && (rec.isPending || (!!snap && !html));
  const noSnapshot = !!data && !loadingPage && !html;
  const what = mode === 'scroll' ? 'scroll depth is' : 'clicks are';
  const count = clicks ? `${fmtNum(clicks.total)} clicks` : depth ? `${fmtNum(depth.views)} page views` : '';
  const surface = (contentH: number, layer: (g: Geo) => ReactNode) => data && (
    <PageSurface vw={data.vw} html={html} snapW={snap?.meta.w ?? data.vw} snapH={snap?.meta.h ?? 0} contentH={contentH}>{layer}</PageSurface>
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented value={mode} onChange={(v) => set({ hm: v === 'clicks' ? null : v })} options={[{ value: 'clicks', label: 'Clicks' }, { value: 'scroll', label: 'Scroll depth' }]} />
        <select className="field !w-auto min-w-[220px] max-w-full" aria-label="Page" value={path} onChange={(e) => set({ hp: e.target.value })}>
          {(pages.data ?? []).map((p) => <option key={p.path} value={p.path}>{p.path}</option>)}
          {path && !(pages.data ?? []).some((p) => p.path === path) && <option value={path}>{path}</option>}
        </select>
        <Segmented value={device} onChange={(v) => set({ device: v === 'desktop' ? null : v })} options={[{ value: 'desktop', label: 'Desktop' }, { value: 'mobile', label: 'Mobile' }]} />
        <span className="ml-auto whitespace-nowrap text-[12.5px] text-muted tnum">{data ? `${count}${data.vw ? ` at about ${data.vw}px wide` : ''}` : ''}</span>
      </div>
      {noSnapshot && (
        <p className="text-[12.5px] text-muted">
          {snapshot ? `The recording of this page could not be shown, so the ${what} drawn on a blank page.` : `There is no recording of this page in this range, so the ${what} drawn on a blank page.`}{' '}
          Turn on <a className="text-accent hover:underline" href={'#' + pageHref(project.id, 'recordings', route.params)}>session recording</a> to see the page behind the heatmap.
        </p>
      )}
      <Card className="p-3">
        {!path || cur.isPending || loadingPage ? <Skeleton className="h-[420px]" />
          : clicks ? (clicks.points.length === 0
            ? <EmptyState icon={<MousePointerClick size={22} />} title="No clicks on this page">No clicks with a position were recorded for this page and device in this range.</EmptyState>
            : surface(clicks.points.reduce((m, p) => Math.max(m, p.y), 0) + 160, (g) => <ClickLayer points={clicks.points} xScale={html && clicks.vw ? (snap?.meta.w ?? clicks.vw) / clicks.vw : 1} g={g} />))
          : depth && (depth.views === 0
            ? <EmptyState icon={<ArrowDownToLine size={22} />} title="No scroll depth for this page">No page views of this page and device sent how far down they scrolled in this range. The SDK sends it when a visitor leaves or hides a page.</EmptyState>
            : surface(depth.reach.length * depth.step + 160, (g) => <ScrollLayer data={depth} g={g} />))}
      </Card>
    </div>
  );
}
