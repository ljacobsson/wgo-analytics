import { useId, useRef, useState } from 'react';
import { Pause, Play, SkipForward } from 'lucide-react';
import { fmtNum } from '../lib/format';
import { ERROR_COLOR } from './layout';

const H = 56;
const fmtAt = (ms: number, bucketMs: number) =>
  new Date(ms).toLocaleString(undefined, bucketMs >= 86_400_000 ? { month: 'short', day: 'numeric' } : { weekday: 'short', hour: '2-digit', minute: '2-digit', ...(bucketMs < 60_000 ? { second: '2-digit' } : {}) });

/**
 * The range as an area of calls per bucket (failed ones in red, on the same scale), with a playhead to drag, click
 * or play through. The map shows the moment under the playhead.
 */
export function Timeline({ series, errors, unit, t, setT, from, bucketMs, playing, setPlaying, latest }: {
  series: number[]; errors: number[]; unit: string; t: number; setT: (t: number) => void; from: number; bucketMs: number;
  playing: boolean; setPlaying: (b: boolean) => void; latest: number;
}) {
  const id = useId();
  const box = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState(false);
  const n = series.length;
  const max = Math.max(1, ...series);
  const W = 1000;
  const x = (i: number) => (n <= 1 ? W / 2 : (i / (n - 1)) * W);
  const y = (v: number) => H - 3 - (v / max) * (H - 8);
  const area = (s: number[]) => `M0,${H} ${s.map((v, i) => `L${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')} L${W},${H} Z`;
  const line = series.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const at = (clientX: number) => {
    const r = box.current!.getBoundingClientRect();
    return Math.max(0, Math.min(n - 1, ((clientX - r.left) / r.width) * (n - 1)));
  };
  const hi = hover != null ? Math.round(hover) : null;
  const pos = (v: number) => `${(n <= 1 ? 0.5 : v / (n - 1)) * 100}%`;

  return (
    <div className="flex items-center gap-3 border-t border-white/[0.07] bg-[#0b0b12] px-3 py-2.5 sm:px-4">
      <button type="button" onClick={() => setPlaying(!playing)} aria-label={playing ? 'Pause' : 'Play through the range'} title={playing ? 'Pause (space)' : 'Play through the range (space)'}
        className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#9887ef] text-[#0b0b12] shadow-[0_0_24px_-4px_#9887ef] transition hover:brightness-110 cursor-pointer">
        {playing ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" className="translate-x-[1px]" />}
      </button>
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-center justify-between gap-3 text-[11px] text-[#8d8c9c]">
          <span className="flex items-center gap-3">
            <span className="flex items-center gap-1.5"><i className="inline-block h-2 w-2 rounded-[3px] bg-[#9887ef]" />{unit}</span>
            <span className="flex items-center gap-1.5"><i className="inline-block h-2 w-2 rounded-[3px]" style={{ background: ERROR_COLOR }} />Failed</span>
          </span>
          <span className="tnum text-[#f0efec]">{fmtAt(from + Math.round(t) * bucketMs, bucketMs)}</span>
        </div>
        <div className="relative">
          <svg ref={box} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" width="100%" height={H} className="block cursor-ew-resize touch-none select-none"
            onPointerDown={(e) => { (e.target as Element).setPointerCapture?.(e.pointerId); setDrag(true); setPlaying(false); setT(at(e.clientX)); }}
            onPointerMove={(e) => { setHover(at(e.clientX)); if (drag) setT(at(e.clientX)); }}
            onPointerUp={() => { setDrag(false); setT(Math.round(t)); }}
            onPointerLeave={() => setHover(null)}
            role="slider" aria-label="Time" aria-valuemin={0} aria-valuemax={n - 1} aria-valuenow={Math.round(t)} tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') { e.preventDefault(); setPlaying(false); setT(Math.max(0, Math.round(t) - 1)); }
              if (e.key === 'ArrowRight') { e.preventDefault(); setPlaying(false); setT(Math.min(n - 1, Math.round(t) + 1)); }
            }}>
            <defs>
              <linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#9887ef" stopOpacity=".45" /><stop offset="1" stopColor="#9887ef" stopOpacity="0" /></linearGradient>
            </defs>
            <path d={area(series)} fill={`url(#${id})`} />
            <path d={line} fill="none" stroke="#9887ef" strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
            {errors.some((v) => v > 0) && <path d={area(errors)} fill={ERROR_COLOR} fillOpacity={0.55} />}
            {/* the part not yet reached is quieter */}
            <rect x={x(t)} y={0} width={Math.max(0, W - x(t))} height={H} fill="#0b0b12" fillOpacity={0.45} />
          </svg>
          {hi != null && !drag && (
            <>
              <div className="pointer-events-none absolute top-0 h-full w-px bg-white/25" style={{ left: pos(hi) }} />
              <div className="pointer-events-none absolute -top-9 z-10 -translate-x-1/2 whitespace-nowrap rounded-lg border border-white/10 bg-[#12121a] px-2 py-1 text-[11px] text-[#f0efec] shadow-xl tnum" style={{ left: pos(hi) }}>
                {fmtAt(from + hi * bucketMs, bucketMs)} · {fmtNum(series[hi])} {unit.toLowerCase()}{errors[hi] > 0 && <span style={{ color: ERROR_COLOR }}> · {fmtNum(errors[hi])} failed</span>}
              </div>
            </>
          )}
          <div className="pointer-events-none absolute top-[-4px] h-[calc(100%+8px)] w-[2px] -translate-x-1/2 rounded-full bg-white shadow-[0_0_12px_2px_rgba(152,135,239,0.9)]" style={{ left: pos(t) }}>
            <span className="absolute -top-1 left-1/2 h-2.5 w-2.5 -translate-x-1/2 rounded-full bg-white" />
          </div>
        </div>
      </div>
      <button type="button" onClick={() => { setPlaying(false); setT(latest); }} title="Jump to the latest" aria-label="Jump to the latest"
        className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[#8d8c9c] transition hover:bg-white/5 hover:text-[#f0efec] cursor-pointer">
        <SkipForward size={15} />
      </button>
    </div>
  );
}
