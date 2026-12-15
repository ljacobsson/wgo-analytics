import { useEffect, useState } from 'react';
import { Link2, Loader, Play, RotateCcw, Share2, Timer } from 'lucide-react';
import type { DemoShared, DemoState } from '../api/contract';
import { useShareDemo } from '../api/hooks';
import type { ReplayClock } from '../lib/demo';
import { demoTrack } from '../lib/demoTrack';
import { Button, CopyButton, Dialog, ErrorState } from '../ui/kit';

const clock = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/** "1:21": what's left of the run, ticking every second. */
function Countdown({ endsAt, startedAt }: { endsAt: string; startedAt: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const end = Date.parse(endsAt);
  const left = Math.max(0, end - now);
  const start = startedAt ? Date.parse(startedAt) : end - 90_000;
  const done = Math.min(1, Math.max(0, (now - start) / Math.max(1, end - start)));
  return (
    <span className="relative flex shrink-0 items-center gap-1.5 overflow-hidden rounded-md border border-line bg-[var(--bg)] px-2 py-0.5 tnum text-[12.5px] font-medium text-fg" role="timer" aria-live="off">
      <Timer size={13} className="text-accent" />
      {left > 0 ? `${clock(Math.ceil(left / 1000) * 1000)} left` : 'Finishing…'}
      <i className="absolute bottom-0 left-0 h-[2px] grad-bg transition-[width] duration-1000 ease-linear" style={{ width: `${done * 100}%` }} />
    </span>
  );
}

/** "0:42 / 1:20" while a shared demo plays back, "Watch again" once it's over. */
function ReplayTimer({ replay, now, onAgain }: { replay: ReplayClock; now: number; onAgain: () => void }) {
  const len = replay.t1 - replay.t0, pos = now - replay.t0;
  if (pos >= len) {
    return (
      <button onClick={onAgain} className="flex shrink-0 items-center gap-1.5 rounded-md border border-line bg-[var(--bg)] px-2 py-0.5 text-[12.5px] font-medium text-fg hover:border-[var(--line-strong)] cursor-pointer">
        <RotateCcw size={13} className="text-accent" />Watch again
      </button>
    );
  }
  return (
    <span className="relative flex shrink-0 items-center gap-1.5 overflow-hidden rounded-md border border-line bg-[var(--bg)] px-2 py-0.5 tnum text-[12.5px] font-medium text-fg" role="timer" aria-live="off">
      <Play size={12} className="fill-current text-accent" />{clock(pos)} / {clock(len)}
      <i className="absolute bottom-0 left-0 h-[2px] grad-bg transition-[width] duration-500 ease-linear" style={{ width: `${(pos / len) * 100}%` }} />
    </span>
  );
}

/** "3 h", "40 min", "29 days": how long the demo's data stays available. */
function expiresIn(iso: string): string {
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return 'soon';
  const min = Math.ceil(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString([], { month: 'long', day: 'numeric' });
/** the API's link is relative where it has no public address configured (development) */
const absolute = (url: string) => (url.startsWith('/') ? window.location.origin + url : url);

/** Sharing the demo as a replay: what the link shows, for how long, and the way to stop it. */
function ShareDialog({ open, onClose, st }: { open: boolean; onClose: () => void; st: DemoState }) {
  const share = useShareDemo();
  const s: DemoShared | null = st.shared;
  const days30 = new Date(Date.parse(st.createdAt) + 30 * 86_400_000).toISOString();
  return (
    <Dialog open={open} onClose={onClose} title={s ? 'Replay link' : 'Share a replay'} width={520}
      footer={s ? <>
        <Button variant="ghost" disabled={share.isPending} onClick={() => share.mutate(false, { onSuccess: () => { demoTrack('demo_replay_unshared'); onClose(); } })}>Stop sharing</Button>
        <Button variant="primary" onClick={onClose}>Done</Button>
      </> : <>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={share.isPending} onClick={() => share.mutate(true, { onSuccess: () => demoTrack('demo_replay_shared') })}>
          {share.isPending ? <><Loader size={14} className="animate-spin" />Creating…</> : 'Create link'}
        </Button>
      </>}>
      <div className="space-y-3 text-[13px]">
        {s ? <>
          <img src={absolute(s.imageUrl)} alt={`Link preview for the replay of ${st.host}`} width={1200} height={630} className="h-auto w-full rounded-lg border border-line bg-[var(--hl)]" />
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate rounded-md border border-line bg-[var(--hl)] px-2.5 py-1.5 font-mono text-[12px]">{absolute(s.url)}</span>
            <span onClick={() => demoTrack('demo_replay_link_copied')}><CopyButton text={absolute(s.url)} /></span>
          </div>
          <p className="text-muted">Anyone with the link can watch until {fmtDate(s.expiresAt)}.</p>
          <p className="text-muted">Stopping ends the link. The demo then expires a day after it ran.</p>
        </> : <>
          <p className="text-muted">The link plays this demo back: the dashboard, the live feed, the recordings and the report, as the visitors browsed.</p>
          <p className="text-muted">Anyone with the link can watch. Sharing keeps the demo until {fmtDate(days30)}.</p>
        </>}
        {share.isError && <ErrorState error={share.error} />}
      </div>
    </Dialog>
  );
}

/** The slim bar above the demo: what it is, how long it lasts, and the way to the real product. */
export function DemoBar({ st, replay, now, onAgain }: { st: DemoState; replay?: ReplayClock; now?: number; onAgain?: () => void }) {
  const [sharing, setSharing] = useState(false);
  const canShare = !st.replay && (st.status === 'done' || st.status === 'failed') && !!st.firstDataAt;
  const cta = (
    <a href={st.replay ? st.links.getStarted : st.links.realTracking} target="_blank" rel="noopener noreferrer" onClick={() => demoTrack('demo_cta_clicked', { target: st.replay ? 'get-started' : 'real', replay: st.replay })}
      className="shrink-0 rounded-lg grad-bg px-2.5 py-1 text-[12px] font-medium text-white shadow-[0_6px_20px_-6px_rgba(124,108,240,.7)] hover:brightness-110">
      {st.replay
        ? <><span className="lg:hidden">Get started</span><span className="hidden lg:inline">Get started to see your real visitors’ behaviour and your site’s performance</span></>
        : 'Start tracking real visitors'}
    </a>
  );

  if (st.replay && replay) {
    return (
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-[var(--hl)] px-3 py-1.5 text-[12.5px] text-muted md:px-6">
        <span className="flex min-w-0 items-center gap-3">
          <ReplayTimer replay={replay} now={now ?? replay.at()} onAgain={() => onAgain?.()} />
          <span className="min-w-0 truncate">Demo recording of live events on <span className="text-fg">{st.host}</span></span>
        </span>
        {cta}
      </div>
    );
  }

  return (
    <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-[var(--hl)] px-3 py-1.5 text-[12.5px] text-muted md:px-6">
      <span className="flex min-w-0 items-center gap-3">
        {st.status === 'running' && st.endsAt && <Countdown endsAt={st.endsAt} startedAt={st.startedAt} />}
        {st.status === 'queued' && <span className="shrink-0 text-fg">Starting…</span>}
        <span className="hidden min-w-0 truncate sm:block">
          Simulated visitors on <span className="text-fg">{st.host}</span> · Synthetic data · Expires in {expiresIn(st.expiresAt)}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-3">
        {canShare && (
          <button onClick={() => { setSharing(true); demoTrack('demo_replay_dialog_opened'); }} className="flex items-center gap-1.5 hover:text-fg cursor-pointer">
            {st.shared ? <><Link2 size={13} className="text-good" />Replay link</> : <><Share2 size={13} />Share replay</>}
          </button>
        )}
        <a href={st.links.selfHost} target="_blank" rel="noopener noreferrer" onClick={() => demoTrack('demo_cta_clicked', { target: 'selfhost' })}
          className="hidden hover:text-fg sm:inline">Self-host</a>
        {cta}
      </span>
      {canShare && <ShareDialog open={sharing} onClose={() => setSharing(false)} st={st} />}
    </div>
  );
}
