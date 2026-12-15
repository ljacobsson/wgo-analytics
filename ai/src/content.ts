/* Helpers that turn AI SDK prompts, responses and provider metadata into GenAI semconv attribute values. */

type Json = unknown
const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null

const marker = (n: number) => `…[truncated ${n} chars]`

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, Math.max(0, max)) + marker(s.length - max)
}

function mapStrings(v: Json, limit: number): Json {
  if (typeof v === 'string') return v.length > limit ? truncate(v, limit) : v
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, limit))
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, limit)]))
  return v
}

/** JSON for an attribute, within max chars: long strings inside are shortened first, so the result stays valid JSON. */
export function fitJson(value: Json, max: number): string | undefined {
  let s: string | undefined
  try { s = JSON.stringify(value) } catch { return undefined }
  if (s === undefined || s.length <= max) return s
  for (let limit = Math.max(16, Math.floor(max / 4)); limit >= 16; limit = Math.floor(limit / 2)) {
    const t = JSON.stringify(mapStrings(value, limit))
    if (t.length <= max) return t
    if (limit === 16) break
  }
  return JSON.stringify(truncate(s, max - 40)) // still too big (very many parts): a JSON string holding the cut-off JSON
}

/** a tool result/argument as an attribute: JSON, like the AI SDK's own OpenTelemetry integration (a string is a JSON string) */
export function fitValue(value: Json, max: number): string | undefined {
  return value === undefined ? undefined : fitJson(value, max)
}

const unwrapOutput = (o: Json): Json => (isObj(o) && typeof o.type === 'string' && 'value' in o && /^(text|json|error-text|error-json)$/.test(o.type) ? o.value : o)

function part(p: any): Record<string, Json> {
  switch (p?.type) {
    case 'text': return { type: 'text', content: p.text ?? p.content ?? '' }
    case 'reasoning': return { type: 'reasoning', content: p.text ?? '' }
    case 'tool-call': return { type: 'tool_call', id: p.toolCallId, name: p.toolName, arguments: p.input ?? p.args }
    case 'tool-result': return { type: 'tool_call_response', id: p.toolCallId, response: unwrapOutput(p.output ?? p.result) }
    case 'image':
    case 'file': {
      const d = p.image ?? p.data ?? p.file?.base64
      const mime = p.mediaType ?? p.mimeType ?? p.file?.mediaType
      if (typeof d === 'string' && /^https?:/.test(d)) return { type: 'uri', modality: p.type === 'image' ? 'image' : 'file', mime_type: mime, uri: d }
      if (d instanceof URL) return { type: 'uri', modality: p.type === 'image' ? 'image' : 'file', mime_type: mime, uri: d.href }
      return { type: 'blob', modality: p.type === 'image' ? 'image' : 'file', mime_type: mime } // bytes are not recorded
    }
    default: return { type: String(p?.type ?? 'unknown') }
  }
}

/** ModelMessage[] (or the provider prompt format) as semconv `gen_ai.input.messages`. System messages are left out. */
export function toMessages(messages: unknown): { role: string; parts: Json[] }[] {
  if (!Array.isArray(messages)) return []
  return messages.filter((m) => isObj(m) && m.role !== 'system').map((m) => ({
    role: String(m.role),
    parts: typeof m.content === 'string' ? [{ type: 'text', content: m.content }] : Array.isArray(m.content) ? m.content.map(part) : [],
  }))
}

/** `gen_ai.system_instructions` from the AI SDK's `instructions`/`system` plus system messages */
export function toSystemInstructions(instructions: unknown, messages?: unknown): { type: 'text'; content: string }[] {
  const out: { type: 'text'; content: string }[] = []
  const add = (x: unknown): void => {
    if (typeof x === 'string') out.push({ type: 'text', content: x })
    else if (Array.isArray(x)) x.forEach(add)
    else if (isObj(x)) {
      if (typeof x.content === 'string') out.push({ type: 'text', content: x.content })
      else if (x.content !== undefined) add(x.content)
      else if (typeof x.text === 'string') out.push({ type: 'text', content: x.text })
    }
  }
  add(instructions)
  if (Array.isArray(messages)) for (const m of messages) if (isObj(m) && m.role === 'system') add(m.content)
  return out
}

/** the assistant output of a model call, from the AI SDK's content parts */
export function toOutputMessages(content: unknown, finishReason: string | undefined): { role: string; parts: Json[]; finish_reason?: string }[] {
  const parts: Json[] = []
  if (Array.isArray(content)) {
    for (const c of content as any[]) {
      if (c?.type === 'text' || c?.type === 'reasoning' || c?.type === 'tool-call') parts.push(part(c))
      else if (c?.type === 'tool-result') parts.push(part(c))
      else if (c?.type === 'file' || c?.type === 'source') parts.push({ type: c.type })
    }
  }
  return [{ role: 'assistant', parts, ...(finishReason ? { finish_reason: finishReason } : {}) }]
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number.parseFloat(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}

/** The exact cost in USD when the provider reports it: Vercel AI Gateway, OpenRouter. */
export function costUsd(providerMetadata: unknown, rawUsage?: unknown): number | undefined {
  const pm = providerMetadata as any
  return num(pm?.gateway?.cost) ?? num(pm?.openrouter?.usage?.cost) ?? num((rawUsage as any)?.cost)
}

/** OTel provider ids are plain ('openai'); the AI SDK's are 'openai.chat' */
export const providerName = (p: unknown): string | undefined => (typeof p === 'string' && p ? p.split('.')[0] : undefined)
