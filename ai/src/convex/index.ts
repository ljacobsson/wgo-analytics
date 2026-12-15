import { type Infer, type ObjectType, type PropertyValidators, type Validator, v } from 'convex/values'
import type { ActionBuilder, GenericActionCtx, GenericDataModel, GenericMutationCtx, MutationBuilder, HttpActionBuilder } from 'convex/server'
import { type WgoContext, formatTraceparent, newTraceId, parseTraceparent, runWithWgoContext } from '../context'
import { type WgoOptions, type WgoTelemetry, wgoTelemetry } from '../telemetry'

export interface WgoConvexOptions extends WgoOptions {
  /** Called with the integration, e.g. the AI SDK's `registerTelemetry`: `wgoConvex({ ..., register: registerTelemetry })` */
  register?: (telemetry: WgoTelemetry) => void
}

/** What `ctx.wgo` holds in wrapped functions: pass it on as the `wgo` argument when scheduling or calling other functions. */
export interface WgoCtxInfo {
  /** W3C traceparent of the current span (actions) or the incoming one (mutations) */
  traceparent?: string
  user?: string
  session?: string
}

/** The `wgo` argument the wrappers add to a function's args */
export const wgoArg = v.optional(v.object({ traceparent: v.optional(v.string()), user: v.optional(v.string()), session: v.optional(v.string()) }))

type Def = ((ctx: any, args: any) => any) | { args?: any; returns?: any; handler: (ctx: any, args: any) => any; name?: string; [k: string]: any }

type DataModelOf<B> = B extends ActionBuilder<infer DM, any> ? DM : B extends MutationBuilder<infer DM, any> ? DM : GenericDataModel

/** The definition forms a wrapper accepts: `args` as a record of validators or `v.object`, or none; or a bare handler. */
export interface WgoDefine<Ctx, Result> {
  <A extends PropertyValidators>(def: { name?: string; args: A; returns?: any; handler: (ctx: Ctx & { wgo: WgoCtxInfo }, args: ObjectType<A>) => any }): Result
  <A extends Validator<any, any, any>>(def: { name?: string; args: A; returns?: any; handler: (ctx: Ctx & { wgo: WgoCtxInfo }, args: Infer<A>) => any }): Result
  (def: { name?: string; args?: undefined; returns?: any; handler: (ctx: Ctx & { wgo: WgoCtxInfo }, args: any) => any }): Result
  (handler: (ctx: Ctx & { wgo: WgoCtxInfo }, args: any) => any): Result
}

export interface WgoConvex {
  /** the AI SDK telemetry integration: `registerTelemetry(wgo.telemetry)` at module scope */
  telemetry: WgoTelemetry
  /** waits for queued spans to be sent (the wrapped actions already do this) */
  flush(): Promise<void>
  /** wraps Convex's `action` (public); the user comes from the auth identity only */
  action<B extends ActionBuilder<any, any>>(builder: B): WgoDefine<GenericActionCtx<DataModelOf<B>>, ReturnType<B>>
  /** wraps `internalAction`; trusts the `wgo.user` and `wgo.session` your own code forwarded */
  internalAction<B extends ActionBuilder<any, any>>(builder: B): WgoDefine<GenericActionCtx<DataModelOf<B>>, ReturnType<B>>
  /** wraps `mutation`: adds `ctx.wgo` for forwarding, no spans (mutations cannot fetch) */
  mutation<B extends MutationBuilder<any, any>>(builder: B): WgoDefine<GenericMutationCtx<DataModelOf<B>>, ReturnType<B>>
  /** wraps `internalMutation` */
  internalMutation<B extends MutationBuilder<any, any>>(builder: B): WgoDefine<GenericMutationCtx<DataModelOf<B>>, ReturnType<B>>
  /** wraps `httpAction`; the trace joins the request's `traceparent` header */
  httpAction<B extends HttpActionBuilder>(builder: B): (handler: (ctx: GenericActionCtx<GenericDataModel> & { wgo: WgoCtxInfo }, request: Request) => Promise<Response>) => ReturnType<B>
}

interface Incoming { traceparent?: string; user?: string; session?: string }

/** Adds the `wgo` argument to the definition's args; leaves undefined args undefined (Convex then accepts any args). */
function withArg(args: any): any {
  if (args === undefined || args === null) return args
  if (typeof args === 'object' && args.kind === 'object' && args.fields) return v.object({ ...args.fields, wgo: wgoArg })
  if (typeof args === 'object' && !('isConvexValidator' in args)) return { ...args, wgo: wgoArg }
  return args // a union or other validator: left alone
}

function split(raw: any): { args: any; wgo: Incoming } {
  if (raw && typeof raw === 'object' && 'wgo' in raw) {
    const { wgo, ...rest } = raw
    return { args: rest, wgo: wgo && typeof wgo === 'object' ? wgo : {} }
  }
  return { args: raw, wgo: {} }
}

async function subject(ctx: any): Promise<string | undefined> {
  try { return (await ctx?.auth?.getUserIdentity?.())?.subject || undefined } catch { return undefined }
}

const str = (x: unknown): string | undefined => (typeof x === 'string' && x ? x : undefined)

export function wgoConvex(options: WgoConvexOptions = {}): WgoConvex {
  const { register, ...rest } = options
  const telemetry = wgoTelemetry(rest)
  if (register) { try { register(telemetry) } catch (e) { console.warn('[wgo-ai] register failed', e) } }

  const define = (builder: (d: any) => any, def: Def, wrap: (handler: (ctx: any, args: any) => any, name: string | undefined) => (ctx: any, raw: any) => any): any => {
    if (typeof def === 'function') return builder(wrap(def, undefined))
    const { name, handler, args, ...others } = def
    const out: Record<string, unknown> = { ...others, handler: wrap(handler, name) }
    const a = withArg(args)
    if (a !== undefined) out.args = a
    return builder(out)
  }

  const action = (internal: boolean) => (builder: any) => (def: Def) =>
    define(builder, def, (handler, name) => async (ctx, raw) => {
      const { args, wgo: inc } = split(raw)
      const tp = parseTraceparent(inc.traceparent)
      const sub = await subject(ctx)
      const user = internal ? str(inc.user) ?? sub : sub
      const session = str(inc.session)
      const span = telemetry.startSpan(`convex.action ${name ?? 'action'}`, {
        kind: 'server',
        parent: { traceId: tp?.traceId ?? newTraceId(), spanId: tp?.spanId as string, user, session },
        attributes: { 'convex.function.type': internal ? 'internalAction' : 'action' },
      })
      const info: WgoCtxInfo = { traceparent: span.traceparent, user, session }
      try {
        return await runWithWgoContext(span.context, () => handler({ ...ctx, wgo: info }, args))
      } catch (e) {
        span.recordError(e)
        throw e
      } finally {
        span.end()
        await telemetry.flush()
      }
    })

  const mutation = (internal: boolean) => (builder: any) => (def: Def) =>
    define(builder, def, (handler) => async (ctx, raw) => {
      const { args, wgo: inc } = split(raw)
      const sub = await subject(ctx)
      const info: WgoCtxInfo = { traceparent: parseTraceparent(inc.traceparent) ? inc.traceparent : undefined, user: internal ? str(inc.user) ?? sub : sub, session: str(inc.session) }
      return handler({ ...ctx, wgo: info }, args)
    })

  return {
    telemetry,
    flush: () => telemetry.flush(),
    action: action(false) as unknown as WgoConvex['action'],
    internalAction: action(true) as unknown as WgoConvex['internalAction'],
    mutation: mutation(false) as unknown as WgoConvex['mutation'],
    internalMutation: mutation(true) as unknown as WgoConvex['internalMutation'],
    httpAction: ((builder: any) => (handler: (ctx: any, req: Request) => Promise<Response>) =>
      builder(async (ctx: any, request: Request) => {
        const tp = parseTraceparent(request.headers?.get?.('traceparent'))
        const user = await subject(ctx)
        let path = ''
        try { path = new URL(request.url).pathname } catch { /* relative or malformed */ }
        const span = telemetry.startSpan(`convex.http ${request.method} ${path}`, {
          kind: 'server',
          parent: { traceId: tp?.traceId ?? newTraceId(), spanId: tp?.spanId as string, user },
          attributes: { 'http.request.method': request.method, 'url.path': path },
        })
        const info: WgoCtxInfo = { traceparent: span.traceparent, user }
        try {
          const res = await runWithWgoContext(span.context, () => handler({ ...ctx, wgo: info }, request))
          const status = (res as Response | undefined)?.status
          if (typeof status === 'number') {
            span.setAttribute('http.response.status_code', status)
            if (status >= 500) span.recordError(new Error(`HTTP ${status}`))
          }
          return res
        } catch (e) {
          span.recordError(e)
          throw e
        } finally {
          span.end()
          await telemetry.flush()
        }
      })) as unknown as WgoConvex['httpAction'],
  }
}

export type { WgoContext }
export { formatTraceparent }
