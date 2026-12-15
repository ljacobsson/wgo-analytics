import { generateText, streamText, embed, tool, registerTelemetry, isStepCount, type Telemetry } from 'ai'
import { MockEmbeddingModelV4, MockLanguageModelV4 } from 'ai/test'
import { writeFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { currentWgoContext, runWithWgoContext, wgoTelemetry, type WgoTelemetry } from '../src'
import { attrs, captureFetch, finish, toolModel, usage } from './helpers'

const FIXTURES = resolve(__dirname, '../../backend/test/fixtures/llm')
const save = (name: string, payload: unknown) => { mkdirSync(FIXTURES, { recursive: true }); writeFileSync(resolve(FIXTURES, name), JSON.stringify(payload, null, 2) + '\n') }

const weather = tool({
  description: 'Weather for a city',
  inputSchema: z.object({ city: z.string() }),
  execute: async ({ city }) => ({ city, temp: 21 }),
})

function setup(opts: Partial<Parameters<typeof wgoTelemetry>[0]> = {}) {
  const cap = captureFetch()
  const wgo = wgoTelemetry({ writeKey: 'wk_test', endpoint: 'https://wgo.test/', serviceName: 'svc', fetch: cap.f, batchDelayMs: 5, ...opts })
  return { cap, wgo }
}
const byName = (spans: ReturnType<ReturnType<typeof captureFetch>['spans']>, prefix: string) => spans.filter((s) => s.name.startsWith(prefix))

afterEach(() => { (globalThis as any).AI_SDK_TELEMETRY_INTEGRATIONS = undefined })

describe('integration shape', () => {
  it('is assignable to the AI SDK Telemetry type', () => {
    const t: Telemetry = wgoTelemetry({ writeKey: 'k', endpoint: 'https://x' })
    expect(t.onStart).toBeTypeOf('function')
  })
})

describe('generateText', () => {
  async function run(opts: Parameters<typeof setup>[0] = {}, telemetry: Record<string, unknown> = {}) {
    const { cap, wgo } = setup(opts)
    const result = await generateText({
      model: toolModel({ providerMetadata: { gateway: { cost: '0.00123', generationId: 'g' } } }),
      tools: { weather },
      stopWhen: isStepCount(5),
      instructions: 'Be brief.',
      prompt: 'Weather in Oslo?',
      temperature: 0.3,
      maxOutputTokens: 200,
      telemetry: { integrations: [wgo], functionId: 'weather-bot', ...telemetry },
    })
    await wgo.flush()
    return { cap, result }
  }

  it('emits invoke_agent -> chat x2 + execute_tool with GenAI attributes', async () => {
    const { cap, result } = await run()
    expect(result.text).toBe('It is sunny in Oslo.')
    expect(cap.calls).toHaveLength(1)
    expect(cap.calls[0].url).toBe('https://wgo.test/v1/traces')
    expect(cap.calls[0].headers['x-wgo-key']).toBe('wk_test')
    expect(cap.calls[0].headers['content-type']).toBe('application/json')
    const p = cap.payloads()[0]
    const res = Object.fromEntries(p.resourceSpans[0].resource.attributes.map((a: any) => [a.key, a.value.stringValue]))
    expect(res).toMatchObject({ 'service.name': 'svc', 'telemetry.sdk.name': 'wgo-ai', 'telemetry.sdk.version': '0.1.0' })

    const spans = cap.spans()
    const [root] = byName(spans, 'invoke_agent')
    const chats = byName(spans, 'chat ')
    const [toolSpan] = byName(spans, 'execute_tool')
    expect(spans).toHaveLength(4)
    expect(root.name).toBe('invoke_agent weather-bot')
    expect(root.parentSpanId).toBeUndefined()
    expect(chats).toHaveLength(2)
    for (const s of [...chats, toolSpan]) { expect(s.parentSpanId).toBe(root.spanId); expect(s.traceId).toBe(root.traceId) }
    expect(root.traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(root.spanId).toMatch(/^[0-9a-f]{16}$/)
    expect(root.startTimeUnixNano).toMatch(/^\d{19}$/)

    const ra = attrs(root)
    expect(ra).toMatchObject({
      'gen_ai.operation.name': 'invoke_agent', 'gen_ai.provider.name': 'mock', 'gen_ai.request.model': 'mock-model', 'gen_ai.agent.name': 'weather-bot',
      'gen_ai.usage.input_tokens': 30, 'gen_ai.usage.output_tokens': 12, 'gen_ai.usage.cache_read.input_tokens': 8, 'gen_ai.response.finish_reasons': ['stop'],
    })

    const [c1, c2] = chats.sort((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)))
    const a1 = attrs(c1)
    expect(a1).toMatchObject({
      'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'mock', 'gen_ai.request.model': 'mock-model', 'gen_ai.response.model': 'mock-model',
      'gen_ai.request.temperature': 0.3, 'gen_ai.request.max_tokens': 200, 'gen_ai.usage.input_tokens': 10, 'gen_ai.usage.output_tokens': 5, 'gen_ai.response.finish_reasons': ['tool-calls'],
    })
    expect(JSON.parse(a1['gen_ai.system_instructions'])).toEqual([{ type: 'text', content: 'Be brief.' }])
    expect(JSON.parse(a1['gen_ai.input.messages'])).toEqual([{ role: 'user', parts: [{ type: 'text', content: 'Weather in Oslo?' }] }])
    expect(JSON.parse(a1['gen_ai.output.messages'])).toEqual([{ role: 'assistant', parts: [{ type: 'tool_call', id: 'call_1', name: 'weather', arguments: { city: 'Oslo' } }], finish_reason: 'tool-calls' }])
    expect(JSON.parse(a1['gen_ai.tool.definitions'])[0]).toMatchObject({ name: 'weather' })
    expect(a1['wgo.llm.cost_usd']).toBeUndefined()

    const a2 = attrs(c2)
    expect(a2).toMatchObject({ 'gen_ai.usage.input_tokens': 20, 'gen_ai.usage.output_tokens': 7, 'gen_ai.usage.cache_read.input_tokens': 8, 'gen_ai.response.finish_reasons': ['stop'], 'wgo.llm.cost_usd': 0.00123 })
    const in2 = JSON.parse(a2['gen_ai.input.messages'])
    expect(in2.map((m: any) => m.role)).toEqual(['user', 'assistant', 'tool'])
    expect(in2[2].parts[0]).toMatchObject({ type: 'tool_call_response', id: 'call_1', response: { city: 'Oslo', temp: 21 } })
    expect(JSON.parse(a2['gen_ai.output.messages'])[0].parts).toEqual([{ type: 'text', content: 'It is sunny in Oslo.' }])

    const ta = attrs(toolSpan)
    expect(toolSpan.name).toBe('execute_tool weather')
    expect(ta).toMatchObject({ 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'weather', 'gen_ai.tool.call.id': 'call_1', 'gen_ai.tool.type': 'function' })
    expect(JSON.parse(ta['gen_ai.tool.call.arguments'])).toEqual({ city: 'Oslo' })
    expect(JSON.parse(ta['gen_ai.tool.call.result'])).toEqual({ city: 'Oslo', temp: 21 })
    save('wgo-ai-generate.json', p)
  })

  it('recordInputs=false and recordOutputs=false drop the content (option and per-call)', async () => {
    for (const run_ of [() => run({ recordInputs: false, recordOutputs: false }), () => run({}, { recordInputs: false, recordOutputs: false })]) {
      const { cap } = await run_()
      const spans = cap.spans()
      expect(spans).toHaveLength(4)
      for (const s of spans) {
        const a = attrs(s)
        for (const k of ['gen_ai.input.messages', 'gen_ai.output.messages', 'gen_ai.system_instructions', 'gen_ai.tool.definitions', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result']) expect(a[k]).toBeUndefined()
      }
      expect(attrs(byName(spans, 'invoke_agent')[0])['gen_ai.usage.input_tokens']).toBe(30)
    }
  })

  it('records only inputs when recordOutputs is false', async () => {
    const { cap } = await run({ recordOutputs: false })
    const c = attrs(byName(cap.spans(), 'chat ')[0])
    expect(c['gen_ai.input.messages'] ?? attrs(byName(cap.spans(), 'chat ')[1])['gen_ai.input.messages']).toBeDefined()
    expect(c['gen_ai.output.messages']).toBeUndefined()
  })

  it('truncates long content to maxContentChars and keeps the attribute valid JSON', async () => {
    const { cap, wgo } = setup({ maxContentChars: 300 })
    await generateText({ model: toolModel(), tools: { weather }, stopWhen: isStepCount(5), prompt: 'x'.repeat(5000), telemetry: { integrations: [wgo] } })
    await wgo.flush()
    const a = attrs(byName(cap.spans(), 'chat ')[0])
    expect(a['gen_ai.input.messages'].length).toBeLessThanOrEqual(300)
    expect(JSON.parse(a['gen_ai.input.messages'])[0].parts[0].content).toContain('truncated')
  })

  it('marks failures: model error -> ERROR on chat and root, with error.type and an exception event', async () => {
    const { cap, wgo } = setup()
    const model = new MockLanguageModelV4({ doGenerate: async () => { throw new TypeError('boom') } })
    await expect(generateText({ model, prompt: 'hi', maxRetries: 0, telemetry: { integrations: [wgo] } })).rejects.toThrow('boom')
    await wgo.flush()
    const spans = cap.spans()
    expect(spans.map((s) => s.name).sort()).toEqual(['chat mock-model-id', 'invoke_agent mock-model-id'])
    for (const s of spans) {
      expect(s.status).toMatchObject({ code: 2, message: 'boom' })
      expect(attrs(s)['error.type']).toBe('TypeError')
      expect(s.events?.[0].name).toBe('exception')
      expect(s.events![0].attributes.find((a) => a.key === 'exception.message')!.value.stringValue).toBe('boom')
    }
  })

  it('marks a throwing tool as an ERROR execute_tool span', async () => {
    const { cap, wgo } = setup()
    const bad = tool({ inputSchema: z.object({ city: z.string() }), execute: async (): Promise<string> => { throw new Error('tool down') } })
    await generateText({ model: toolModel(), tools: { weather: bad }, stopWhen: isStepCount(3), prompt: 'x', telemetry: { integrations: [wgo] } }).catch(() => undefined)
    await wgo.flush()
    const t = byName(cap.spans(), 'execute_tool')[0]
    expect(t.status).toMatchObject({ code: 2, message: 'tool down' })
    expect(attrs(t)['error.type']).toBe('Error')
  })

  it('works through registerTelemetry', async () => {
    const { cap, wgo } = setup()
    registerTelemetry(wgo)
    await generateText({ model: toolModel(), tools: { weather }, stopWhen: isStepCount(5), prompt: 'x' })
    await wgo.flush()
    expect(cap.spans().map((s) => s.name.split(' ')[0]).sort()).toEqual(['chat', 'chat', 'execute_tool', 'invoke_agent'])
  })

  it('uses the current WGO context: trace id, parent span, user and session on every span', async () => {
    const { cap, wgo } = setup()
    const ctx = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), user: 'u_1', session: 's_1' }
    await runWithWgoContext(ctx, async () => {
      expect(currentWgoContext()).toEqual(ctx)
      await generateText({ model: toolModel(), tools: { weather }, stopWhen: isStepCount(5), prompt: 'x', telemetry: { integrations: [wgo] } })
    })
    await wgo.flush()
    const spans = cap.spans()
    expect(new Set(spans.map((s) => s.traceId))).toEqual(new Set([ctx.traceId]))
    expect(byName(spans, 'invoke_agent')[0].parentSpanId).toBe(ctx.spanId)
    for (const s of spans) expect(attrs(s)).toMatchObject({ 'enduser.id': 'u_1', 'session.id': 's_1' })
  })

  it('.with(ctx) binds a context without AsyncLocalStorage', async () => {
    const { cap, wgo } = setup()
    const ctx = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), user: 'u_2' }
    await generateText({ model: toolModel(), tools: { weather }, stopWhen: isStepCount(5), prompt: 'x', telemetry: { integrations: [wgo.with(ctx)] } })
    await wgo.flush()
    expect(byName(cap.spans(), 'invoke_agent')[0]).toMatchObject({ traceId: ctx.traceId, parentSpanId: ctx.spanId })
    expect(attrs(cap.spans()[0])['enduser.id']).toBe('u_2')
  })

  it('nests an inner generateText call made from a tool under the tool span', async () => {
    const { cap, wgo } = setup()
    const inner = tool({
      inputSchema: z.object({ city: z.string() }),
      execute: async () => (await generateText({ model: new MockLanguageModelV4({ doGenerate: { content: [{ type: 'text', text: 'inner' }], finishReason: finish('stop'), usage: usage(1, 1), warnings: [] } }), prompt: 'q', telemetry: { integrations: [wgo] } })).text,
    })
    await generateText({ model: toolModel(), tools: { weather: inner }, stopWhen: isStepCount(5), prompt: 'x', telemetry: { integrations: [wgo] } })
    await wgo.flush()
    const spans = cap.spans()
    const t = byName(spans, 'execute_tool')[0]
    const roots = byName(spans, 'invoke_agent')
    expect(roots).toHaveLength(2)
    expect(roots.find((r) => r.parentSpanId === t.spanId)).toBeDefined()
    expect(new Set(spans.map((s) => s.traceId)).size).toBe(1)
  })
})

describe('streamText', () => {
  it('emits the same tree, with time_to_first_chunk', async () => {
    const { cap, wgo } = setup()
    const r = streamText({ model: toolModel({ providerMetadata: { openrouter: { usage: { cost: 0.5 } } } }), tools: { weather }, stopWhen: isStepCount(5), prompt: 'Weather in Oslo?', telemetry: { integrations: [wgo], functionId: 'streamer' } })
    expect(await r.text).toBe('It is sunny in Oslo.')
    await new Promise((res) => setTimeout(res, 20))
    await wgo.flush()
    const spans = cap.spans()
    expect(spans.map((s) => s.name.split(' ')[0]).sort()).toEqual(['chat', 'chat', 'execute_tool', 'invoke_agent'])
    const root = byName(spans, 'invoke_agent')[0]
    expect(root.name).toBe('invoke_agent streamer')
    for (const s of spans.filter((s) => s !== root)) expect(s.parentSpanId).toBe(root.spanId)
    expect(attrs(root)).toMatchObject({ 'gen_ai.usage.input_tokens': 30, 'gen_ai.usage.output_tokens': 12 })
    const chats = byName(spans, 'chat ').sort((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)))
    const a2 = attrs(chats[1])
    expect(a2['wgo.llm.cost_usd']).toBe(0.5)
    expect(typeof a2['gen_ai.client.operation.time_to_first_chunk']).toBe('number')
    expect(a2['gen_ai.response.finish_reasons']).toEqual(['stop'])
    expect(JSON.parse(a2['gen_ai.output.messages'])[0].parts).toEqual([{ type: 'text', content: 'It is sunny in Oslo.' }])
    save('wgo-ai-stream.json', cap.payloads()[0])
  })
})

describe('embed', () => {
  it('emits an embeddings span with input tokens', async () => {
    const { cap, wgo } = setup()
    const model = new MockEmbeddingModelV4({ provider: 'mock.embedding', modelId: 'embed-1', doEmbed: async () => ({ embeddings: [[0.1, 0.2]], usage: { tokens: 6 }, warnings: [] }) })
    await embed({ model, value: 'hello', telemetry: { integrations: [wgo] } })
    await wgo.flush()
    const spans = cap.spans()
    expect(spans).toHaveLength(1)
    expect(spans[0].name).toBe('embeddings embed-1')
    expect(attrs(spans[0])).toMatchObject({ 'gen_ai.operation.name': 'embeddings', 'gen_ai.request.model': 'embed-1', 'gen_ai.provider.name': 'mock', 'gen_ai.usage.input_tokens': 6 })
  })
})

describe('export', () => {
  const span = (wgo: WgoTelemetry, i: number) => { const s = wgo.startSpan(`s${i}`); s.setAttribute('pad', 'x'.repeat(2000)); s.end() }

  it('splits requests at the body limit (500 KB by default)', async () => {
    const { cap, wgo } = setup()
    for (let i = 0; i < 600; i++) span(wgo, i) // ~2.2 KB each: 1.3 MB
    await wgo.flush()
    expect(cap.calls.length).toBeGreaterThanOrEqual(3)
    for (const c of cap.calls) expect(new TextEncoder().encode(c.body).length).toBeLessThanOrEqual(500_000)
    expect(cap.spans()).toHaveLength(600)
  })

  it('retries once on a 5xx and on a network error', async () => {
    let n = 0
    const seen: string[] = []
    const f = (async (_u: any, init: any) => { seen.push(init.body); n++; if (n === 1) throw new Error('net'); if (n === 2) return new Response('', { status: 503 }); return new Response('{}') }) as typeof fetch
    const errors: unknown[] = []
    const a = wgoTelemetry({ writeKey: 'k', endpoint: 'https://x', fetch: f, onError: (e) => errors.push(e) })
    a.startSpan('a').end(); await a.flush()
    expect(n).toBe(2) // first fails with a network error, the retry gets a 503
    expect(errors).toHaveLength(1)
    n = 2
    const b = wgoTelemetry({ writeKey: 'k', endpoint: 'https://x', fetch: f, onError: (e) => errors.push(e) })
    b.startSpan('b').end(); await b.flush()
    expect(n).toBe(3)
    expect(errors).toHaveLength(1) // the retry worked
  })

  it('never throws on network failure and flush stays bounded', async () => {
    const errors: unknown[] = []
    const never = (() => new Promise(() => undefined)) as unknown as typeof fetch
    const w = wgoTelemetry({ writeKey: 'k', endpoint: 'https://x', fetch: never, flushTimeoutMs: 50, onError: (e) => errors.push(e) })
    w.startSpan('a').end()
    const t = Date.now()
    await expect(w.flush()).resolves.toBeUndefined()
    expect(Date.now() - t).toBeLessThan(1000)
    const down = (async () => { throw new Error('offline') }) as typeof fetch
    const w2 = wgoTelemetry({ writeKey: 'k', endpoint: 'https://x', fetch: down, onError: (e) => errors.push(e) })
    w2.startSpan('a').end()
    await expect(w2.flush()).resolves.toBeUndefined()
    expect(errors).toHaveLength(1)
  })

  it('is a no-op with one warning when writeKey or endpoint is missing', async () => {
    const warns: unknown[][] = []
    const orig = console.warn
    console.warn = (...a: unknown[]) => { warns.push(a) }
    const prev = { k: process.env.WGO_WRITE_KEY, e: process.env.WGO_ENDPOINT }
    delete process.env.WGO_WRITE_KEY; delete process.env.WGO_ENDPOINT
    try {
      const w = wgoTelemetry()
      expect(w.enabled).toBe(false)
      const r = await generateText({ model: toolModel(), tools: { weather }, stopWhen: isStepCount(5), prompt: 'x', telemetry: { integrations: [w] } })
      expect(r.text).toBeTruthy()
      await w.flush()
      expect(warns).toHaveLength(1)
    } finally { console.warn = orig; if (prev.k) process.env.WGO_WRITE_KEY = prev.k; if (prev.e) process.env.WGO_ENDPOINT = prev.e }
  })

  it('reads WGO_WRITE_KEY / WGO_ENDPOINT / WGO_SERVICE_NAME from the environment', async () => {
    const cap = captureFetch()
    process.env.WGO_WRITE_KEY = 'envkey'; process.env.WGO_ENDPOINT = 'https://env.test'; process.env.WGO_SERVICE_NAME = 'envsvc'
    try {
      const w = wgoTelemetry({ fetch: cap.f, batchDelayMs: 1 })
      w.startSpan('a').end(); await w.flush()
      expect(cap.calls[0].url).toBe('https://env.test/v1/traces')
      expect(cap.calls[0].headers['x-wgo-key']).toBe('envkey')
      expect(cap.payloads()[0].resourceSpans[0].resource.attributes.find((a: any) => a.key === 'service.name').value.stringValue).toBe('envsvc')
    } finally { delete process.env.WGO_WRITE_KEY; delete process.env.WGO_ENDPOINT; delete process.env.WGO_SERVICE_NAME }
  })
})
