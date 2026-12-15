export interface WithWgoOptions {
  /** Where the traceparent comes from. Default: the WGO script tag's `WGO.traceparent()`. With the npm package: `{ traceparent }` from 'wgo-sdk'. */
  traceparent?: () => string | null | undefined
}

type G = { WGO?: { traceparent?: () => string | null }; wgo?: { traceparent?: () => string | null } }
const fromGlobal = (): string | null | undefined => {
  const g = globalThis as G
  try { return (g.WGO?.traceparent ?? g.wgo?.traceparent)?.() } catch { return null }
}

/** `{ wgo: { traceparent } }` for the call being made now, or `{}` when WGO has no trace to offer. */
export function wgoArgs(options: WithWgoOptions = {}): { wgo?: { traceparent: string } } {
  let tp: string | null | undefined
  try { tp = (options.traceparent ?? fromGlobal)() } catch { tp = null }
  return tp ? { wgo: { traceparent: tp } } : {}
}

/**
 * Wraps a Convex function reference call so it carries the browser's trace: the click or page that started the call.
 *
 *   const send = withWgo(useAction(api.chat.send))
 *   send({ prompt })
 *
 * Works with the return values of useAction/useMutation, and with `(args) => client.action(api.x.y, args)`.
 * The Convex function must be wrapped by `wgoConvex` (it accepts the extra `wgo` argument).
 */
export function withWgo<F extends (args: any, ...rest: any[]) => any>(fn: F, options: WithWgoOptions = {}): F {
  const wrapped = ((args?: Record<string, unknown>, ...rest: unknown[]) => fn({ ...args, ...wgoArgs(options) }, ...rest)) as F
  const opt = (fn as unknown as { withOptimisticUpdate?: (...a: unknown[]) => F }).withOptimisticUpdate
  if (typeof opt === 'function') (wrapped as unknown as Record<string, unknown>).withOptimisticUpdate = (...a: unknown[]) => withWgo(opt.apply(fn, a), options)
  return wrapped
}
