import { useRef, type ReactNode } from 'react'
import { Dimensions, View, type GestureResponderEvent, type StyleProp, type ViewStyle } from 'react-native'
import { describeTap, fiberOfEvent, type Fiber } from './taps'
import { Wgo } from './wgo'

/** How far a touch may move and still be a tap, in dp (Android's touch slop is 8, iOS about 10). */
const SLOP = 10

interface Down {
  id: number
  x: number
  y: number
  target: Fiber | null
}

/**
 * Captures taps on everything inside it, with no changes to your components. Wrap your app's root once:
 *
 * ```tsx
 * <WgoProvider><NavigationContainer>…</NavigationContainer></WgoProvider>
 * ```
 *
 * It's a `View` that fills its parent (`flex: 1`) and watches touches as they pass through (the capture phase),
 * without taking part in them: buttons, scrolls and gestures work as before.
 */
export function WgoProvider(props: { children?: ReactNode; style?: StyleProp<ViewStyle> }): ReactNode {
  const down = useRef<Down | null>(null)

  const onStart = (e: GestureResponderEvent) => {
    try {
      const n = e.nativeEvent
      // a second finger makes it a gesture, not a tap
      down.current = down.current || (n.touches?.length ?? 1) > 1
        ? null
        : { id: Number(n.identifier), x: n.pageX, y: n.pageY, target: fiberOfEvent(e) }
    } catch {
      down.current = null
    }
  }
  const onMove = (e: GestureResponderEvent) => {
    const d = down.current
    if (!d) return
    const n = e.nativeEvent
    if (Math.hypot(n.pageX - d.x, n.pageY - d.y) > SLOP) down.current = null // a drag or scroll
  }
  const onEnd = (e: GestureResponderEvent) => {
    const d = down.current
    down.current = null
    if (!d) return
    try {
      const c = Wgo.client
      if (!c || c.isStopped) return
      const n = e.nativeEvent
      if (Math.hypot(n.pageX - d.x, n.pageY - d.y) > SLOP) return
      const t = describeTap(d.target, c.cfg.captureTaps)
      if (!t) return
      const w = Dimensions.get('window')
      c.tap(t.sel, { name: t.name, label: t.text, tag: t.tag, x: n.pageX, y: n.pageY, width: w.width, height: w.height, priority: t.priority })
    } catch (err) {
      Wgo.client?.log('tap capture failed', err)
    }
  }

  return (
    <View
      style={[{ flex: 1 }, props.style]}
      collapsable={false}
      onTouchStartCapture={onStart}
      onTouchMoveCapture={onMove}
      onTouchEndCapture={onEnd}
      onTouchCancelCapture={() => (down.current = null)}
    >
      {props.children}
    </View>
  )
}
