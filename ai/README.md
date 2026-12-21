# wgo-ai

AI SDK 7 telemetry for [WGO](https://github.com/ljacobsson/wgo-analytics) ("What's going on?"). It turns `generateText`, `streamText`, `generateObject`, tool calls and `embed` into OpenTelemetry GenAI spans and sends them to WGO as OTLP/JSON over `fetch`.

- No runtime dependencies, no OpenTelemetry packages, no `BasicTracerProvider`.
- Works anywhere `fetch` does: Node, Vercel, Cloudflare Workers, and Convex's default V8 runtime (no `"use node"`).
- On Convex: the user is added automatically, calls link to the browser click or page that started them, traces survive `ctx.scheduler` hops, and spans are flushed for you.

```sh
npm install wgo-ai
```

Set `WGO_WRITE_KEY` and `WGO_ENDPOINT` (your WGO base URL) in the environment, or pass `writeKey` and `endpoint`. Without them the integration does nothing and warns once.

## Plain AI SDK 7

```ts
import { registerTelemetry, generateText } from 'ai'
import { wgoTelemetry } from 'wgo-ai'

const wgo = wgoTelemetry({ serviceName: 'my-app' })
registerTelemetry(wgo) // once, at startup

const { text } = await generateText({
  model: 'openai/gpt-5',
  prompt: 'Hello',
  telemetry: { functionId: 'greeter' },
})

await wgo.flush() // in serverless handlers: before the function returns
```

Or per call, without registering: `telemetry: { integrations: [wgo] }`.

Spans, named and attributed like the AI SDK's own `@ai-sdk/otel`, so WGO sees one shape:

| span | notes |
| --- | --- |
| `invoke_agent <functionId or model>` | one per call; total usage, finish reason |
| `chat <model>` | one per model call; request parameters, usage (input, output, cache read, cache creation), `time_to_first_chunk` when streaming, `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, `gen_ai.tool.definitions` |
| `execute_tool <tool>` | arguments and result; a throwing tool is an `ERROR` span with an `exception` event |
| `embeddings <model>` | `embed` and `embedMany`, with input tokens |

When the provider reports an exact cost (Vercel AI Gateway `providerMetadata.gateway.cost`, OpenRouter `providerMetadata.openrouter.usage.cost`), it is stored as `wgo.llm.cost_usd`.

A call made inside a tool's `execute` nests under that tool's span.

### Options

| option | default |
| --- | --- |
| `writeKey` | `process.env.WGO_WRITE_KEY` |
| `endpoint` | `process.env.WGO_ENDPOINT` (spans go to `${endpoint}/v1/traces`) |
| `serviceName` | `process.env.WGO_SERVICE_NAME ?? 'ai-app'` |
| `recordInputs`, `recordOutputs` | `true`. The AI SDK's per-call `telemetry.recordInputs/recordOutputs` are respected too |
| `maxContentChars` | `16000` per attribute; longer content is cut with a `…[truncated N chars]` marker and stays valid JSON |
| `fetch` | global `fetch` |
| `onError` | `console.warn`, once |
| `flushTimeoutMs` | `3000` |

The integration never throws into your app and never blocks generation. Spans are batched and posted in the background, request bodies stay under 500 KB (larger batches are split), and a network error or 5xx is retried once. `flush()` waits for what is queued, for at most `flushTimeoutMs`; `shutdown()` flushes and stops recording.

### Identity and trace context

```ts
import { runWithWgoContext } from 'wgo-ai'

await runWithWgoContext({ traceId, spanId, user: 'user_123', session: 'sess_9' }, () => generateText({ ... }))
```

Spans started inside get `traceId` and `spanId` as their trace and parent, and `user` and `session` as `enduser.id` and `session.id`. `currentWgoContext()` reads the active one. This uses `AsyncLocalStorage` when the runtime has it (`globalThis.AsyncLocalStorage`, or `process.getBuiltinModule('node:async_hooks')`). If yours only exposes it through an import, hand it over once: `import { AsyncLocalStorage } from 'node:async_hooks'; setAsyncLocalStorage(AsyncLocalStorage)`. Without any, a single active context is kept, which is fine for one call at a time.

Without AsyncLocalStorage you can also bind a context explicitly: `telemetry: { integrations: [wgo.with(ctx)] }`.

`wgo.startSpan(name, { parent?, kind?, attributes? })` makes a span of your own; `span.context` is what to pass to `runWithWgoContext`, `span.traceparent` is what to forward to other services.

## Convex

```ts
// convex/wgo.ts
import { action, internalAction, mutation, internalMutation, httpAction } from './_generated/server'
import { registerTelemetry } from 'ai'
import { wgoConvex } from 'wgo-ai/convex'

export const wgo = wgoConvex({
  writeKey: process.env.WGO_WRITE_KEY,
  endpoint: process.env.WGO_ENDPOINT,
  serviceName: 'convex',
  register: registerTelemetry, // or call registerTelemetry(wgo.telemetry) yourself
})
export const tracedAction = wgo.action(action)
export const tracedInternalAction = wgo.internalAction(internalAction)
export const tracedMutation = wgo.mutation(mutation)
export const tracedInternalMutation = wgo.internalMutation(internalMutation)
export const tracedHttpAction = wgo.httpAction(httpAction)
```

`wgoConvex` does not import `ai` (zero dependencies). It exposes the integration as `wgo.telemetry`; `register: registerTelemetry` is the one-line way to register it, and it happens at module scope, once per isolate. If you prefer, leave `register` out and call `registerTelemetry(wgo.telemetry)` or pass `telemetry: { integrations: [wgo.telemetry] }`.

```ts
// convex/chat.ts
import { generateText } from 'ai'
import { v } from 'convex/values'
import { internal } from './_generated/api'
import { tracedAction, tracedInternalAction } from './wgo'

export const send = tracedAction({
  name: 'chat.send', // root span name; not passed to Convex
  args: { prompt: v.string() },
  handler: async (ctx, { prompt }) => {
    // ctx.wgo = { traceparent, user, session }: forward it across the scheduler
    await ctx.scheduler.runAfter(0, internal.chat.generate, { prompt, wgo: ctx.wgo })
  },
})

export const generate = tracedInternalAction({
  args: { prompt: v.string() },
  handler: async (ctx, { prompt }) => {
    const { text } = await generateText({ model: 'openai/gpt-5', prompt, telemetry: { functionId: 'chat' } })
    return text
  },
})
```

What the wrappers do:

- **Actions** (`action`, `internalAction`) add an optional `wgo` argument, strip it before your handler runs, and start a `convex.action <name>` span (kind SERVER). Its parent is the incoming `traceparent`, with the trace id unchanged, so it joins the browser trace. The handler runs inside `runWithWgoContext`, so AI SDK spans nest under it. Errors are recorded on the span and rethrown. In `finally` the wrapper awaits `flush()` (bounded, never throws), which replaces a manual `forceFlush()`.
- **User**: `ctx.auth.getUserIdentity()?.subject`. A public `action` ignores a client-sent `wgo.user` (the client could spoof it); an `internalAction` trusts the `wgo.user` and `wgo.session` that your own server code forwarded.
- **Mutations** (`mutation`, `internalMutation`) create no spans and do no fetch (mutations cannot). They only add `wgo` and expose `ctx.wgo` (the incoming traceparent unchanged, the user, the session) so you can forward it to the scheduler.
- **httpAction** is like an action, with the parent taken from the request's `traceparent` header and a `convex.http <METHOD> <path>` span.
- Definitions can be `{ args, returns, handler }` or a bare handler function. With `args` undefined, nothing is added (Convex then accepts any arguments, and `wgo` is stripped if present).

### From the browser

```ts
import { useAction } from 'convex/react'
import { withWgo } from 'wgo-ai/convex/client'
import { traceparent } from 'wgo-sdk' // ESM users; the script tag's WGO.traceparent() is the default

const send = withWgo(useAction(api.chat.send), { traceparent })
send({ prompt: 'hi' }) // sent as { prompt, wgo: { traceparent } }
```

With the WGO script tag, `withWgo(useAction(api.chat.send))` is enough. WGO links a trace to the pageview or click whose id starts the trace id, so each LLM call in the dashboard shows what the visitor did to cause it. `withWgo` also works with `useMutation` results (including `.withOptimisticUpdate`) and `(args) => convexHttpClient.action(api.x.y, args)`. The Convex function it calls must be wrapped (it needs to accept `wgo`).

### @convex-dev/agent

`@convex-dev/agent` uses `ai@^7` and passes AI SDK options through, so nothing special is needed: wrap the action that calls the agent, and everything the agent does is traced inside it.

```ts
export const ask = tracedInternalAction({
  args: { threadId: v.string(), prompt: v.string() },
  handler: async (ctx, { threadId, prompt }) => {
    const { thread } = await myAgent.continueThread(ctx, { threadId })
    const result = await thread.generateText({ prompt }, { telemetry: { functionId: 'support-agent' } })
    return result.text
  },
})
```

If you registered the integration (`register: registerTelemetry`) nothing else is needed. Otherwise pass it per call through the agent's AI SDK options: `telemetry: { integrations: [wgo.telemetry] }`.

### Limitations

- Return types of wrapped definitions are those of the builder you pass in (`ReturnType` of it), and `ctx` is typed from the builder's data model plus `ctx.wgo`. Handler argument types are inferred from `args`.
- A mutation cannot reach WGO: it only forwards the trace. Do the LLM call in an action.
- Data in `AsyncLocalStorage` does not cross `ctx.runAction` / `ctx.scheduler`; forward `ctx.wgo` as an argument.
- The Convex `name` option names the root span only.
- Spans of a stream that is never consumed are not exported (the call never ends).

## License

MIT. The WGO server it sends to is licensed separately, under FSL-1.1-MIT.
