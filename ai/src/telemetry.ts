import { type WgoContext, currentWgoContext, formatTraceparent, newSpanId, newTraceId, runWithWgoContext } from './context'
import { costUsd, fitJson, fitValue, providerName, toMessages, toOutputMessages, toSystemInstructions, truncate } from './content'
import { type AttrValue, Exporter, type SpanData } from './otlp'

export interface WgoOptions {
  /** the project's write key. Default: `process.env.WGO_WRITE_KEY` */
  writeKey?: string
  /** base URL of the WGO backend; spans go to `${endpoint}/v1/traces`. Default: `process.env.WGO_ENDPOINT` */
  endpoint?: string
  /** `service.name` of the spans. Default: `process.env.WGO_SERVICE_NAME ?? 'ai-app'` */
  serviceName?: string
  /** record prompts, tool arguments (default true). The AI SDK's per-call `telemetry.recordInputs` is respected too. */
  recordInputs?: boolean
  /** record responses and tool results (default true). The AI SDK's per-call `telemetry.recordOutputs` is respected too. */
  recordOutputs?: boolean
  /** longest content attribute in characters (default 16000); longer ones are cut with a marker */
  maxContentChars?: number
  /** replaces the global fetch */
  fetch?: typeof fetch
  /** called with export errors. Default: console.warn, once. */
  onError?: (error: unknown) => void
  /** longest wait of flush(), in ms (default 3000) */
  flushTimeoutMs?: number
  /** how long spans are batched before they are sent, in ms (default 250) */
  batchDelayMs?: number
  /** largest request body in bytes (default 500000) */
  maxBodyBytes?: number
}

export interface WgoSpan {
  traceId: string
  spanId: string
  /** W3C `traceparent` value of this span, to forward to other services */
  traceparent: string
  /** the context to run code in so AI SDK spans nest under this span */
  context: WgoContext
  setAttribute(key: string, value: AttrValue): void
  recordError(error: unknown): void
  /** ends the span and queues it for export; later calls do nothing */
  end(): void
}

export interface StartSpanOptions {
  /** default: the integration's bound context, else the current WGO context, else a new trace */
  parent?: Pick<WgoContext, 'traceId' | 'spanId'> & Partial<WgoContext>
  /** default 'internal' */
  kind?: 'internal' | 'server' | 'client'
  attributes?: Record<string, AttrValue>
}

type Handler = (event: any) => void
/** An AI SDK 7 `Telemetry` integration (pass to `telemetry.integrations` or `registerTelemetry`) plus WGO helpers. */
export interface WgoTelemetry {
  onStart: Handler
  onLanguageModelCallStart: Handler
  onLanguageModelCallEnd: Handler
  onToolExecutionStart: Handler
  onToolExecutionEnd: Handler
  onStepError: Handler
  onObjectStepStart: Handler
  onObjectStepEnd: Handler
  onEnd: Handler
  onAbort: Handler
  onError: Handler
  executeLanguageModelCall: <T>(options: any) => PromiseLike<T>
  executeTool: <T>(options: any) => PromiseLike<T>
  /** true when a write key and endpoint are set; otherwise the integration records nothing */
  readonly enabled: boolean
  /** sends queued spans and waits for them (at most `flushTimeoutMs`). Never throws. */
  flush(): Promise<void>
  /** flushes; the integration then does nothing */
  shutdown(): Promise<void>
  /** An integration bound to `ctx`, for runtimes without AsyncLocalStorage: `telemetry: { integrations: [wgo.with(ctx)] }` */
  with(ctx: WgoContext): WgoTelemetry
  /** Starts a span of your own (for example a request handler); nest AI SDK calls under it with `span.context`. */
  startSpan(name: string, options?: StartSpanOptions): WgoSpan
}

interface Live { d: SpanData; ended: boolean }
interface Call { traceId: string; root?: Live; chat?: Live; tools: Map<string, Live>; ctx?: WgoContext; promptSystem?: unknown; promptMessages?: unknown }

const env = (k: string): string | undefined => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[k] || undefined
const SERVER = 2
const CLIENT = 3
const KINDS = { internal: 1, server: SERVER, client: CLIENT } as const

const errType = (e: unknown): string => (e instanceof Error ? e.name || e.constructor?.name || 'Error' : typeof e === 'object' && e && 'name' in e ? String((e as { name: unknown }).name) : 'Error')
const errMessage = (e: unknown): string => (e instanceof Error ? e.message : typeof e === 'string' ? e : (() => { try { return JSON.stringify(e) ?? String(e) } catch { return String(e) } })())

interface Core {
  enabled: boolean
  opts: Required<Pick<WgoOptions, 'maxContentChars'>> & WgoOptions
  exporter?: Exporter
  calls: Map<string, Call>
  fail: (e: unknown) => void
}

function startLive(core: Core, name: string, kind: number, traceId: string, parent: string | undefined, ctx: { user?: string; session?: string } | undefined, start: number, attributes: Record<string, AttrValue> = {}): Live {
  const attrs: Record<string, AttrValue> = { ...attributes }
  if (ctx?.user) attrs['enduser.id'] = ctx.user
  if (ctx?.session) attrs['session.id'] = ctx.session
  return { ended: false, d: { traceId, spanId: newSpanId(), parentSpanId: parent, name, kind, start, end: start, attributes: attrs, events: [] } }
}

function fail(live: Live, error: unknown, time: number): void {
  const message = errMessage(error)
  live.d.status = { code: 2, message }
  live.d.attributes['error.type'] = errType(error)
  live.d.events.push({ name: 'exception', time, attributes: { 'exception.type': errType(error), 'exception.message': message, ...(error instanceof Error && error.stack ? { 'exception.stacktrace': error.stack } : {}) } })
}

function finish(core: Core, live: Live | undefined, time: number): void {
  if (!live || live.ended) return
  live.ended = true
  live.d.end = time
  if (core.enabled) core.exporter?.add(live.d)
}

function usageAttrs(u: any): Record<string, AttrValue> {
  if (!u) return {}
  return {
    'gen_ai.usage.input_tokens': u.inputTokens,
    'gen_ai.usage.output_tokens': u.outputTokens,
    'gen_ai.usage.cache_read.input_tokens': u.inputTokenDetails?.cacheReadTokens,
    'gen_ai.usage.cache_creation.input_tokens': u.inputTokenDetails?.cacheWriteTokens,
  }
}

function build(core: Core, fixed?: WgoContext): WgoTelemetry {
  const { opts } = core
  const max = opts.maxContentChars
  const ts = (e: any): number => (typeof e?.timestamp === 'number' ? e.timestamp : Date.now())
  const inputs = (e: any): boolean => opts.recordInputs !== false && e?.recordInputs !== false
  const outputs = (e: any): boolean => opts.recordOutputs !== false && e?.recordOutputs !== false
  const guard = (fn: Handler): Handler => (e) => { try { fn(e) } catch (err) { core.fail(err) } }
  const base = (): WgoContext | undefined => fixed ?? currentWgoContext()

  const callOf = (e: any): Call => {
    let c = core.calls.get(e.callId)
    if (!c) {
      const ctx = base()
      c = { traceId: ctx?.traceId ?? newTraceId(), ctx, tools: new Map() }
      core.calls.set(e.callId, c)
    }
    return c
  }
  const parentId = (c: Call): string | undefined => c.root?.d.spanId ?? c.ctx?.spanId
  const closeAll = (c: Call, time: number, error?: unknown, callId?: string): void => {
    for (const t of c.tools.values()) { if (error !== undefined) fail(t, error, time); finish(core, t, time) }
    if (error !== undefined && c.chat && !c.chat.ended) fail(c.chat, error, time)
    finish(core, c.chat, time)
    if (error !== undefined && c.root && !c.root.ended) fail(c.root, error, time)
    finish(core, c.root, time)
    if (callId) core.calls.delete(callId)
  }

  const chatStart = (e: any, c: Call, system: unknown, messages: unknown, tools?: unknown): void => {
    const d: Record<string, AttrValue> = {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': providerName(e.provider),
      'gen_ai.request.model': e.modelId,
      'gen_ai.request.temperature': e.temperature,
      'gen_ai.request.max_tokens': e.maxOutputTokens,
      'gen_ai.request.top_p': e.topP,
      'gen_ai.request.top_k': e.topK,
      'gen_ai.request.frequency_penalty': e.frequencyPenalty,
      'gen_ai.request.presence_penalty': e.presencePenalty,
      'gen_ai.request.seed': e.seed,
      'gen_ai.request.stop_sequences': e.stopSequences,
    }
    if (inputs(e)) {
      const sys = toSystemInstructions(system, messages)
      if (sys.length) d['gen_ai.system_instructions'] = fitJson(sys, max)
      const m = toMessages(messages)
      if (m.length) d['gen_ai.input.messages'] = fitJson(m, max)
      if (Array.isArray(tools) && tools.length) d['gen_ai.tool.definitions'] = fitJson(tools, max)
    }
    c.chat = startLive(core, `chat ${e.modelId}`, CLIENT, c.traceId, parentId(c), c.ctx, ts(e), d)
  }

  const chatEnd = (e: any, c: Call, extra: Record<string, AttrValue>): void => {
    const chat = c.chat
    if (!chat) return
    Object.assign(chat.d.attributes, {
      'gen_ai.response.model': e.modelId,
      'gen_ai.response.id': e.responseId ?? e.response?.id,
      'gen_ai.response.finish_reasons': e.finishReason ? [String(e.finishReason?.unified ?? e.finishReason)] : undefined,
      ...usageAttrs(e.usage),
      ...extra,
    })
    const cost = costUsd(e.providerMetadata, e.usage?.raw)
    if (cost !== undefined) chat.d.attributes['wgo.llm.cost_usd'] = cost
    finish(core, chat, ts(e))
    c.chat = undefined
  }

  const integration: WgoTelemetry = {
    get enabled() { return core.enabled },

    onStart: guard((e) => {
      const op = String(e.operationId ?? '')
      if (/rerank|speech|transcri/i.test(op)) return
      const ctx = base()
      const traceId = ctx?.traceId ?? newTraceId()
      const c: Call = { traceId, ctx, tools: new Map() }
      core.calls.set(e.callId, c)
      if (/embed/i.test(op)) {
        c.root = startLive(core, `embeddings ${e.modelId}`, CLIENT, traceId, ctx?.spanId, ctx, ts(e), {
          'gen_ai.operation.name': 'embeddings',
          'gen_ai.provider.name': providerName(e.provider),
          'gen_ai.request.model': e.modelId,
          'gen_ai.embeddings.dimension.count': e.dimensions,
        })
        return
      }
      c.promptSystem = e.system ?? e.instructions
      c.promptMessages = e.messages ?? e.prompt
      c.root = startLive(core, `invoke_agent ${e.functionId ?? e.modelId}`, 1, traceId, ctx?.spanId, ctx, ts(e), {
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.provider.name': providerName(e.provider),
        'gen_ai.request.model': e.modelId,
        'gen_ai.agent.name': e.functionId,
      })
      if (inputs(e)) {
        const m = toMessages(typeof c.promptMessages === 'string' ? [{ role: 'user', content: c.promptMessages }] : c.promptMessages)
        if (m.length) c.root.d.attributes['gen_ai.input.messages'] = fitJson(m, max)
      }
    }),

    onLanguageModelCallStart: guard((e) => {
      const c = callOf(e)
      chatStart(e, c, e.instructions, e.messages, e.tools)
    }),

    onLanguageModelCallEnd: guard((e) => {
      const c = callOf(e)
      const extra: Record<string, AttrValue> = {}
      const ttfc = e.performance?.timeToFirstOutputMs
      if (typeof ttfc === 'number') extra['gen_ai.client.operation.time_to_first_chunk'] = ttfc / 1000
      if (outputs(e)) extra['gen_ai.output.messages'] = fitJson(toOutputMessages(e.content, String(e.finishReason?.unified ?? e.finishReason ?? '')), max)
      chatEnd(e, c, extra)
    }),

    onObjectStepStart: guard((e) => {
      const c = callOf(e)
      chatStart(e, c, c.promptSystem, e.promptMessages ?? (typeof c.promptMessages === 'string' ? [{ role: 'user', content: c.promptMessages }] : c.promptMessages))
    }),

    onObjectStepEnd: guard((e) => {
      const c = callOf(e)
      const extra: Record<string, AttrValue> = {}
      if (typeof e.msToFirstChunk === 'number') extra['gen_ai.client.operation.time_to_first_chunk'] = e.msToFirstChunk / 1000
      if (outputs(e)) extra['gen_ai.output.messages'] = fitJson([{ role: 'assistant', parts: [{ type: 'text', content: e.objectText ?? '' }], finish_reason: String(e.finishReason?.unified ?? e.finishReason ?? '') }], max)
      chatEnd({ ...e, responseId: e.response?.id, modelId: e.response?.modelId ?? e.modelId }, c, extra)
    }),

    onToolExecutionStart: guard((e) => {
      const c = callOf(e)
      const call = e.toolCall ?? {}
      const d: Record<string, AttrValue> = {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': call.toolName,
        'gen_ai.tool.call.id': call.toolCallId,
        'gen_ai.tool.type': 'function',
      }
      if (inputs(e)) d['gen_ai.tool.call.arguments'] = fitValue(call.input, max)
      c.tools.set(call.toolCallId, startLive(core, `execute_tool ${call.toolName}`, 1, c.traceId, parentId(c), c.ctx, ts(e), d))
    }),

    onToolExecutionEnd: guard((e) => {
      const c = callOf(e)
      const call = e.toolCall ?? {}
      const live = c.tools.get(call.toolCallId)
      if (!live) return
      const out = e.toolOutput
      if (out?.type === 'tool-error') fail(live, out.error, ts(e))
      else if (outputs(e)) live.d.attributes['gen_ai.tool.call.result'] = fitValue(out?.output, max)
      finish(core, live, ts(e))
      c.tools.delete(call.toolCallId)
    }),

    onStepError: guard((e) => {
      const c = core.calls.get(e.callId)
      if (!c?.chat) return
      fail(c.chat, e.error, ts(e))
      finish(core, c.chat, ts(e))
      c.chat = undefined
    }),

    onEnd: guard((e) => {
      const c = core.calls.get(e.callId)
      if (!c) return
      const root = c.root
      if (root) {
        if ('embedding' in e) root.d.attributes['gen_ai.usage.input_tokens'] = e.usage?.tokens
        else {
          Object.assign(root.d.attributes, usageAttrs(e.usage), {
            'gen_ai.response.finish_reasons': e.finishReason ? [String(e.finishReason?.unified ?? e.finishReason)] : undefined,
            'gen_ai.response.model': e.response?.modelId ?? e.model?.modelId,
          })
          if (e.error !== undefined && e.error !== null) fail(root, e.error, ts(e)) // generateObject reports its failure here
          if (outputs(e)) {
            const out = typeof e.text === 'string' ? e.text : e.object !== undefined ? JSON.stringify(e.object) : undefined
            if (out !== undefined) root.d.attributes['gen_ai.output.messages'] = fitJson([{ role: 'assistant', parts: [{ type: 'text', content: out }], finish_reason: String(e.finishReason?.unified ?? e.finishReason ?? '') }], max)
          }
        }
      }
      closeAll(c, ts(e), undefined, e.callId)
    }),

    onAbort: guard((e) => {
      const c = core.calls.get(e.callId)
      if (!c) return
      if (c.root) c.root.d.attributes['wgo.aborted'] = true
      closeAll(c, ts(e), undefined, e.callId)
    }),

    onError: guard((e) => {
      const c = core.calls.get(e?.callId)
      if (!c) return
      closeAll(c, Date.now(), e.error ?? e, e.callId)
    }),

    executeLanguageModelCall<T>(o: any): PromiseLike<T> {
      const chat = core.calls.get(o.callId)?.chat
      const c = core.calls.get(o.callId)
      return chat && c ? runWithWgoContext({ traceId: c.traceId, spanId: chat.d.spanId, user: c.ctx?.user, session: c.ctx?.session }, o.execute) : o.execute()
    },

    executeTool<T>(o: any): PromiseLike<T> {
      const c = core.calls.get(o.callId)
      const live = c?.tools.get(o.toolCallId)
      return live && c ? runWithWgoContext({ traceId: c.traceId, spanId: live.d.spanId, user: c.ctx?.user, session: c.ctx?.session }, o.execute) : o.execute()
    },

    flush: async () => { await core.exporter?.flush() },
    async shutdown() { await core.exporter?.flush(); core.enabled = false },
    with: (ctx) => build(core, ctx),

    startSpan(name, o = {}) {
      const p = o.parent ?? base()
      const traceId = p?.traceId ?? newTraceId()
      const live = startLive(core, name, KINDS[o.kind ?? 'internal'], traceId, p?.spanId, p, Date.now(), o.attributes)
      const context: WgoContext = { traceId, spanId: live.d.spanId, user: p?.user, session: p?.session }
      return {
        traceId,
        spanId: live.d.spanId,
        traceparent: formatTraceparent(traceId, live.d.spanId),
        context,
        setAttribute: (k, v) => { live.d.attributes[k] = typeof v === 'string' ? truncate(v, max) : v },
        recordError: (err) => fail(live, err, Date.now()),
        end: () => finish(core, live, Date.now()),
      }
    },
  }
  return integration
}

/**
 * Creates the telemetry integration: AI SDK 7 lifecycle events become OpenTelemetry GenAI spans, sent to WGO as
 * OTLP/JSON over fetch. Without a write key and endpoint it records nothing (one warning).
 */
export function wgoTelemetry(options: WgoOptions = {}): WgoTelemetry {
  let warned = false
  const onError = options.onError ?? ((e: unknown) => {
    if (warned) return
    warned = true
    console.warn('[wgo-ai]', e instanceof Error ? e.message : e)
  })
  const fail = (e: unknown): void => { try { onError(e) } catch { /* never throw into the app */ } }
  const writeKey = options.writeKey ?? env('WGO_WRITE_KEY')
  const endpoint = (options.endpoint ?? env('WGO_ENDPOINT'))?.replace(/\/+$/, '')
  const f = options.fetch ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : undefined)
  const enabled = !!(writeKey && endpoint && f)
  if (!enabled) fail(new Error('wgo-ai: writeKey and endpoint are required (WGO_WRITE_KEY, WGO_ENDPOINT); telemetry is off'))
  const core: Core = {
    enabled,
    opts: { ...options, maxContentChars: options.maxContentChars ?? 16000 },
    calls: new Map(),
    fail,
    exporter: enabled
      ? new Exporter({
          url: `${endpoint}/v1/traces`,
          writeKey: writeKey!,
          serviceName: options.serviceName ?? env('WGO_SERVICE_NAME') ?? 'ai-app',
          fetch: f!,
          onError: fail,
          flushTimeoutMs: options.flushTimeoutMs ?? 3000,
          batchDelayMs: options.batchDelayMs ?? 250,
          maxBodyBytes: options.maxBodyBytes ?? 500_000,
        })
      : undefined,
  }
  return build(core)
}
