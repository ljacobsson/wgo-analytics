import type { FlagChange } from '../types'

/**
 * Applies the changes of the variants visitors get. Hide, show, style and css changes go into one style sheet, so
 * they hold before an element even exists (no flicker). Text, html, attribute and class changes are made to every
 * matching element, also ones a single-page app adds later (a MutationObserver), and made again when the app's own
 * rendering undoes them (a few times, not to fight it forever). Every change remembers what it replaced, so it can be
 * undone when the visitor moves to a page it doesn't apply to, or the editor previews another variant.
 */

export interface Keyed { key: string; c: FlagChange }
type Undo = { undo: () => void; ok: () => boolean; n: number }

const MAX_REAPPLY = 20
const DROP_TAGS = 'script,iframe,object,embed,base,meta,link,frame,frameset,noscript'
const URL_ATTRS = /^(href|src|action|formaction|xlink:href|srcset|poster|data)$/

/** Markup without scripts, frames, event handlers or javascript: URLs. */
export function sanitize(html: string): DocumentFragment {
  const t = document.createElement('template')
  t.innerHTML = html
  t.content.querySelectorAll(DROP_TAGS).forEach((e) => e.remove())
  t.content.querySelectorAll('*').forEach((e) => {
    for (const a of Array.from(e.attributes)) {
      const n = a.name.toLowerCase()
      if (n.startsWith('on') || n === 'srcdoc' || (URL_ATTRS.test(n) && /^\s*(javascript|vbscript|data:(?!image\/))/i.test(a.value))) e.removeAttribute(a.name)
    }
  })
  return t.content
}

const important = (decls: string) =>
  decls.split(';').map((d) => d.trim()).filter((d) => d.includes(':')).map((d) => (/!important\s*$/i.test(d) ? d : `${d} !important`)).join(';')

/** The style sheet rules of the CSS-only changes. */
export function cssOf(list: Keyed[]): string {
  return list.map(({ c }) => {
    switch (c.type) {
      case 'hide': return `${c.selector}{display:none!important}`
      case 'show': return `${c.selector}{display:revert!important;visibility:visible!important}`
      case 'style': return `${c.selector}{${important(c.value ?? '')}}`
      case 'css': return c.value ?? ''
      default: return ''
    }
  }).filter(Boolean).join('\n')
}

const isCss = (c: FlagChange) => c.type === 'hide' || c.type === 'show' || c.type === 'style' || c.type === 'css'

/** Makes one DOM change to one element; returns how to check and undo it. */
function change(el: Element, c: FlagChange): Undo | null {
  switch (c.type) {
    case 'text': {
      const orig = el.innerHTML
      const v = c.value ?? ''
      el.textContent = v
      return { undo: () => { el.innerHTML = orig }, ok: () => el.textContent === v, n: 0 }
    }
    case 'html': {
      const pos = c.position ?? 'replace'
      if (pos === 'replace') {
        const orig = el.innerHTML
        el.replaceChildren(sanitize(c.value ?? ''))
        const now = el.innerHTML
        return { undo: () => { el.innerHTML = orig }, ok: () => el.innerHTML === now, n: 0 }
      }
      const nodes = Array.from(sanitize(c.value ?? '').childNodes)
      if (pos === 'before') el.before(...nodes)
      else if (pos === 'after') el.after(...nodes)
      else if (pos === 'prepend') el.prepend(...nodes)
      else el.append(...nodes)
      return { undo: () => nodes.forEach((n) => n.parentNode?.removeChild(n)), ok: () => nodes.every((n) => n.isConnected), n: 0 }
    }
    case 'attr': {
      const name = c.name ?? ''
      if (!name || /^on/i.test(name)) return null
      const orig = el.getAttribute(name)
      const v = c.value ?? ''
      el.setAttribute(name, v)
      return { undo: () => { orig === null ? el.removeAttribute(name) : el.setAttribute(name, orig) }, ok: () => el.getAttribute(name) === v, n: 0 }
    }
    case 'class': {
      const names = (c.value ?? '').split(/\s+/).filter(Boolean)
      const had = names.map((n) => el.classList.contains(n))
      const put = () => names.forEach((n) => el.classList.toggle(n, !c.remove))
      put()
      return {
        undo: () => names.forEach((n, i) => el.classList.toggle(n, had[i])),
        ok: () => names.every((n) => el.classList.contains(n) === !c.remove),
        n: 0,
      }
    }
  }
  return null
}

export class Applier {
  private sheet: HTMLStyleElement | null = null
  private dom = new Map<string, FlagChange>()
  private made = new Map<string, Map<Element, Undo>>()
  private mo: MutationObserver | null = null
  private busy = false
  private stopped = false
  /** called after every pass (new elements may have appeared): exposures are checked then */
  after?: () => void

  /** Sets the changes that should hold now: the others are undone. */
  set(list: Keyed[]): void {
    const css = cssOf(list.filter((x) => isCss(x.c)))
    if (css || this.sheet) {
      if (!this.sheet) {
        this.sheet = document.createElement('style')
        this.sheet.setAttribute('data-wgo-flags', '')
      }
      if (this.sheet.textContent !== css) this.sheet.textContent = css
      if (!this.sheet.isConnected) (document.head || document.documentElement).appendChild(this.sheet)
    }
    const want = new Map(list.filter((x) => !isCss(x.c) && x.c.selector).map((x) => [x.key, x.c]))
    for (const [k, c] of this.dom) {
      if (want.get(k) === c) continue
      this.made.get(k)?.forEach((u) => { try { u.undo() } catch { /* the element is gone */ } })
      this.made.delete(k)
      this.dom.delete(k)
    }
    for (const [k, c] of want) this.dom.set(k, c)
    this.run()
    if (!this.mo && !this.stopped && typeof MutationObserver !== 'undefined') {
      this.mo = new MutationObserver(() => this.run())
      this.mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'] })
    }
  }

  /** Makes the DOM changes on every matching element that doesn't have them (again). */
  run(): void {
    if (this.busy) return
    this.busy = true
    try {
      for (const [k, c] of this.dom) {
        let els: Element[] = []
        try { els = Array.from(document.querySelectorAll(c.selector!)) } catch { continue } // invalid selector
        let m = this.made.get(k)
        if (!m) this.made.set(k, (m = new Map()))
        for (const el of els) {
          if (el.closest('[data-wgo-editor]')) continue
          const u = m.get(el)
          if (u && (u.ok() || u.n >= MAX_REAPPLY)) continue
          // the app rendered over it: make it again (inserted html: drop the old copy first)
          if (u && c.type === 'html' && c.position && c.position !== 'replace') u.undo()
          const next = change(el, c)
          if (next) { next.n = (u?.n ?? 0) + 1; m.set(el, next) }
        }
        for (const el of m.keys()) if (!el.isConnected) m.delete(el)
      }
    } finally {
      // our own changes queue mutation records: drop them so they don't call us again
      this.mo?.takeRecords()
      this.busy = false
    }
    try { this.after?.() } catch { /* never throw into the host */ }
  }

  stop(): void {
    this.stopped = true
    this.mo?.disconnect()
    this.mo = null
    this.set([])
    this.sheet?.remove()
    this.sheet = null
  }
}
