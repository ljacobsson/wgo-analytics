/** Event types the WGO backend accepts (`t` on the wire). */
export type WgoEventType = 'pageview' | 'click' | 'error' | 'http_error' | 'custom' | 'identify'

/**
 * One event, as sent to `POST <endpoint>/ingest` (the same wire format as the web SDK). `beforeSend` receives these
 * and may change any field.
 */
export interface WgoEvent {
  /** UUID v4; the backend drops duplicates by id, so a retried batch is stored once. */
  id: string
  t: WgoEventType
  /** When it happened, ms since the epoch. */
  ts: number
  /** Session id. */
  s: string
  /** User id, once identified. */
  u?: string
  /** `app:/<screen>` for apps. */
  url: string
  /** The screen name, e.g. `/settings`. */
  path: string
  title?: string
  /** The previous screen's url (pageviews only). */
  ref?: string
  /** Per-type payload. */
  d?: Record<string, unknown>
}

/** An event read back from the persisted queue, or null when it isn't one. */
export function eventFrom(j: unknown): WgoEvent | null {
  if (!j || typeof j !== 'object') return null
  const e = j as Record<string, unknown>
  if (typeof e.id !== 'string' || typeof e.t !== 'string' || typeof e.ts !== 'number' || typeof e.s !== 'string') return null
  if (typeof e.url !== 'string' || typeof e.path !== 'string') return null
  return e as unknown as WgoEvent
}
