import { actionGeneric, httpActionGeneric, internalActionGeneric, internalMutationGeneric, mutationGeneric } from 'convex/server'
import { v } from 'convex/values'
import { describe, expect, it, vi } from 'vitest'
import { currentWgoContext, wgoTelemetry } from '../src'
import { withWgo, wgoArgs } from '../src/convex/client'
import { type WgoCtxInfo, wgoConvex } from '../src/convex'
import { attrs, captureFetch } from './helpers'

const TRACE = 'abcdef0123456789'.repeat(2)
const PARENT = '1122334455667788'
const TP = `00-${TRACE}-${PARENT}-01`

// builders that hand the definition back, so the tests can call the handler
const id = (d: any) => d
function setup() {
  const cap = captureFetch()
  const wgo = wgoConvex({ writeKey: 'k', endpoint: 'https://wgo.test', serviceName: 'convex', fetch: cap.f, batchDelayMs: 5 })
  return { cap, wgo }
}
const ctx = (sub?: string) => ({ auth: { getUserIdentity: async () => (sub ? { subject: sub } : null) }, scheduler: { runAfter: vi.fn() } })
const call = (def: any, c: any, args: any) => (typeof def === 'function' ? def(c, args) : def.handler(c, args))

describe('wgoConvex action', () => {
  it('joins the incoming trace, takes the user from auth, ignores a client-sent user, strips wgo, exposes ctx.wgo', async () => {
    const { cap, wgo } = setup()
    let seen: any, seenCtx: any, inner: any
    const def: any = wgo.action(id)({
      name: 'chat.send',
      args: { prompt: v.string() },
      handler: async (c: any, args: any) => { seen = args; seenCtx = c.wgo; inner = currentWgoContext(); return 'ok' },
    })
    expect(def.name).toBeUndefined()
    expect(Object.keys(def.args)).toEqual(['prompt', 'wgo'])
    const res = await call(def, ctx('user_auth'), { prompt: 'hi', wgo: { traceparent: TP, user: 'spoofed', session: 'sess_1' } })
    expect(res).toBe('ok')
    expect(seen).toEqual({ prompt: 'hi' })
    const spans = cap.spans()
    expect(spans).toHaveLength(1)
    const s = spans[0]
    expect(s.name).toBe('convex.action chat.send')
    expect(s.kind).toBe(2)
    expect(s.traceId).toBe(TRACE)
    expect(s.parentSpanId).toBe(PARENT)
    expect(attrs(s)).toMatchObject({ 'enduser.id': 'user_auth', 'session.id': 'sess_1' })
    expect(seenCtx.user).toBe('user_auth')
    expect(seenCtx.session).toBe('sess_1')
    expect(seenCtx.traceparent).toBe(`00-${TRACE}-${s.spanId}-01`)
    expect(inner).toMatchObject({ traceId: TRACE, spanId: s.spanId, user: 'user_auth' })
  })

  it('starts a new trace without an incoming traceparent (or a malformed one)', async () => {
    const { cap, wgo } = setup()
    const def: any = wgo.action(id)(async () => 1)
    await call(def, ctx(), { wgo: { traceparent: 'nonsense' } })
    await call(def, ctx(), undefined)
    const [a, b] = cap.spans()
    expect(a.name).toBe('convex.action action')
    expect(a.parentSpanId).toBeUndefined()
    expect(a.traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(a.traceId).not.toBe(b.traceId)
  })

  it('nests AI SDK spans under the root, and flushes before returning', async () => {
    const { cap, wgo } = setup()
    const def: any = wgo.action(id)({ args: {}, handler: async (c: any) => { const sp = wgo.telemetry.startSpan('inner'); sp.end(); return c.wgo.traceparent } })
    await call(def, ctx('u'), { wgo: { traceparent: TP } })
    const spans = cap.spans() // available right after the call: flush ran
    const root = spans.find((s) => s.name.startsWith('convex.action'))!
    expect(spans.find((s) => s.name === 'inner')!.parentSpanId).toBe(root.spanId)
  })

  it('records the error, rethrows and still flushes when the handler throws', async () => {
    const { cap, wgo } = setup()
    const def: any = wgo.action(id)({ handler: async () => { throw new RangeError('nope') } })
    await expect(call(def, ctx('u'), {})).rejects.toThrow('nope')
    const [s] = cap.spans()
    expect(s.status).toMatchObject({ code: 2, message: 'nope' })
    expect(attrs(s)['error.type']).toBe('RangeError')
    expect(s.events![0].name).toBe('exception')
  })

  it('accepts a bare handler and leaves undefined args undefined', async () => {
    const { wgo } = setup()
    const bare: any = wgo.action(id)(async (_c: any, a: any) => a)
    expect(typeof bare).toBe('function')
    expect(await call(bare, ctx(), { x: 1, wgo: { user: 'z' } })).toEqual({ x: 1 })
    const obj: any = wgo.action(id)({ handler: async () => 1 })
    expect('args' in obj).toBe(false)
  })

  it('adds wgo to v.object args', () => {
    const { wgo } = setup()
    const d: any = wgo.action(id)({ args: v.object({ a: v.string() }), handler: async () => 1 })
    expect(Object.keys(d.args.fields)).toEqual(['a', 'wgo'])
  })

  it('works when auth fails or is missing', async () => {
    const { wgo } = setup()
    const def: any = wgo.action(id)(async (c: any) => c.wgo.user)
    expect(await call(def, { auth: { getUserIdentity: async () => { throw new Error('x') } } }, {})).toBeUndefined()
    expect(await call(def, {}, {})).toBeUndefined()
  })
})

describe('wgoConvex internalAction', () => {
  it('trusts the forwarded user and session, falls back to auth', async () => {
    const { cap, wgo } = setup()
    const def: any = wgo.internalAction(id)({ args: { n: v.number() }, handler: async (c: any) => c.wgo })
    const info = await call(def, ctx(), { n: 1, wgo: { traceparent: TP, user: 'fwd_user', session: 'fwd_sess' } })
    expect(info).toMatchObject({ user: 'fwd_user', session: 'fwd_sess' })
    expect(attrs(cap.spans()[0])).toMatchObject({ 'enduser.id': 'fwd_user', 'session.id': 'fwd_sess' })
    expect(cap.spans()[0].traceId).toBe(TRACE)
    const info2 = await call(def, ctx('auth_user'), { n: 1 })
    expect(info2.user).toBe('auth_user')
  })

  it('ctx.wgo can be forwarded through the scheduler', async () => {
    const { cap, wgo } = setup()
    const c = ctx('u1')
    const def: any = wgo.action(id)({ handler: async (cx: any) => { await cx.scheduler.runAfter(0, 'internal.chat.generate', { wgo: cx.wgo }) } })
    await call(def, c, { wgo: { traceparent: TP, session: 's' } })
    const sent = c.scheduler.runAfter.mock.calls[0][2].wgo as WgoCtxInfo
    expect(sent.user).toBe('u1')
    expect(sent.traceparent).toBe(`00-${TRACE}-${cap.spans()[0].spanId}-01`)
    // the scheduled internal action continues the same trace under the first action's span
    const gen: any = wgo.internalAction(id)({ handler: async () => 1 })
    await call(gen, ctx(), { wgo: sent })
    const [first, second] = cap.spans()
    expect(second.traceId).toBe(TRACE)
    expect(second.parentSpanId).toBe(first.spanId)
    expect(attrs(second)['enduser.id']).toBe('u1')
  })
})

describe('wgoConvex mutations', () => {
  it('do not fetch, and expose the incoming traceparent unchanged', async () => {
    const { cap, wgo } = setup()
    const def: any = wgo.mutation(id)({ args: { a: v.string() }, handler: async (c: any, args: any) => ({ info: c.wgo, args }) })
    const out = await call(def, ctx('auth_u'), { a: 'x', wgo: { traceparent: TP, user: 'spoof', session: 's9' } })
    expect(out.args).toEqual({ a: 'x' })
    expect(out.info).toEqual({ traceparent: TP, user: 'auth_u', session: 's9' })
    const internal: any = wgo.internalMutation(id)(async (c: any) => c.wgo)
    expect(await call(internal, ctx(), { wgo: { traceparent: TP, user: 'fwd' } })).toMatchObject({ traceparent: TP, user: 'fwd' })
    await wgo.flush()
    expect(cap.calls).toHaveLength(0)
  })
})

describe('wgoConvex httpAction', () => {
  it('uses the request traceparent header and names the span after method and path', async () => {
    const { cap, wgo } = setup()
    const h: any = wgo.httpAction(id)(async (c: any) => new Response(JSON.stringify(c.wgo), { status: 200 }))
    const res: Response = await h(ctx('hu'), new Request('https://x.convex.site/api/chat?q=1', { method: 'POST', headers: { traceparent: TP } }))
    expect(res.status).toBe(200)
    const [s] = cap.spans()
    expect(s.name).toBe('convex.http POST /api/chat')
    expect(s).toMatchObject({ traceId: TRACE, parentSpanId: PARENT, kind: 2 })
    expect(attrs(s)).toMatchObject({ 'enduser.id': 'hu', 'http.response.status_code': 200 })
  })
  it('marks 5xx and throws as errors', async () => {
    const { cap, wgo } = setup()
    const h: any = wgo.httpAction(id)(async () => new Response('x', { status: 503 }))
    await h(ctx(), new Request('https://x.convex.site/a'))
    const t: any = wgo.httpAction(id)(async () => { throw new Error('bad') })
    await expect(t(ctx(), new Request('https://x.convex.site/b'))).rejects.toThrow('bad')
    expect(cap.spans().map((s) => s.status?.code)).toEqual([2, 2])
  })
})

describe('wgoConvex options', () => {
  it('calls register with the integration', () => {
    const register = vi.fn()
    const wgo = wgoConvex({ writeKey: 'k', endpoint: 'https://x', register })
    expect(register).toHaveBeenCalledWith(wgo.telemetry)
  })
})

describe('typing with real Convex builders', () => {
  it('compiles with generated-style builders and types ctx.wgo and args', () => {
    const wgo = wgoConvex({ writeKey: 'k', endpoint: 'https://x' })
    const tracedAction = wgo.action(actionGeneric)
    const tracedInternal = wgo.internalAction(internalActionGeneric)
    const tracedMutation = wgo.mutation(mutationGeneric)
    const tracedInternalMutation = wgo.internalMutation(internalMutationGeneric)
    const tracedHttp = wgo.httpAction(httpActionGeneric)
    const a = tracedAction({ args: { prompt: v.string() }, handler: async (ctx, args) => { const t: string | undefined = ctx.wgo.traceparent; const p: string = args.prompt; void ctx.scheduler; return [t, p] } })
    tracedInternal({ args: { n: v.number() }, handler: async (ctx, args) => { const n: number = args.n; return ctx.wgo.user ?? n } })
    tracedMutation({ args: {}, handler: async (ctx) => ctx.wgo.session })
    tracedInternalMutation(async (ctx) => ctx.wgo)
    tracedHttp(async (ctx, req) => new Response(ctx.wgo.traceparent + req.url))
    expect(a).toBeDefined()
  })
})

describe('client withWgo', () => {
  const g = globalThis as any
  it('adds the traceparent from the WGO global and omits wgo without one', async () => {
    const fn = vi.fn(async (a: any) => a)
    g.WGO = { traceparent: () => TP }
    try {
      expect(await withWgo(fn)({ prompt: 'x' })).toEqual({ prompt: 'x', wgo: { traceparent: TP } })
      expect(await (withWgo(fn) as any)()).toEqual({ wgo: { traceparent: TP } })
      g.WGO = { traceparent: () => null }
      expect(await withWgo(fn)({ prompt: 'x' })).toEqual({ prompt: 'x' })
      delete g.WGO
      expect(await withWgo(fn)({ prompt: 'x' })).toEqual({ prompt: 'x' })
    } finally { delete g.WGO }
  })
  it('takes an explicit traceparent function, passes extra args and keeps withOptimisticUpdate', async () => {
    const fn: any = vi.fn(async (a: any, opts?: any) => [a, opts])
    fn.withOptimisticUpdate = vi.fn(() => fn)
    const w: any = withWgo(fn, { traceparent: () => TP })
    expect(await w({ a: 1 }, 'extra')).toEqual([{ a: 1, wgo: { traceparent: TP } }, 'extra'])
    expect(w.withOptimisticUpdate(() => undefined)).toBeTypeOf('function')
    expect(wgoArgs({ traceparent: () => TP })).toEqual({ wgo: { traceparent: TP } })
  })
})

describe('telemetry integration is independent of Convex', () => {
  it('startSpan nests under a parent and exports', async () => {
    const cap = captureFetch()
    const t = wgoTelemetry({ writeKey: 'k', endpoint: 'https://x', fetch: cap.f })
    const p = t.startSpan('p', { kind: 'server' })
    const c = t.startSpan('c', { parent: p.context })
    c.end(); p.end(); await t.flush()
    const [cs, ps] = cap.spans()
    expect(cs.parentSpanId).toBe(ps.spanId)
  })
})
