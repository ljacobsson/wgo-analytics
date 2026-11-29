import type { Hooks, ScrollData, WireEvent } from '../types'
import { on } from '../util'

/**
 * Pageviews, and for each one a `scroll` event with how far down the page it was seen. That one is sent when the
 * visitor moves on (SPA navigation) or hides the page, and again on a later hide only if they scrolled further: the
 * backend keeps the deepest per pageview. It is sent as part of the pageview (its session, URL and path) and doesn't
 * mark the session active, so closing a tab that sat idle for an hour doesn't start a new session. Must be started
 * before the client's own hide listener, like vitals, so the event goes out with the beacon flush.
 */
export function startPageviews(h: Hooks): () => void {
  let active = true
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastPS = location.pathname + location.search
  let lastHash = location.hash.startsWith('#/') ? location.hash : ''
  let prevUrl = h.clean(location.href)

  // scroll depth of the current pageview: deepest window bottom (y) and tallest page height (dh) seen, in px
  let pv: WireEvent | null = null
  let y = 0, dh = 0, sent = 0
  let sampling: ReturnType<typeof setTimeout> | undefined
  const measure = () => {
    clearTimeout(sampling)
    sampling = undefined
    try {
      y = Math.max(y, Math.round(window.scrollY + window.innerHeight))
      dh = Math.max(dh, document.documentElement.scrollHeight)
    } catch { /* ignore */ }
  }
  // reading the page height can force a layout: sample while scrolling, not on every scroll event
  const onScroll = () => { if (active && sampling === undefined) sampling = setTimeout(measure, 150) }
  const view = (ref: string | undefined) => {
    pv = h.emit('pageview', undefined, { ref })
    y = dh = sent = 0
    measure()
  }
  const leave = (fresh: boolean) => {
    if (!pv) return
    if (fresh) measure()
    if (y <= sent) return
    sent = y
    const d: ScrollData = { pv: pv.id, y: dh ? Math.min(y, dh) : y, h: dh, vw: window.innerWidth, vh: window.innerHeight }
    h.emit('scroll', d, { of: pv })
  }

  view(document.referrer ? h.clean(document.referrer) : undefined)

  const check = () => {
    timer = undefined
    const ps = location.pathname + location.search
    const hash = location.hash.startsWith('#/') ? location.hash : ''
    if (ps === lastPS && (!hash || hash === lastHash)) return // plain #anchors don't count
    lastPS = ps
    lastHash = hash
    const r = prevUrl
    prevUrl = h.clean(location.href)
    // the new page may already be on screen: its scroll position and height aren't the old page's
    leave(false)
    view(r)
  }
  // deferred so SPAs get a chance to update document.title first
  const soon = () => { if (active && timer === undefined) timer = setTimeout(check, 0) }

  const stops = [
    on(window, 'popstate', soon),
    on(window, 'hashchange', soon),
    on(window, 'scroll', onScroll, { passive: true }),
    on(document, 'visibilitychange', () => { if (active && document.visibilityState === 'hidden') leave(true) }),
    on(window, 'pagehide', () => { if (active) leave(true) }),
  ]
  for (const k of ['pushState', 'replaceState'] as const) {
    const orig = history[k]
    const w = function (this: History, ...a: unknown[]) {
      if (active && timer === undefined) measure() // the old page, before the app swaps it out
      const r = (orig as (...x: unknown[]) => void).apply(this, a)
      soon()
      return r
    }
    history[k] = w as typeof orig
    stops.push(() => { if (history[k] === w) history[k] = orig })
  }
  return () => { active = false; clearTimeout(timer); clearTimeout(sampling); stops.forEach((s) => s()) }
}
