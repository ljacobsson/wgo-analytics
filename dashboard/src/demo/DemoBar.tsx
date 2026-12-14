import { useEffect, useState } from 'react';
import { Timer } from 'lucide-react';
import type { DemoState } from '../api/contract';
import { demoTrack } from '../lib/demoTrack';

/** "1:21": what's left of the run, ticking every second. */
function Countdown({ endsAt, startedAt }: { endsAt: string; startedAt: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const end = Date.parse(endsAt);
  const left = Math.max(0, end - now);
  const start = startedAt ? Date.parse(startedAt) : end - 90_000;
  const done = Math.min(1, Math.max(0, (now - start) / Math.max(1, end - start)));
  const s = Math.ceil(left / 1000);
  return (
    <span className="relative flex shrink-0 items-center gap-1.5 overflow-hidden rounded-md border border-line bg-[var(--bg)] px-2 py-0.5 tnum text-[12.5px] font-medium text-fg" role="timer" aria-live="off">
      <Timer size={13} className="text-accent" />
      {left > 0 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} left` : 'Finishing…'}
      <i className="absolute bottom-0 left-0 h-[2px] grad-bg transition-[width] duration-1000 ease-linear" style={{ width: `${done * 100}%` }} />
    </span>
  );
}

/** "3 h", "40 min": how long the demo's data stays available. */
function expiresIn(iso: string): string {
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return 'soon';
  const min = Math.ceil(ms / 60_000);
  return min < 60 ? `${min} min` : `${Math.round(min / 60)} h`;
}

/** The slim bar above the demo: what it is, how long it lasts, and the way to the real product. */
export function DemoBar({ st }: { st: DemoState }) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-[var(--hl)] px-3 py-1.5 text-[12.5px] text-muted md:px-6 sm:justify-between">
      <span className="flex min-w-0 items-center gap-3">
        {st.status === 'running' && st.endsAt && <Countdown endsAt={st.endsAt} startedAt={st.startedAt} />}
        {st.status === 'queued' && <span className="shrink-0 text-fg">Starting…</span>}
        <span className="hidden min-w-0 truncate sm:block">
          Simulated visitors on <span className="text-fg">{st.host}</span> · Synthetic data · Expires in {expiresIn(st.expiresAt)}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-3">
        <a href={st.links.selfHost} target="_blank" rel="noopener noreferrer" onClick={() => demoTrack('demo_cta_clicked', { target: 'selfhost' })}
          className="hidden hover:text-fg sm:inline">Self-host</a>
        <a href={st.links.realTracking} target="_blank" rel="noopener noreferrer" onClick={() => demoTrack('demo_cta_clicked', { target: 'real' })}
          className="rounded-lg grad-bg px-2.5 py-1 text-[12px] font-medium text-white shadow-[0_6px_20px_-6px_rgba(124,108,240,.7)] hover:brightness-110">
          Start tracking real visitors
        </a>
      </span>
    </div>
  );
}
