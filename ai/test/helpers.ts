import { MockLanguageModelV4 } from 'ai/test'

export interface Sp {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: { key: string; value: Record<string, any> }[]
  events?: { name: string; attributes: { key: string; value: any }[] }[]
  status?: { code: number; message?: string }
}

export function captureFetch(status = 200) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = []
  const f = (async (url: any, init: any) => {
    calls.push({ url: String(url), headers: init.headers, body: init.body })
    return new Response('{}', { status })
  }) as typeof fetch
  const payloads = () => calls.map((c) => JSON.parse(c.body))
  const spans = (): Sp[] => payloads().flatMap((p) => p.resourceSpans.flatMap((r: any) => r.scopeSpans.flatMap((s: any) => s.spans)))
  return { f, calls, payloads, spans }
}

/** attribute map with the OTLP wrappers removed: arrays become arrays, ints numbers */
export function attrs(s: Sp): Record<string, any> {
  const un = (v: any): any => ('stringValue' in v ? v.stringValue : 'intValue' in v ? Number(v.intValue) : 'doubleValue' in v ? v.doubleValue : 'boolValue' in v ? v.boolValue : v.arrayValue.values.map(un))
  return Object.fromEntries(s.attributes.map((a) => [a.key, un(a.value)]))
}

export const usage = (input: number, output: number, cacheRead?: number) => ({
  inputTokens: { total: input, noCache: input - (cacheRead ?? 0), cacheRead, cacheWrite: undefined },
  outputTokens: { total: output, text: output, reasoning: undefined },
})

export const finish = (unified: 'stop' | 'tool-calls') => ({ unified, raw: unified })

/** a model that calls the `weather` tool on its first call and answers on its second */
export function toolModel(over: { provider?: string; providerMetadata?: any } = {}) {
  let n = 0
  return new MockLanguageModelV4({
    provider: over.provider ?? 'mock.chat',
    modelId: 'mock-model',
    doGenerate: async () => {
      n++
      return n === 1
        ? { content: [{ type: 'tool-call' as const, toolCallId: 'call_1', toolName: 'weather', input: JSON.stringify({ city: 'Oslo' }) }], finishReason: finish('tool-calls'), usage: usage(10, 5), warnings: [], response: { id: 'resp_1', modelId: 'mock-model' } }
        : { content: [{ type: 'text' as const, text: 'It is sunny in Oslo.' }], finishReason: finish('stop'), usage: usage(20, 7, 8), warnings: [], providerMetadata: over.providerMetadata, response: { id: 'resp_2', modelId: 'mock-model' } }
    },
    doStream: async () => {
      n++
      const first = n === 1
      const parts: any[] = first
        ? [{ type: 'stream-start', warnings: [] }, { type: 'tool-call', toolCallId: 'call_1', toolName: 'weather', input: JSON.stringify({ city: 'Oslo' }) }, { type: 'finish', finishReason: finish('tool-calls'), usage: usage(10, 5) }]
        : [{ type: 'stream-start', warnings: [] }, { type: 'response-metadata', id: 'resp_2', modelId: 'mock-model' }, { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'It is ' }, { type: 'text-delta', id: 't', delta: 'sunny in Oslo.' }, { type: 'text-end', id: 't' }, { type: 'finish', finishReason: finish('stop'), usage: usage(20, 7, 8), providerMetadata: over.providerMetadata }]
      return { stream: new ReadableStream({ start(c) { parts.forEach((p) => c.enqueue(p)); c.close() } }) }
    },
  })
}
