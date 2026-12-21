import { forwardRef, memo } from 'react'
import { describe, expect, it } from 'vitest'
import { WgoIgnore, WgoMask, WgoTrack } from '../src/markers'
import { describeTap, fiberOfEvent, nameOf, type Fiber } from '../src/taps'

/** A fiber tree from a nested spec: `[type, props, ...children]`, strings are text. */
type Spec = string | [unknown, Record<string, unknown>?, ...Spec[]]

function build(spec: Spec, parent: Fiber | null = null): Fiber {
  if (typeof spec === 'string') return { tag: 6, type: null, memoizedProps: spec, return: parent, child: null, sibling: null }
  const [type, props = {}, ...kids] = spec
  const f: Fiber = { tag: typeof type === 'string' ? 5 : 0, type, memoizedProps: props, return: parent, child: null, sibling: null }
  let prev: Fiber | null = null
  for (const k of kids) {
    const c = build(k, f)
    if (prev) prev.sibling = c
    else f.child = c
    prev = c
  }
  return f
}

/** The first fiber (depth first) whose props have `id`: the touched view. */
function find(f: Fiber | null, id: string): Fiber | null {
  for (; f; f = f.sibling) {
    if ((f.memoizedProps as { id?: string } | null)?.id === id) return f
    const c = find(f.child, id)
    if (c) return c
  }
  return null
}

const tapOn = (spec: Spec, id: string, all = true) => describeTap(find(build(spec), id), all)

// stand-ins for React Native's components, named as they are there
const Pressable = memo(forwardRef(function Pressable() { return null }))
Pressable.displayName = 'Pressable'
function Text() { return null }
function TextInput() { return null }
function Ionicons() { return null }
const View = 'RCTView'
const RCTText = 'RCTText'

describe('describeTap', () => {
  const pay = () => {}

  it('names a pressable by the outermost component its handler was passed through, its testID and text', () => {
    function PayButton() { return null }
    const tree: Spec = [PayButton, { onPress: pay },
      [View, {},
        [Pressable, { onPress: pay, testID: 'pay' },
          [View, { id: 'touched' }, [Text, {}, [RCTText, {}, 'Pay ', 'now']]]]]]
    expect(tapOn(tree, 'touched')).toEqual({ sel: 'PayButton#pay', tag: 'PayButton', text: 'Pay now', name: undefined, priority: false })
  })

  it('uses text, then an icon name, when there is no testID; an accessibility label comes first', () => {
    expect(tapOn([Pressable, { onPress: pay }, [View, { id: 't' }, [Text, {}, 'Checkout']]], 't')!.sel).toBe('Pressable "Checkout"')
    expect(tapOn([Pressable, { onPress: pay }, [View, { id: 't' }, [Ionicons, { name: 'cart' }, [Text, {}, '\uE001']]]], 't')!.sel).toBe('Pressable icon:cart')
    expect(tapOn([Pressable, { onPress: pay, accessibilityLabel: 'Open cart' }, [View, { id: 't' }, [Text, {}, 'x']]], 't')!.text).toBe('Open cart')
  })

  it('stops at another control: a pressable inside a pressable row is its own control', () => {
    const open = () => {}
    const tree: Spec = [Pressable, { onPress: open, testID: 'row' }, [View, {}, [Pressable, { onPress: pay, testID: 'buy' }, [View, { id: 't' }]]]]
    expect(tapOn(tree, 't')!.sel).toBe('Pressable#buy')
  })

  it('skips plain views, disabled controls and WgoIgnore', () => {
    expect(tapOn([View, {}, [View, { id: 't' }, [Text, {}, 'hi']]], 't')).toBeNull()
    expect(tapOn([Pressable, { onPress: pay, disabled: true }, [View, { id: 't' }]], 't')).toBeNull()
    expect(tapOn([Pressable, { onPress: pay, accessibilityState: { disabled: true } }, [View, { id: 't' }]], 't')).toBeNull()
    expect(tapOn([WgoIgnore, {}, [Pressable, { onPress: pay }, [View, { id: 't' }]]], 't')).toBeNull()
  })

  it('WgoMask drops the text; WgoTrack names the tap, counts what is not pressable, and is all that counts with captureTaps off', () => {
    expect(tapOn([WgoMask, {}, [Pressable, { onPress: pay }, [View, { id: 't' }, [Text, {}, 'Ada Lovelace']]]], 't')).toEqual({ sel: 'Pressable', tag: 'Pressable', text: undefined, name: undefined, priority: false })
    const tracked: Spec = [WgoTrack, { name: 'checkout', priority: true }, [Pressable, { onPress: pay }, [View, { id: 't' }, [Text, {}, 'Pay']]]]
    expect(tapOn(tracked, 't')).toEqual({ sel: 'checkout', tag: 'Pressable', text: 'Pay', name: 'checkout', priority: true })
    function Banner() { return null }
    expect(tapOn([WgoTrack, { name: 'promo' }, [Banner, {}, [View, { id: 't' }]]], 't')).toMatchObject({ sel: 'promo', tag: 'Banner', name: 'promo' })
    expect(tapOn([Pressable, { onPress: pay }, [View, { id: 't' }]], 't', false)).toBeNull()
    expect(tapOn(tracked, 't', false)!.sel).toBe('checkout')
  })

  it('text inputs give their placeholder, never what was typed', () => {
    const tree: Spec = [TextInput, { placeholder: 'Email', value: 'me@example.com' }, ['AndroidTextInput', { id: 't', text: 'me@example.com' }]]
    expect(tapOn(tree, 't')).toMatchObject({ sel: 'TextInput "Email"', tag: 'TextInput', text: 'Email' })
  })

  it('passes over minified component names', () => {
    function t() { return null } // what a minifier makes of `PayButton`
    expect(tapOn([t, { onPress: pay }, [Pressable, { onPress: pay }, [View, { id: 'x' }]]], 'x')!.tag).toBe('Pressable')
  })
})

describe('nameOf', () => {
  it('reads names through memo, forwardRef and wrappers', () => {
    expect(nameOf(memo(forwardRef(function Card() { return null })))).toBe('Card')
    expect(nameOf({ displayName: 'Animated(View)' })).toBe('View')
    expect(nameOf('RCTView')).toBe('RCTView')
  })
})

describe('fiberOfEvent', () => {
  it('finds the touched fiber under each React Native architecture', () => {
    const f = build([View, {}])
    expect(fiberOfEvent({ _targetInst: f })).toBe(f) // legacy event system
    expect(fiberOfEvent({ target: { __internalInstanceHandle: f } })).toBe(f) // Fabric host components
    expect(fiberOfEvent({ target: { [Symbol('internalInstanceHandle')]: f, [Symbol('ownerDocument')]: {} } })).toBe(f) // 0.80+ elements
    expect(fiberOfEvent({ target: 42 })).toBeNull()
    expect(fiberOfEvent({})).toBeNull()
  })
})
