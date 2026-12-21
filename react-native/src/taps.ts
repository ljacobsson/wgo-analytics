import { WgoIgnore, WgoMask, WgoTrack, type WgoTrackProps } from './markers'

/** The parts of a React fiber the tap capture reads. React's internals, stable since React 16. */
export interface Fiber {
  tag: number
  type: unknown
  memoizedProps: unknown
  return: Fiber | null
  child: Fiber | null
  sibling: Fiber | null
}

const HOST_TEXT = 6

/**
 * The fiber of the host view a touch event started on. Each React Native architecture keeps it elsewhere: the
 * legacy event system on the event (`_targetInst`), Fabric's host components on the target
 * (`__internalInstanceHandle`), and the DOM-like elements of React Native 0.80+ under a private symbol.
 */
export function fiberOfEvent(e: unknown): Fiber | null {
  try {
    const ev = e as { _targetInst?: Fiber; target?: unknown }
    if (ev._targetInst) return ev._targetInst
    const t = ev.target as Record<string | symbol, unknown> | null | undefined
    if (!t || typeof t !== 'object') return null
    const h = t.__internalInstanceHandle ?? t._internalInstanceHandle
    if (h && typeof h === 'object') return h as Fiber
    for (const sym of Object.getOwnPropertySymbols(t)) {
      if (sym.description === 'internalInstanceHandle' && t[sym] && typeof t[sym] === 'object') return t[sym] as Fiber
    }
  } catch { /* not one we know */ }
  return null
}

/** A tap, described like a click on the web. */
export interface TapTarget {
  sel: string
  tag: string
  text?: string
  name?: string
  priority: boolean
}

const LABEL_MAX = 80
const MAX_DEPTH = 200

/** Host views of text inputs and switches: controls without an `onPress`. */
const INPUTS = new Set(['TextInput', 'AndroidTextInput', 'RCTSinglelineTextInputView', 'RCTMultilineTextInputView', 'RCTTextInput'])
const SWITCHES = new Set(['Switch', 'AndroidSwitch', 'RCTSwitch'])

type Props = Record<string, unknown>
const props = (f: Fiber): Props => (f.memoizedProps && typeof f.memoizedProps === 'object' ? (f.memoizedProps as Props) : {})

/** A component's name: `displayName` or the function's name, through `memo` and `forwardRef`. */
export function nameOf(t: unknown, depth = 0): string {
  if (typeof t === 'string') return t
  if (!t || depth > 3) return ''
  const o = t as { displayName?: unknown; name?: unknown; render?: unknown; type?: unknown }
  const n = typeof o.displayName === 'string' && o.displayName ? o.displayName
    : typeof t === 'function' && typeof o.name === 'string' ? o.name
    : o.render ? nameOf(o.render, depth + 1)
    : o.type ? nameOf(o.type, depth + 1)
    : ''
  // `Animated(View)` → `View`, `ForwardRef(Foo)` → `Foo`
  const m = /^\w+\((.+)\)$/.exec(n)
  return m ? m[1] : n
}

/** Minifiers rename functions to a letter or two: no use as a tag. */
const readable = (n: string) => n.length > 2 && !/^[a-z_$][\w$]?\d*$/.test(n)

const isInput = (f: Fiber) => INPUTS.has(nameOf(f.type))
const isSwitch = (f: Fiber) => SWITCHES.has(nameOf(f.type))
const pressHandler = (f: Fiber) => {
  const p = props(f)
  return typeof p.onPress === 'function' ? p.onPress : null
}
const tappable = (f: Fiber) => pressHandler(f) !== null || isInput(f) || isSwitch(f)

const disabled = (p: Props) =>
  p.disabled === true || (p.accessibilityState as { disabled?: boolean } | undefined)?.disabled === true || p['aria-disabled'] === true

/** Whitespace collapsed; icon-font glyphs (Unicode private use areas) removed. */
const clean = (s: string) => s.replace(/[\uE000-\uF8FF]|[\uDB80-\uDBFF][\uDC00-\uDFFF]/g, '').replace(/\s+/g, ' ').trim()

const ellipsize = (s: string) => (s.length > LABEL_MAX ? `${s.slice(0, LABEL_MAX - 1).trimEnd()}…` : s)

/**
 * The control a tap on `target` (the touched host view's fiber) is reported on, or null when nothing tappable is
 * there. `captureAll` off: only taps inside `WgoTrack`.
 */
export function describeTap(target: Fiber | null | undefined, captureAll = true): TapTarget | null {
  if (!target) return null
  // the path from the touched view up to the root, innermost first
  const path: Fiber[] = []
  for (let f: Fiber | null = target; f && path.length < 5000; f = f.return) path.push(f)
  let masked = false
  for (const f of path) {
    if (f.type === WgoIgnore) return null
    if (f.type === WgoMask) masked = true
  }
  // the innermost pressable (or WgoTrack) around the touched view
  const a = path.findIndex((f) => f.type === WgoTrack || tappable(f))
  if (a < 0) return null
  const track = path.slice(a).find((f) => f.type === WgoTrack)
  const tp = track ? (props(track) as unknown as WgoTrackProps) : undefined
  if (!captureAll && !tp) return null

  // the control: the outermost component the same handler was passed down through (`<PayButton onPress={pay}>`
  // renders `<Pressable onPress={pay}>`, which renders the touched view): what the app's own code calls it
  let c = a
  const anchor = path[a]
  if (anchor.type !== WgoTrack) {
    const handler = pressHandler(anchor)
    const kind = handler ? null : isInput(anchor) ? isInput : isSwitch
    // wrappers in between (a View around the Pressable) are passed over; another control's handler ends the search
    for (let i = a + 1; i < path.length && i - a <= MAX_DEPTH; i++) {
      const f = path[i]
      if (f.type === WgoTrack || f.type === WgoMask || f.type === WgoIgnore) break
      const h = pressHandler(f)
      if (handler) {
        if (h === handler) c = i
        else if (h) break
      } else if (kind!(f)) {
        c = i
      } else if (h || i - c > 10) {
        break
      }
    }
    for (let i = a; i <= c; i++) if (disabled(props(path[i]))) return null // a disabled control: the tap does nothing
  }
  const chain = path.slice(a, c + 1).reverse() // outermost first
  const control = chain[0]

  let tag = ''
  for (const f of chain) {
    const n = nameOf(f.type)
    if (readable(n) && f.type !== WgoTrack) {
      tag = n
      break
    }
  }
  if (!tag && anchor.type === WgoTrack) {
    // nothing pressable inside: the WgoTrack's child is the control
    const child = control.child
    const n = child ? nameOf(child.type) : ''
    tag = readable(n) ? n : 'View'
  }
  if (!tag) tag = isInput(anchor) ? 'TextInput' : isSwitch(anchor) ? 'Switch' : 'Pressable'
  if (isInput(anchor)) tag = 'TextInput'

  let key: string | undefined
  for (const f of chain) {
    const id = props(f).testID
    if (typeof id === 'string' && id) {
      key = id
      break
    }
  }
  const label = masked ? null : labelOf(chain)
  const sel = tp ? tp.name : key ? `${tag}#${key}` : label?.text ? `${tag} "${label.text}"` : label?.icon ? `${tag} icon:${label.icon}` : tag
  return { sel, tag, text: tp?.label ?? label?.text, name: tp?.name, priority: tp?.priority ?? false }
}

/**
 * A control's visible wording, the way screen readers find it: an accessibility label, else the texts inside it,
 * else an icon's name. Never what was typed into a field: inputs give their placeholder.
 */
function labelOf(chain: Fiber[]): { text?: string; icon?: string } | null {
  for (const f of chain) {
    const p = props(f)
    const l = p.accessibilityLabel ?? p['aria-label']
    if (typeof l === 'string' && clean(l)) return { text: ellipsize(clean(l)) }
  }
  if (chain.some(isInput)) {
    for (const f of chain) {
      const ph = props(f).placeholder
      if (typeof ph === 'string' && clean(ph)) return { text: ellipsize(clean(ph)) }
    }
    return null
  }
  const texts: string[] = []
  let icon: string | undefined
  let budget = 400
  const visit = (f: Fiber | null, depth: number) => {
    for (; f && budget-- > 0 && texts.length < 3; f = f.sibling) {
      if (f.type === WgoMask || f.type === WgoIgnore || isInput(f)) continue
      if (f.tag === HOST_TEXT) {
        const t = typeof f.memoizedProps === 'string' || typeof f.memoizedProps === 'number' ? clean(String(f.memoizedProps)) : ''
        if (t) texts.push(t)
        continue
      }
      const p = props(f)
      // react-native-vector-icons and @expo/vector-icons: <Ionicons name="cart" />
      if (!icon && typeof p.name === 'string' && /icon/i.test(nameOf(f.type))) icon = p.name
      if (depth < MAX_DEPTH) visit(f.child, depth + 1)
    }
  }
  visit(chain[chain.length - 1].child, 0)
  const text = texts.length ? ellipsize(texts.join(' ')) : undefined
  return text || icon ? { text, icon } : null
}
