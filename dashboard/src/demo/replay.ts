import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DemoState } from '../api/contract';
import type { ReplayClock } from '../lib/demo';
import { windowLabel, type TimeRange } from '../lib/time';

/**
 * A shared demo (DemoState.replay) plays its run back: every page shows the run's data up to the replay's position,
 * which moves at the run's own speed, so the numbers, the charts and the live feed fill in as they did while the
 * visitors browsed. The data is the run's, from the API; only the time window moves.
 */

/** the first events can be stamped a little before the run's first data mark, the last ones reach WGO after it ended */
const LEAD_MS = 15_000;
const TAIL_MS = 30_000;
/** how far the window moves at a time: each step re-reads the pages' data */
const STEP_MS = 3_000;

/** When the run's visitors were browsing: from its first data to its end. */
export function runSpan(st: DemoState): { t0: number; t1: number } {
  const t0 = Date.parse(st.firstDataAt ?? st.startedAt ?? st.createdAt) - 1000;
  const t1 = st.finishedAt ? Date.parse(st.finishedAt) : t0 + 90_000;
  return { t0, t1: Math.max(t1, t0 + STEP_MS) };
}

export function windowRange(from: number, to: number): TimeRange {
  const f = new Date(from).toISOString(), t = new Date(to).toISOString();
  return { from: f, to: t, preset: 'custom', label: windowLabel(f, t), ms: to - from };
}

/** The whole run: what a finished demo's pages show, however long ago it ran. */
export function runRange(st: DemoState): TimeRange {
  const { t0, t1 } = runSpan(st);
  return windowRange(t0 - LEAD_MS, t1 + TAIL_MS);
}

/** The run up to `at`, in steps of a few seconds; the whole run once the replay reached its end. */
export function replayRange(st: DemoState, at: number): TimeRange {
  const { t0, t1 } = runSpan(st);
  if (at >= t1) return runRange(st);
  return windowRange(t0 - LEAD_MS, t0 + Math.max(1, Math.floor((at - t0) / STEP_MS)) * STEP_MS);
}

/** The replay's clock, started when the page opens. `now` ticks twice a second while it plays. */
export function useReplayClock(st: DemoState, on: boolean): ReplayClock & { now: number } {
  const { t0, t1 } = runSpan(st);
  const [start, setStart] = useState(() => Date.now());
  const [round, setRound] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const ref = useRef({ start, t0, t1 });
  ref.current = { start, t0, t1 };
  const at = useCallback(() => { const r = ref.current; return Math.min(r.t1, r.t0 + (Date.now() - r.start)); }, []);
  const playing = on && t0 + (now - start) < t1;
  useEffect(() => {
    if (!playing) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [playing]);
  const restart = useCallback(() => { const n = Date.now(); setStart(n); setNow(n); setRound((r) => r + 1); }, []);
  return useMemo(() => ({ t0, t1, at, restart, round, now: Math.min(t1, t0 + (now - start)) }), [t0, t1, at, restart, round, now, start]);
}
