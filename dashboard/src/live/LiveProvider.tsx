import { clickLabel } from '../lib/events';
import { useEffect, useMemo, type ReactNode } from 'react';
import type { LiveEvent } from '../api/contract';
import { LiveCtx, LiveStore } from './store';
import { useToast } from '../ui/kit';

export const LIVE_PREFS = 'wgo.live.prefs';
export function readPrefs(): { toasts: boolean; notify: boolean } {
  try { return { toasts: false, notify: false, ...JSON.parse(localStorage.getItem(LIVE_PREFS) ?? '{}') }; } catch { return { toasts: false, notify: false }; }
}

/** `replay`: play back these events by a demo replay's clock instead of connecting (LiveStore.replay). */
export function LiveProvider({ pid, replay, children }: { pid: string; replay?: { events: LiveEvent[]; clock: () => { at: number; round: number } } | null; children: ReactNode }) {
  const toast = useToast();
  const store = useMemo(() => {
    const s = new LiveStore(pid);
    if (replay) s.replay(replay.events, replay.clock);
    return s;
  }, [pid, replay]);
  useEffect(() => {
    store.onFire = (w, e) => {
      const p = readPrefs();
      const detail = e.type === 'click' ? clickLabel(e) : e.elementText || e.path || e.name || '';
      if (p.toasts) toast({ title: `${w.label} fired`, body: detail, tone: 'accent' });
      if (p.notify && 'Notification' in window && Notification.permission === 'granted' && document.hidden) new Notification(`${w.label} fired`, { body: detail });
    };
    store.start();
    return () => { store.onFire = null; store.stop(); };
  }, [store, toast]);
  return <LiveCtx.Provider value={store}>{children}</LiveCtx.Provider>;
}
