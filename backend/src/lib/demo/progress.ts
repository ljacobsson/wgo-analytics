import type { DemoFeedItem, DemoVisitorProgress } from '../../contract';
import { PROFILES, type ProfileId } from './profiles';
import type { SimulationEvent } from './simulate';

/**
 * What the demo's progress shows (DemoState: visitors, feed, counts), built from the simulator's events. The
 * simulator sends them to the demo API in small batches (handlers/demosim.ts); this is the only place that turns
 * them into what the dashboard sees, and it treats them as untrusted: unknown visitors and kinds are dropped and
 * text is cut short, so a run can't put more than a page of text into its row.
 */

export interface DemoProgress {
  visitors: DemoVisitorProgress[];
  feed: DemoFeedItem[];
  pages: number;
  interactions: number;
  robots: boolean | null;
  bytes: number;
  /** how long the visitors browse, from the simulator's start report */
  durationMs?: number;
  /** kept for the report once the run finishes (lib/demo/report.ts) */
  details?: import('./report').RunDetails;
}

const FEED_MAX = 40;
const clip = (s: unknown, n: number) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f]+/g, ' ').slice(0, n) : '');
const known = (id: unknown): id is ProfileId => typeof id === 'string' && Object.hasOwn(PROFILES, id);

export function emptyProgress(ids: ProfileId[]): DemoProgress {
  return {
    visitors: ids.map((id) => ({ id, label: PROFILES[id].label, device: PROFILES[id].device, state: 'waiting', visits: 0, pages: 0, interactions: 0, path: null, reason: null })),
    feed: [], pages: 0, interactions: 0, robots: null, bytes: 0,
  };
}

/** The progress after `events`; `at` is when the API received them. */
export function applyEvents(p: DemoProgress, events: unknown[], at: Date): DemoProgress {
  const next: DemoProgress = { ...p, visitors: p.visitors.map((v) => ({ ...v })), feed: [...p.feed] };
  const feed = (visitor: string, kind: DemoFeedItem['kind'], text: string) => next.feed.push({ at: at.toISOString(), visitor, kind, text });
  for (const raw of events.slice(0, 200)) {
    const e = raw as Partial<SimulationEvent> & Record<string, unknown>;
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'robots') { next.robots = e.allowed === true; continue; }
    if (e.type === 'network') { next.bytes = Number.isFinite(e.bytes) ? Number(e.bytes) : next.bytes; continue; }
    if (!known(e.visitor)) continue;
    const v = next.visitors.find((x) => x.id === e.visitor);
    if (!v) continue;
    if (e.type === 'started') { v.state = 'browsing'; v.visits++; v.path = null; v.reason = null; }
    else if (e.type === 'page') {
      v.state = 'browsing';
      v.pages++;
      next.pages++;
      v.path = clip(e.path, 200) || '/';
      feed(v.id, 'page', v.path);
    } else if (e.type === 'interaction') {
      v.interactions++;
      next.interactions++;
      feed(v.id, 'interaction', clip(e.text, 80) || clip(e.kind, 20));
    } else if (e.type === 'left') {
      v.state = 'left';
      v.reason = clip(e.reason, 20) || null;
      feed(v.id, 'left', v.reason ?? 'left');
    }
  }
  next.feed = next.feed.slice(-FEED_MAX);
  return next;
}
