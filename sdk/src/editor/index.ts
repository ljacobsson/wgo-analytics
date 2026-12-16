import type { Client } from '../client'
import type { FlagChange, PublicFlag } from '../types'
import { selector } from '../selector'
import { pagePath } from '../util'
import { Applier } from '../flags/apply'
import { claims, reader, type Visitor } from '../flags/attrs'
import { decideExperiment, decideFlag } from '../flags/eval'
import { changesOn, type FlagsApi } from '../flags/index'

/**
 * Entry of wgo-editor.js: the visual editor of one feature flag or experiment, on the project's own site. The
 * dashboard opens the site with a signed token in the hash (#wgo-editor=…, valid for an hour); the main SDK keeps it
 * for the tab and loads this script (client.ts flagsEarly). It reads the flag from GET /editor/flag and saves the
 * variants' changes with POST /editor/flag, both with the token (backend/src/lib/flags.ts).
 *
 * The panel (in a shadow root, so the site's styles can't reach it) previews a variant, picks elements (hover, click;
 * arrow keys for the parent or child, Esc to stop), makes changes to them and shows what this browser knows for the
 * rules: its JWT claims, the request headers the page sent, cookies and storage. Only the attribute names are sent
 * (for the dashboard's autocomplete), never their values.
 */

interface EditorFlag {
  id: string
  key: string
  kind: 'flag' | 'experiment'
  name: string
  status: string
  pages: string[]
  variants: { key: string; name?: string; changes: FlagChange[] }[]
}
type G = { __wgo?: { client: Client | null; fl?: FlagsApi; ed?: boolean } }

const TYPES: Array<[FlagChange['type'], string]> = [
  ['hide', 'Hide it'], ['show', 'Show it'], ['text', 'Change the text'], ['html', 'Change the HTML'], ['attr', 'Set an attribute'],
  ['style', 'Change the style'], ['class', 'Add classes'],
]
const NO_ELEMENT: Array<[FlagChange['type'], string]> = [['css', 'Add CSS to the page'], ['redirect', 'Redirect to another URL']]

const CSS = `
:host{all:initial}
*{box-sizing:border-box;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.layer{position:fixed;inset:0;z-index:2147483647;pointer-events:none}
.box{position:fixed;border:2px solid #4f46e5;background:rgba(79,70,229,.12);border-radius:3px;pointer-events:none;display:none}
.tag{position:fixed;background:#1e1b4b;color:#fff;font:12px/1.4 ui-monospace,Menlo,monospace;padding:2px 6px;border-radius:3px;pointer-events:none;display:none;max-width:60vw;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.panel{position:fixed;right:16px;bottom:16px;width:min(360px,calc(100vw - 32px));max-height:min(80vh,720px);overflow:auto;pointer-events:auto;
  background:#fff;color:#111827;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.18);font-size:13px;line-height:1.45}
.panel.min .body{display:none}
.hd{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #f3f4f6;position:sticky;top:0;background:#fff}
.hd .ttl{flex:1 1 auto;min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hd .sub{color:#6b7280;font-weight:400}
.body{padding:12px;display:flex;flex-direction:column;gap:12px}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.row > .fill{flex:1 1 140px}
label{display:block;font-weight:500;margin-bottom:4px}
select,input,textarea{width:100%;font-size:13px;padding:6px 8px;border:1px solid #d1d5db;border-radius:6px;background:#fff;color:#111827}
textarea{min-height:64px;resize:vertical;font-family:ui-monospace,Menlo,monospace;font-size:12px}
button{font-size:13px;padding:6px 10px;border-radius:6px;border:1px solid #d1d5db;background:#fff;color:#111827;cursor:pointer}
button:hover{background:#f9fafb}
button.pri{background:#4f46e5;border-color:#4f46e5;color:#fff}
button.pri:hover{background:#4338ca}
button.ico{border:0;padding:4px 6px;color:#6b7280;background:none}
button:disabled{opacity:.5;cursor:default}
.list{display:flex;flex-direction:column;border:1px solid #e5e7eb;border-radius:8px}
.item{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:8px;border-top:1px solid #f3f4f6}
.item:first-child{border-top:0}
.item .what{flex:1 1 180px;min-width:0}
.item .sel{font-family:ui-monospace,Menlo,monospace;font-size:12px;color:#4b5563;word-break:break-all}
.muted{color:#6b7280}
.warn{color:#b45309}
.err{color:#b91c1c}
.ok{color:#047857}
.form{border:1px solid #c7d2fe;background:#f5f7ff;border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:8px}
.radio{display:flex;gap:6px;align-items:center;font-weight:400;margin:0}
.radio input{width:auto}
details summary{cursor:pointer;font-weight:500}
.attrs{margin-top:6px;font-family:ui-monospace,Menlo,monospace;font-size:12px;max-height:200px;overflow:auto;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:2px 8px}
.attrs div{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
`

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string | null | false)[]): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener)
    else if (k === 'class') el.className = String(v)
    else if (k in el && k !== 'list') (el as unknown as Record<string, unknown>)[k] = v
    else el.setAttribute(k, String(v))
  }
  for (const c of kids) if (c !== null && c !== false) el.append(c)
  return el
}

const short = (s: string | undefined, n = 60) => { const t = (s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t }
const uid = () => Math.random().toString(36).slice(2, 10)

/** What a change does, in a few words. */
export function describe(c: FlagChange): string {
  switch (c.type) {
    case 'hide': return 'Hide'
    case 'show': return 'Show'
    case 'text': return `Text: “${short(c.value, 40)}”`
    case 'html': return `HTML (${c.position ?? 'replace'})`
    case 'attr': return `${c.name} = “${short(c.value, 30)}”`
    case 'style': return `Style: ${short(c.value, 40)}`
    case 'class': return `${c.remove ? 'Remove' : 'Add'} class ${c.value}`
    case 'css': return 'CSS for the page'
    case 'redirect': return `Redirect to ${c.value}`
  }
}

/** Every attribute name this browser has for rules (jwt.*, header.*, cookie.*, storage.*), with its value here. */
export function attributes(v: Visitor): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const val = (x: unknown) => short(typeof x === 'object' ? JSON.stringify(x) : String(x), 80)
  const walk = (o: Record<string, unknown>, pre: string, depth: number) => {
    for (const [k, x] of Object.entries(o)) {
      if (x && typeof x === 'object' && !Array.isArray(x) && depth < 2) walk(x as Record<string, unknown>, `${pre}${k}.`, depth + 1)
      else out.push([`jwt.${pre}${k}`, val(x)])
    }
  }
  walk(claims(v.token), '', 0)
  for (const [k, x] of Object.entries(v.headers)) out.push([`header.${k}`, val(x)])
  try {
    for (const p of document.cookie.split(';')) {
      const i = p.indexOf('=')
      if (i > 0) out.push([`cookie.${p.slice(0, i).trim()}`, val(decodeURIComponent(p.slice(i + 1).trim()))])
    }
  } catch { /* sandboxed */ }
  for (const k of ['localStorage', 'sessionStorage'] as const) {
    try {
      const st = window[k]
      for (let i = 0; i < st.length; i++) {
        const key = st.key(i)!
        if (!key.startsWith('wgo:')) out.push([`storage.${key}`, val(st.getItem(key))])
      }
    } catch { /* disabled */ }
  }
  const seen = new Set<string>()
  return out.filter(([n]) => !seen.has(n) && seen.add(n)).slice(0, 300)
}

export function start(cl: Client, token: string): () => void {
  const g = globalThis as G
  const ep = cl.cfg.endpoint
  const api = (method: 'GET' | 'POST', path: string, body?: unknown) =>
    fetch(`${ep}${path}?t=${encodeURIComponent(token)}`, body === undefined ? { method } : { method, body: JSON.stringify(body), headers: { 'content-type': 'text/plain' } })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}))
        if (!r.ok) throw new Error((j as { error?: string }).error || `HTTP ${r.status}`)
        return j
      })

  const host = h('div', { 'data-wgo-editor': '' })
  const root = host.attachShadow({ mode: 'open' })
  root.append(h('style', {}, CSS))
  const layer = h('div', { class: 'layer' })
  const box = h('div', { class: 'box' })
  const tag = h('div', { class: 'tag' })
  const panel = h('div', { class: 'panel' })
  layer.append(box, tag, panel)
  root.append(layer)
  ;(document.body || document.documentElement).appendChild(host)

  const applier = new Applier()
  let flag: EditorFlag | null = null
  let pub: PublicFlag | null = null
  let variant = ''
  let previewOn = true
  let dirty = false
  let status: [string, string] = ['', '']
  let form: { change: FlagChange; index: number; el?: Element } | null = null
  let picking = false
  let hover: Element | null = null

  const current = () => flag?.variants.find((v) => v.key === variant)
  const visitor = (): Visitor => g.__wgo?.fl?.visitor ?? { headers: { ...cl.hd }, token: cl.tok, newVisitor: false }

  const preview = () => {
    if (!flag || !pub) return
    const live: PublicFlag = { ...pub, v: flag.variants.map((v) => ({ k: v.key, w: 0, c: v.changes })) }
    applier.set(previewOn ? changesOn(live, variant, pagePath()).filter((c) => c.type !== 'redirect').map((c) => ({ key: c.id, c })) : [])
  }

  /** What this browser gets under the saved rules. */
  const youGet = (): string => {
    if (!pub) return ''
    const v = visitor()
    v.userId = cl.session.uid
    const get = reader(v)
    const unit = pub.u ? cl.session.uid : cl.session.aid
    if (pub.pg.length && !changesOn({ ...pub, v: [{ k: '_', w: 0, c: [{ id: '_', type: 'css', pages: pub.pg }] }] }, '_', pagePath()).length) return 'This page is not one of its pages.'
    if (!pub.x) {
      const d = decideFlag(pub, get, unit)
      return `With the saved rules, this browser gets ${d.variant}${d.rule >= 0 ? ` (rule ${d.rule + 1})` : ' (no rule matches)'}.`
    }
    const d = decideExperiment(pub, get, unit)
    return d ? `With the saved rules, this browser gets ${d.variant}${d.rule >= 0 ? ` (rule ${d.rule + 1})` : ''}.` : 'This browser is not in the audience.'
  }

  const render = () => {
    panel.replaceChildren()
    const min = h('button', { class: 'ico', title: 'Minimize', onclick: () => panel.classList.toggle('min') }, '–')
    const close = h('button', { class: 'ico', title: 'Close the editor', onclick: () => {
      if (dirty && !confirm('Close without saving your changes?')) return
      try { sessionStorage.removeItem('wgo:editor') } catch { /* ignore */ }
      location.reload()
    } }, '×')
    panel.append(h('div', { class: 'hd' },
      h('div', { class: 'ttl' }, flag ? flag.name : 'WGO editor', flag ? h('span', { class: 'sub' }, ` · ${flag.kind === 'flag' ? 'flag' : 'experiment'}, ${flag.status}`) : ''),
      min, close))
    const body = h('div', { class: 'body' })
    panel.append(body)
    if (!flag) {
      body.append(h('div', { class: status[0] || 'muted' }, status[1] || 'Loading…'))
      return
    }
    // variant and preview
    const sel = h('select', { onchange: (e: Event) => { variant = (e.target as HTMLSelectElement).value; form = null; preview(); render() } },
      ...flag.variants.map((v) => h('option', { value: v.key, selected: v.key === variant }, flag!.kind === 'flag' ? (v.key === 'on' ? 'On (visitors the rules match)' : 'Off (everyone else)') : v.name ?? v.key)))
    const pv = h('label', { class: 'radio' }, h('input', { type: 'checkbox', checked: previewOn, onchange: (e: Event) => { previewOn = (e.target as HTMLInputElement).checked; preview() } }), 'Preview the changes')
    body.append(h('div', {}, h('label', {}, flag.kind === 'flag' ? 'Changes when the flag is' : 'Variant'), sel), pv)

    // the variant's changes
    const v = current()!
    const list = h('div', { class: 'list' })
    v.changes.forEach((c, i) => {
      let n = 0
      try { n = c.selector ? document.querySelectorAll(c.selector).length : 0 } catch { /* invalid */ }
      list.append(h('div', { class: 'item' },
        h('div', { class: 'what' }, h('div', {}, describe(c)),
          c.selector ? h('div', { class: 'sel' }, c.selector) : null,
          h('div', { class: c.selector && !n ? 'warn' : 'muted' }, [
            c.selector ? (n ? `${n} on this page` : 'Not on this page') : '',
            c.pages?.length ? `pages ${c.pages.join(', ')}` : '',
          ].filter(Boolean).join(' · '))),
        h('button', { onclick: () => { form = { change: { ...c }, index: i }; render() } }, 'Edit'),
        h('button', { onclick: () => { v.changes.splice(i, 1); dirty = true; preview(); render() } }, 'Remove')))
    })
    body.append(h('div', {}, h('label', {}, `Changes (${v.changes.length})`), v.changes.length ? list : h('div', { class: 'muted' }, 'None yet. Pick an element on the page to change it.')))

    if (form) body.append(changeForm(form))
    else {
      const add = h('select', { onchange: (e: Event) => {
        const t = (e.target as HTMLSelectElement).value as FlagChange['type']
        form = { change: { id: uid(), type: t, value: t === 'redirect' ? '/' : '' }, index: -1 }
        render()
      } }, h('option', { value: '' }, 'Change the whole page…'), ...NO_ELEMENT.map(([t, l]) => h('option', { value: t }, l)))
      body.append(h('div', { class: 'row' },
        h('button', { class: 'pri', onclick: () => pick(true) }, picking ? 'Click an element…' : 'Pick an element'),
        h('div', { class: 'fill' }, add)))
    }

    // who gets what
    const names = attributes(visitor())
    body.append(h('details', {},
      h('summary', {}, 'Who gets what'),
      h('div', { class: 'muted', style: 'margin-top:6px' }, youGet(), ' Edit the rules in WGO; this browser has these attributes for them (only their names are sent to WGO):'),
      names.length
        ? h('div', { class: 'attrs' }, ...names.flatMap(([n, x]) => [h('div', { title: n }, n), h('div', { title: x, class: 'muted' }, x)]))
        : h('div', { class: 'muted' }, 'No JWT, request headers, cookies or storage on this page yet.')))

    // save
    const save = h('button', { class: 'pri', disabled: !dirty, onclick: () => {
      status = ['muted', 'Saving…']
      render()
      api('POST', '/editor/flag', { variants: flag!.variants.map((x) => ({ key: x.key, changes: x.changes })) })
        .then((r: { flag: EditorFlag; preview: PublicFlag }) => { flag = r.flag; pub = r.preview; dirty = false; status = ['ok', 'Saved.']; preview(); render() })
        .catch((e: Error) => { status = ['err', e.message]; render() })
    } }, 'Save')
    body.append(h('div', { class: 'row' }, save, h('span', { class: status[0] || (dirty ? 'warn' : 'muted') }, status[1] || (dirty ? 'Unsaved changes' : 'All changes saved'))))
  }

  /** The form of a change: what it changes and where. */
  const changeForm = (f: NonNullable<typeof form>) => {
    const c = f.change
    const el = h('div', { class: 'form' })
    const count = h('span', { class: 'muted' })
    const recount = () => {
      if (!c.selector) return void (count.textContent = '')
      try {
        const n = document.querySelectorAll(c.selector).length
        count.textContent = n === 1 ? '1 element on this page' : `${n} elements on this page`
        count.className = n ? 'muted' : 'warn'
      } catch { count.textContent = 'Not a valid CSS selector'; count.className = 'err' }
    }
    const field = (label: string, input: HTMLElement) => h('div', {}, h('label', {}, label), input)
    const needsEl = c.type !== 'css' && c.type !== 'redirect'
    if (needsEl) {
      el.append(field('Elements (CSS selector)', h('input', { value: c.selector ?? '', oninput: (e: Event) => { c.selector = (e.target as HTMLInputElement).value; recount() } })), count)
      el.append(field('Change', h('select', { onchange: (e: Event) => { c.type = (e.target as HTMLSelectElement).value as FlagChange['type']; prefill(c, f.el); render() } },
        ...TYPES.map(([t, l]) => h('option', { value: t, selected: t === c.type }, l)))))
    }
    const value = (label: string, multi = false) => field(label, multi
      ? h('textarea', { value: c.value ?? '', oninput: (e: Event) => { c.value = (e.target as HTMLTextAreaElement).value } })
      : h('input', { value: c.value ?? '', oninput: (e: Event) => { c.value = (e.target as HTMLInputElement).value } }))
    switch (c.type) {
      case 'text': el.append(value('New text', true)); break
      case 'html':
        el.append(value('HTML (scripts and event handlers are removed)', true), field('Where', h('select', { onchange: (e: Event) => { c.position = (e.target as HTMLSelectElement).value as FlagChange['position'] } },
          ...([['replace', 'Instead of its content'], ['before', 'Before it'], ['after', 'After it'], ['prepend', 'At the start of it'], ['append', 'At the end of it']] as const)
            .map(([p, l]) => h('option', { value: p, selected: (c.position ?? 'replace') === p }, l)))))
        break
      case 'attr':
        el.append(field('Attribute', h('input', { value: c.name ?? '', placeholder: 'href', oninput: (e: Event) => { c.name = (e.target as HTMLInputElement).value } })), value('Value'))
        break
      case 'style': el.append(value('CSS declarations, e.g. color: #b91c1c; font-weight: 600', true)); break
      case 'class':
        el.append(value('Class names'), h('label', { class: 'radio' }, h('input', { type: 'checkbox', checked: !!c.remove, onchange: (e: Event) => { c.remove = (e.target as HTMLInputElement).checked } }), 'Remove them instead'))
        break
      case 'css': el.append(value('Style sheet', true)); break
      case 'redirect': el.append(value('Go to (a path, or a URL on this site; the query string is kept)'), h('div', { class: 'muted' }, 'The editor doesn’t redirect while you edit.')); break
    }
    // where it applies
    const here = pagePath()
    const scope = !c.pages?.length ? 'all' : c.pages.length === 1 && c.pages[0] === here ? 'here' : 'custom'
    const globs = h('input', { value: scope === 'custom' ? c.pages!.join(', ') : '', placeholder: '/pricing, /docs/*', oninput: (e: Event) => {
      c.pages = (e.target as HTMLInputElement).value.split(',').map((s) => s.trim()).filter(Boolean)
    } })
    const radio = (val: string, label: string, set: () => void) =>
      h('label', { class: 'radio' }, h('input', { type: 'radio', name: 'scope', checked: scope === val, onchange: () => { set(); render() } }), label)
    el.append(h('div', {}, h('label', {}, 'Applies on'),
      radio('all', flag!.pages.length ? `Every page of the ${flag!.kind} (${flag!.pages.join(', ')})` : 'Every page', () => { delete c.pages }),
      radio('here', `This page only (${here})`, () => { c.pages = [here] }),
      radio('custom', 'These pages:', () => { c.pages = c.pages?.length ? c.pages : [here] }),
      scope === 'custom' ? globs : null))
    el.append(h('div', { class: 'row' },
      h('button', { class: 'pri', onclick: () => {
        if (needsEl && !c.selector?.trim()) return
        const v = current()!
        if (f.index >= 0) v.changes[f.index] = c
        else v.changes.push(c)
        form = null
        dirty = true
        status = ['', '']
        preview()
        render()
      } }, f.index >= 0 ? 'Update the change' : 'Add the change'),
      h('button', { onclick: () => { form = null; render() } }, 'Cancel')))
    recount()
    return el
  }

  /** Starting values from the picked element: its text, its link. */
  const prefill = (c: FlagChange, el?: Element) => {
    if (!el) return
    if (c.type === 'text') c.value = short(el.textContent ?? '', 2000)
    if (c.type === 'html') c.value = el.innerHTML.slice(0, 20_000)
    if (c.type === 'attr' && !c.name) {
      c.name = el.hasAttribute('href') ? 'href' : el.hasAttribute('src') ? 'src' : 'title'
      c.value = el.getAttribute(c.name) ?? ''
    }
  }

  // ------------------------------------------------------------ the picker
  const inside = (t: EventTarget | null) => t === host || (t instanceof Node && host.contains(t))
  const show = (el: Element | null) => {
    hover = el
    if (!el) { box.style.display = tag.style.display = 'none'; return }
    const r = el.getBoundingClientRect()
    Object.assign(box.style, { display: 'block', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` })
    tag.textContent = `${el.tagName.toLowerCase()}  ${selector(el)}`
    Object.assign(tag.style, { display: 'block', left: `${Math.max(4, r.left)}px`, top: `${r.top > 24 ? r.top - 22 : r.bottom + 4}px` })
  }
  const onMove = (e: MouseEvent) => {
    if (!picking) return
    const el = document.elementFromPoint(e.clientX, e.clientY)
    if (el && !inside(el)) show(el)
  }
  const choose = (el: Element) => {
    pick(false)
    const c: FlagChange = { id: uid(), type: 'text', selector: selector(el) }
    // a sensible first change: links and images get their attribute, the rest their text
    if (el.tagName === 'A' || el.tagName === 'IMG') c.type = 'attr'
    prefill(c, el)
    form = { change: c, index: -1, el }
    render()
  }
  const onClick = (e: MouseEvent) => {
    if (!picking || inside(e.target)) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (hover) choose(hover)
  }
  const block = (e: Event) => { if (picking && !inside(e.target)) { e.preventDefault(); e.stopImmediatePropagation() } }
  const onKey = (e: KeyboardEvent) => {
    if (!picking) return
    if (e.key === 'Escape') { pick(false); render() }
    else if (e.key === 'ArrowUp' && hover?.parentElement && hover.parentElement !== document.documentElement) show(hover.parentElement)
    else if (e.key === 'ArrowDown' && hover?.firstElementChild) show(hover.firstElementChild)
    else if (e.key === 'Enter' && hover) choose(hover)
    else return
    e.preventDefault()
    e.stopImmediatePropagation()
  }
  const pick = (on: boolean) => {
    picking = on
    if (!on) show(null)
    document.documentElement.style.cursor = on ? 'crosshair' : ''
    if (on) render()
  }
  const listeners: Array<[EventTarget, string, EventListener]> = [
    [document, 'mousemove', onMove as EventListener], [document, 'click', onClick as EventListener],
    [document, 'mousedown', block], [document, 'mouseup', block], [document, 'pointerdown', block], [document, 'submit', block],
    [document, 'keydown', onKey as EventListener],
  ]
  for (const [t, n, f] of listeners) t.addEventListener(n, f, true)
  const onScroll = () => { if (picking && hover) show(hover) }
  window.addEventListener('scroll', onScroll, true)
  // single-page apps move between pages: preview the changes of the new one
  const onPage = (e: { t: string }) => { if (e.t === 'pageview') { preview(); render() } }
  cl.subs.push(onPage)

  render()
  api('GET', '/editor/flag')
    .then((r: { flag: EditorFlag; preview: PublicFlag }) => {
      flag = r.flag
      pub = r.preview
      variant = flag.kind === 'flag' ? 'on' : flag.variants[1]?.key ?? flag.variants[0].key
      preview()
      render()
      // the attribute names, for the dashboard's rule builder (never their values); again once the page sent requests
      const send = () => { const names = attributes(visitor()).map(([n]) => n); if (names.length) api('POST', '/editor/attributes', { names }).catch(() => {}) }
      send()
      setTimeout(send, 10_000)
    })
    .catch((e: Error) => { status = ['err', e.message]; render() })

  return () => {
    applier.stop()
    for (const [t, n, f] of listeners) t.removeEventListener(n, f, true)
    window.removeEventListener('scroll', onScroll, true)
    cl.subs = cl.subs.filter((f) => f !== onPage)
    host.remove()
  }
}

const g = (globalThis as G).__wgo
const cl = g?.client
let token: string | null = null
try { token = sessionStorage.getItem('wgo:editor') } catch { /* disabled */ }
if (g && cl && token && !g.ed) {
  g.ed = true
  const go = () => { try { start(cl, token!) } catch (e) { console.warn('[wgo editor] failed to start', e) } }
  if (document.body) go()
  else document.addEventListener('DOMContentLoaded', go, { once: true })
}
