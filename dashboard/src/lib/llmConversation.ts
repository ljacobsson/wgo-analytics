import type { Span } from '../api/contract';

/**
 * The conversation an LLM span recorded, in one shape whatever wrote it: GenAI semconv attributes
 * (gen_ai.input/output.messages, AI SDK 7 and wgo-ai), the latest-semconv details event (Strands with
 * gen_ai_latest_experimental), AI SDK v4–6 legacy attributes (ai.prompt.messages, ai.response.text) and
 * Strands' default message events (gen_ai.user.message, gen_ai.choice …).
 */
export type Part =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; name: string; args: unknown; id?: string }
  | { type: 'tool_result'; result: unknown; name?: string; id?: string }
  | { type: 'other'; value: unknown };
export interface Message { role: string; parts: Part[]; finishReason?: string }
export interface Conversation { input: Message[]; output: Message[]; tool?: { name: string; args: unknown; result: unknown } }

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
/** Attribute values are often JSON strings; anything that doesn't parse stays as it is. */
function json(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!t || !'[{"'.includes(t[0])) return v;
  try { return JSON.parse(t); } catch { return v; }
}
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

// ---------- GenAI semconv: { role, parts: [{ type: 'text', content } | { type: 'tool_call', name, arguments } …], finish_reason }
function semconvPart(p: unknown): Part {
  if (!isObj(p)) return typeof p === 'string' ? { type: 'text', text: p } : { type: 'other', value: p };
  switch (p.type) {
    case 'text': return { type: 'text', text: String(p.content ?? p.text ?? '') };
    case 'reasoning': case 'thinking': return { type: 'reasoning', text: String(p.content ?? p.text ?? '') };
    case 'tool_call': return { type: 'tool_call', name: String(p.name ?? 'tool'), args: json(p.arguments), id: str(p.id) };
    case 'tool_call_response': return { type: 'tool_result', result: json(p.response ?? p.result), id: str(p.id) };
    default: return { type: 'other', value: p };
  }
}
function semconvMessages(v: unknown): Message[] {
  const a = json(v);
  if (!Array.isArray(a)) return [];
  return a.filter(isObj).map((m) => ({ role: String(m.role ?? 'assistant'), parts: Array.isArray(m.parts) ? m.parts.map(semconvPart) : [], finishReason: str(m.finish_reason) }));
}
function systemInstructions(v: unknown): Message[] {
  const a = json(v);
  if (typeof a === 'string') return [{ role: 'system', parts: [{ type: 'text', text: a }] }];
  return Array.isArray(a) && a.length ? [{ role: 'system', parts: a.map(semconvPart) }] : [];
}

// ---------- AI SDK legacy: { role, content: string | [{ type: 'text', text } | { type: 'tool-call', toolName, input } …] }
function legacyPart(p: unknown): Part {
  if (!isObj(p)) return typeof p === 'string' ? { type: 'text', text: p } : { type: 'other', value: p };
  switch (p.type) {
    case 'text': return { type: 'text', text: String(p.text ?? '') };
    case 'reasoning': return { type: 'reasoning', text: String(p.text ?? '') };
    case 'tool-call': return { type: 'tool_call', name: String(p.toolName ?? 'tool'), args: json(p.input ?? p.args), id: str(p.toolCallId) };
    case 'tool-result': {
      const out = p.output ?? p.result;
      return { type: 'tool_result', name: str(p.toolName), id: str(p.toolCallId), result: isObj(out) && 'value' in out ? out.value : json(out) };
    }
    default: return { type: 'other', value: p };
  }
}
function legacyMessages(v: unknown): Message[] {
  const a = json(v);
  if (!Array.isArray(a)) return [];
  return a.filter(isObj).map((m) => ({ role: String(m.role ?? 'user'), parts: typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content.map(legacyPart) : [] }));
}

// ---------- Strands content blocks: [{ text } | { toolUse: { name, input } } | { toolResult: { content: [{ text }] } } | { type: 'toolUse', … }]
function strandsPart(b: unknown): Part {
  if (!isObj(b)) return typeof b === 'string' ? { type: 'text', text: b } : { type: 'other', value: b };
  const use = isObj(b.toolUse) ? b.toolUse : b.type === 'toolUse' ? b : null;
  if (use) return { type: 'tool_call', name: String(use.name ?? 'tool'), args: json(use.input), id: str(use.toolUseId) };
  const res = isObj(b.toolResult) ? b.toolResult : b.type === 'toolResult' ? b : null;
  if (res) {
    const c = Array.isArray(res.content) ? res.content.map((x) => (isObj(x) && typeof x.text === 'string' ? x.text : isObj(x) && 'json' in x ? x.json : x)) : res.content;
    return { type: 'tool_result', id: str(res.toolUseId), result: Array.isArray(c) && c.length === 1 ? c[0] : c };
  }
  const reasoning = isObj(b.reasoningContent) && isObj(b.reasoningContent.reasoningText) ? b.reasoningContent.reasoningText.text : undefined;
  if (typeof reasoning === 'string') return { type: 'reasoning', text: reasoning };
  if (typeof b.text === 'string') return { type: 'text', text: b.text };
  return { type: 'other', value: b };
}
function strandsParts(v: unknown): Part[] {
  const a = json(v);
  return Array.isArray(a) ? a.map(strandsPart) : a == null || a === '' ? [] : [strandsPart(a)];
}
const EVENT_ROLE: Record<string, string> = { 'gen_ai.system.message': 'system', 'gen_ai.user.message': 'user', 'gen_ai.assistant.message': 'assistant', 'gen_ai.tool.message': 'tool' };

const nonEmpty = (c: Conversation) => c.input.length + c.output.length > 0 || !!c.tool;

/** The span's conversation, or null when it recorded none (content off, or not an LLM span). */
export function conversationOf(span: Pick<Span, 'attributes' | 'events'>): Conversation | null {
  const a = span.attributes ?? {};
  // a tool execution: its arguments and result
  const toolName = str(a['gen_ai.tool.name']) ?? str(a['ai.toolCall.name']);
  const args = a['gen_ai.tool.call.arguments'] ?? a['ai.toolCall.args'] ?? a['ai.toolCall.input'];
  const result = a['gen_ai.tool.call.result'] ?? a['ai.toolCall.result'] ?? a['ai.toolCall.output'];
  if (toolName && (args !== undefined || result !== undefined)) return { input: [], output: [], tool: { name: toolName, args: json(args), result: json(result) } };

  // GenAI semconv attributes, or the same in the latest-semconv details event
  const details = span.events?.find((e) => e.name === 'gen_ai.client.inference.operation.details')?.attributes ?? {};
  const pick = (k: string) => a[k] ?? details[k];
  if (pick('gen_ai.input.messages') !== undefined || pick('gen_ai.output.messages') !== undefined) {
    const c = { input: [...systemInstructions(pick('gen_ai.system_instructions')), ...semconvMessages(pick('gen_ai.input.messages'))], output: semconvMessages(pick('gen_ai.output.messages')) };
    if (nonEmpty(c)) return c;
  }

  // AI SDK legacy
  if (a['ai.prompt.messages'] !== undefined || a['ai.prompt'] !== undefined || a['ai.response.text'] !== undefined || a['ai.response.toolCalls'] !== undefined) {
    let input = legacyMessages(a['ai.prompt.messages']);
    if (!input.length) {
      const p = json(a['ai.prompt']);
      if (isObj(p)) {
        if (typeof p.system === 'string') input.push({ role: 'system', parts: [{ type: 'text', text: p.system }] });
        if (typeof p.prompt === 'string') input.push({ role: 'user', parts: [{ type: 'text', text: p.prompt }] });
        input = [...input, ...legacyMessages(p.messages)];
      } else if (typeof p === 'string') input.push({ role: 'user', parts: [{ type: 'text', text: p }] });
    }
    const parts: Part[] = [];
    if (typeof a['ai.response.text'] === 'string' && a['ai.response.text']) parts.push({ type: 'text', text: a['ai.response.text'] });
    const calls = json(a['ai.response.toolCalls']);
    if (Array.isArray(calls)) for (const t of calls.filter(isObj)) parts.push({ type: 'tool_call', name: String(t.toolName ?? 'tool'), args: json(t.input ?? t.args), id: str(t.toolCallId) });
    const finish = str(a['ai.response.finishReason']);
    const c = { input, output: parts.length ? [{ role: 'assistant', parts, finishReason: finish }] : [] };
    if (nonEmpty(c)) return c;
  }

  // Strands default: one event per message, the answer in gen_ai.choice
  const input: Message[] = [], output: Message[] = [];
  for (const e of span.events ?? []) {
    const role = EVENT_ROLE[e.name];
    if (role) input.push({ role, parts: strandsParts(e.attributes.content ?? e.attributes.message) });
    else if (e.name === 'gen_ai.choice') output.push({ role: 'assistant', parts: strandsParts(e.attributes.message ?? e.attributes.content), finishReason: str(e.attributes.finish_reason) });
  }
  const c = { input, output };
  return nonEmpty(c) ? c : null;
}
