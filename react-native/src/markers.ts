import type { ReactNode } from 'react'

export interface WgoTrackProps {
  /** The click target's name; the dashboard groups clicks by it. */
  name: string
  /** Visible text to show with the click (never put what a user typed here). */
  label?: string
  /** Send within a second (`priorityFlushDelay`), for live watches. */
  priority?: boolean
  children?: ReactNode
}

/**
 * Names the taps on its children (the web SDK's `data-track`): their `click` events get `name` and use it as their
 * selector, so the dashboard and live watches see `checkout` instead of `Pressable "Pay now"`.
 *
 * ```tsx
 * <WgoTrack name="checkout"><Button title="Pay now" onPress={pay} /></WgoTrack>
 * ```
 *
 * It also makes taps on children that aren't pressable count, and with `captureTaps` off it's the only way taps are
 * reported. It renders nothing of its own: the children behave and lay out as before.
 */
export function WgoTrack(props: WgoTrackProps): ReactNode {
  return props.children ?? null
}

/** Taps inside are reported without the text they show (the web SDK's `data-wgo-mask`): names, amounts, anything personal. */
export function WgoMask(props: { children?: ReactNode }): ReactNode {
  return props.children ?? null
}

/** Taps inside are never reported (the web SDK's `data-wgo-ignore`). */
export function WgoIgnore(props: { children?: ReactNode }): ReactNode {
  return props.children ?? null
}
