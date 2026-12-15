import { useEffect, type ReactNode } from 'react';
import { CodeBlock } from '../ui/CodeBlock';
import { SiteFooter, SiteHeader } from '../site/Site';

/**
 * Public guide: LLM observability. Spend, tokens, latency and conversations of an app's model calls, read from the
 * OpenTelemetry GenAI spans it sends. Keep it in step with ai/README.md (wgo-ai), backend/src/lib/otlp/llm.ts (what is
 * recognised), backend/src/lib/llmPrices.ts (which models are priced) and backend/test/fixtures/llm/README.md (how
 * Strands Agents and the AI SDK were configured to export).
 */

const KEY = 'wk_…';

const SECTIONS = [
  ['overview', 'Overview'],
  ['convex', 'Convex with wgo-ai'],
  ['ai-sdk', 'AI SDK 7 with wgo-ai'],
  ['strands', 'Strands Agents'],
  ['otel', 'AI SDK 6 and other emitters'],
  ['identify', 'Users, sessions and functions'],
  ['cost', 'Cost'],
  ['privacy', 'Privacy and retention'],
  ['alerts', 'Alerts'],
  ['mcp', 'Asking your AI assistant'],
] as const;

const scrollTo = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-24 border-t border-line pt-12 first:border-t-0 first:pt-0">
      <h2 className="text-[24px] font-semibold tracking-tight">{title}</h2>
      <div className="mt-5 space-y-5">{children}</div>
    </section>
  );
}
function Step({ title, children }: { title: string; children: ReactNode }) {
  return <div className="space-y-3"><h3 className="text-[15px] font-semibold">{title}</h3>{children}</div>;
}
const P = ({ children }: { children: ReactNode }) => <p className="text-[14.5px] leading-relaxed text-muted">{children}</p>;
const C = ({ children }: { children: ReactNode }) => <code className="rounded bg-[var(--hl)] px-1 py-px font-mono text-[12.5px] text-fg">{children}</code>;
const Code = (p: Parameters<typeof CodeBlock>[0]) => <CodeBlock wrap={false} {...p} />;
const List = ({ items }: { items: ReactNode[] }) => <ul className="space-y-2.5 text-[14px] leading-relaxed text-muted">{items.map((t, i) => <li key={i}>{t}</li>)}</ul>;

export function LlmDocs() {
  const origin = window.location.origin;
  useEffect(() => { document.title = 'LLM observability · WGO'; return () => { document.title = 'WGO'; }; }, []);

  const wgoEnv = `WGO_ENDPOINT=${origin}
WGO_WRITE_KEY=${KEY}
WGO_SERVICE_NAME=my-app   # optional, default ai-app`;

  const convexSetup = `// convex/wgo.ts
import { action, internalAction, mutation, internalMutation, httpAction } from './_generated/server';
import { registerTelemetry } from 'ai';
import { wgoConvex } from 'wgo-ai/convex';

export const wgo = wgoConvex({
  writeKey: process.env.WGO_WRITE_KEY,
  endpoint: process.env.WGO_ENDPOINT,
  serviceName: 'convex',
  register: registerTelemetry, // registers the integration once per isolate
});
export const tracedAction = wgo.action(action);
export const tracedInternalAction = wgo.internalAction(internalAction);
export const tracedMutation = wgo.mutation(mutation);
export const tracedInternalMutation = wgo.internalMutation(internalMutation);
export const tracedHttpAction = wgo.httpAction(httpAction);`;

  const convexAction = `// convex/chat.ts
import { generateText } from 'ai';
import { v } from 'convex/values';
import { internal } from './_generated/api';
import { tracedAction, tracedInternalAction } from './wgo';

export const send = tracedAction({
  name: 'chat.send', // names the root span; not passed to Convex
  args: { prompt: v.string() },
  handler: async (ctx, { prompt }) => {
    // ctx.wgo holds the trace, the user and the session. Forward it when you schedule work.
    await ctx.scheduler.runAfter(0, internal.chat.generate, { prompt, wgo: ctx.wgo });
  },
});

export const generate = tracedInternalAction({
  args: { prompt: v.string() },
  handler: async (ctx, { prompt }) => {
    const { text } = await generateText({
      model: 'openai/gpt-5',
      prompt,
      telemetry: { functionId: 'chat' },
    });
    return text;
  },
});`;

  const convexClient = `import { useAction } from 'convex/react';
import { withWgo } from 'wgo-ai/convex/client';

// With the WGO script tag on the page, this is all it takes:
const send = withWgo(useAction(api.chat.send));
send({ prompt: 'hi' }); // sent as { prompt, wgo: { traceparent } }

// With the npm package instead of the script tag:
// import { traceparent } from 'wgo-sdk';
// const send = withWgo(useAction(api.chat.send), { traceparent });`;

  const plainSdk = `import { registerTelemetry, generateText } from 'ai';
import { wgoTelemetry } from 'wgo-ai';

const wgo = wgoTelemetry({ serviceName: 'my-app' });
registerTelemetry(wgo); // once, at startup

export async function answer(prompt: string) {
  const { text } = await generateText({
    model: 'openai/gpt-5',
    prompt,
    telemetry: { functionId: 'support-chat' },
  });
  await wgo.flush(); // serverless: before the function returns
  return text;
}`;

  const perCall = `await generateText({
  model: 'openai/gpt-5',
  prompt,
  telemetry: { functionId: 'support-chat', integrations: [wgo] },
});`;

  const withContext = `import { parseTraceparent, runWithWgoContext } from 'wgo-ai';

// in a request handler: continue the browser's trace when the web script sent one
const tp = parseTraceparent(req.headers.get('traceparent'));
const span = wgo.startSpan('POST /api/chat', { kind: 'server', parent: tp ?? undefined });
try {
  await runWithWgoContext(
    { ...span.context, user: 'user_123', session: 'sess_9' },
    () => generateText({ model: 'openai/gpt-5', prompt, telemetry: { functionId: 'support-chat' } }),
  );
} finally {
  span.end();
  await wgo.flush();
}`;

  const strandsEnv = `OTEL_SERVICE_NAME=support-agent
OTEL_EXPORTER_OTLP_ENDPOINT=${origin}
OTEL_EXPORTER_OTLP_HEADERS=x-wgo-key=${KEY}
OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental`;

  const strandsPy = `# pip install 'strands-agents[otel]'
from strands import Agent
from strands.telemetry import StrandsTelemetry

# Reads OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS
StrandsTelemetry().setup_otlp_exporter()

agent = Agent(
    name="support-agent",
    trace_attributes={"user.id": user_id, "session.id": session_id},
)
agent("Where is my order?")`;

  const strandsLambda = `from strands import Agent
from strands.telemetry import StrandsTelemetry

telemetry = StrandsTelemetry().setup_otlp_exporter()  # once per instance, outside the handler


def handler(event, context):
    agent = Agent(
        name="support-agent",
        trace_attributes={"user.id": event["userId"], "session.id": event["sessionId"]},
    )
    try:
        return {"answer": str(agent(event["prompt"]))}
    finally:
        # Lambda freezes the process when the handler returns: send what is buffered first.
        telemetry.tracer_provider.force_flush()`;

  const strandsLambdaSam = `SupportAgentFunction:
  Type: AWS::Serverless::Function
  Properties:
    Runtime: python3.13
    Handler: handler.handler
    CodeUri: agent/
    Timeout: 60
    Environment:
      Variables:
        OTEL_SERVICE_NAME: support-agent
        OTEL_EXPORTER_OTLP_ENDPOINT: ${origin}
        OTEL_EXPORTER_OTLP_HEADERS: x-wgo-key=${KEY}
        OTEL_SEMCONV_STABILITY_OPT_IN: gen_ai_latest_experimental`;

  const strandsTs = `// npm i @strands-agents/sdk @opentelemetry/api @opentelemetry/sdk-trace-base @opentelemetry/exporter-trace-otlp-http
import { Agent } from '@strands-agents/sdk';
import { setupTracer } from '@strands-agents/sdk/telemetry';

// Reads OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS
const provider = setupTracer({ exporters: { otlp: true } });

const agent = new Agent({
  name: 'support-agent',
  traceAttributes: { 'user.id': userId, 'session.id': sessionId },
});
await agent.invoke('Where is my order?');

// Short-lived processes and Lambda: send what is buffered before the process stops.
await provider.forceFlush();`;

  const ai6 = `// npm i ai@6 @opentelemetry/sdk-node @opentelemetry/exporter-trace-otlp-proto
import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { generateText } from 'ai';

const sdk = new NodeSDK({
  serviceName: 'my-app',
  traceExporter: new OTLPTraceExporter({
    url: '${origin}/v1/traces',
    headers: { 'x-wgo-key': '${KEY}' },
  }),
});
sdk.start();

const { text } = await generateText({
  model: 'openai/gpt-5',
  prompt,
  experimental_telemetry: {
    isEnabled: true,
    functionId: 'support-chat',
    metadata: { userId, sessionId },
  },
});

await sdk.shutdown(); // short-lived processes: sends what is buffered`;

  const ai7otel = `import { registerTelemetry } from 'ai';
import { OpenTelemetry } from '@ai-sdk/otel';

registerTelemetry(new OpenTelemetry({ runtimeContext: true }));`;

  const triggerSum = `scope:  llm
metric: costUsd, sum
when:   > 5 in 1h
filter: kind is generation`;

  const triggerMatch = `kind:   match
scope:  llm
filter: costUsd > 1`;

  return (
    <div className="bg-atmos h-full overflow-y-auto">
      <SiteHeader />

      <div className="mx-auto grid grid-cols-1 max-w-[1200px] gap-12 px-6 pb-24 pt-14 lg:grid-cols-[200px_minmax(0,1fr)]">
        <nav className="hidden lg:block">
          <div className="sticky top-28 space-y-1 text-[13px]">
            <p className="mb-3 text-[12px] font-medium text-faint">On this page</p>
            {SECTIONS.map(([id, t]) => <button key={id} onClick={() => scrollTo(id)} className="block w-full cursor-pointer rounded-md px-2 py-1 text-left text-muted hover:bg-[var(--hl)] hover:text-fg">{t}</button>)}
          </div>
        </nav>

        <main className="max-w-[780px] space-y-12">
          <div>
            <h1 className="text-[34px] font-semibold leading-tight tracking-tight">See what your LLM calls cost and do</h1>
            <p className="mt-4 text-[16px] leading-relaxed text-muted">
              WGO reads model calls from the OpenTelemetry GenAI spans your app already can send. This guide sets that up for Convex and the AI SDK
              with the <C>wgo-ai</C> package, for Strands Agents, and for any other framework that emits GenAI spans.
            </p>
          </div>

          <Section id="overview" title="Overview">
            <P>Once spans arrive, the <span className="text-fg">LLM</span> page in the Observability group shows:</P>
            <List items={[
              <><span className="text-fg">Totals:</span> spend, calls, tokens, errors and p95 latency, each against the previous period, and spend over time.</>,
              <><span className="text-fg">Breakdowns</span> by model, provider, function (the agent name or the AI SDK <C>functionId</C>), user, page and service. <span className="text-fg">Page</span> is the page or click in the browser that started the call.</>,
              <><span className="text-fg">A calls table</span> that opens the trace. When content is recorded, the trace shows the conversation: prompts, responses and tool calls.</>,
            ]} />
            <P>WGO recognises these emitters in any trace sent to it: the OpenTelemetry GenAI conventions (<C>gen_ai.*</C>, including the latest experimental ones), the AI SDK 7 <C>@ai-sdk/otel</C> integration, the older AI SDK 4 to 6 <C>ai.*</C> spans, Strands Agents in Python and TypeScript, and OpenInference (<C>openinference.span.kind</C>, <C>llm.token_count.*</C>).</P>
            <P>Three ways to send data, from least to most work:</P>
            <List items={[
              <><span className="text-fg">wgo-ai</span> for Convex or the AI SDK 7. It has no dependencies, needs no OpenTelemetry SDK and flushes by itself. It works wherever <C>fetch</C> does: Node, Vercel, Cloudflare Workers and Convex's default runtime.</>,
              <><span className="text-fg">An OpenTelemetry exporter</span> for Strands Agents, the AI SDK 6 and anything else. Point it at WGO with the usual <C>OTEL_EXPORTER_OTLP_*</C> variables.</>,
              <><span className="text-fg">A Collector</span> in front of either one. Anything it forwards to WGO over OTLP/HTTP is read the same way.</>,
            ]} />
            <P>Why <C>wgo-ai</C> doesn't need an OpenTelemetry SDK or a manual flush: it builds the spans itself from the AI SDK's events and posts them as OTLP/JSON with <C>fetch</C>. Spans are batched in the background, and on Convex the wrappers wait for them before an action returns. Without a write key and endpoint it does nothing and warns once. It never throws into your app and never blocks a generation.</P>
            <P>The connection settings are the same as for <a href="#/docs/opentelemetry" className="text-accent hover:underline">any OpenTelemetry data</a>: your WGO address and a project write key, which you'll find in the dashboard under <span className="text-fg">Settings → Install</span>. The <span className="text-fg">LLM apps</span> tab there shows the setup with your own key filled in.</P>
          </Section>

          <Section id="convex" title="Convex with wgo-ai">
            <P>Convex actions run in a short-lived isolate, so there is nowhere to run a background exporter. <C>wgo-ai/convex</C> wraps your functions so each action records its spans and sends them before it returns. It also keeps the user and the trace across <C>ctx.scheduler</C> calls, and ties a generation to the click in the browser that caused it.</P>
            <Step title="1. Install it and set the environment">
              <Code lang="sh" title="Terminal" code={'npm install wgo-ai\nnpx convex env set WGO_ENDPOINT ' + origin + '\nnpx convex env set WGO_WRITE_KEY ' + KEY} />
            </Step>
            <Step title="2. Create the wrappers">
              <Code lang="js" title="convex/wgo.ts" code={convexSetup} />
              <P><C>wgoConvex</C> doesn't import <C>ai</C>. It exposes the integration as <C>wgo.telemetry</C>, and <C>register: registerTelemetry</C> is the one-line way to register it. If you prefer, leave <C>register</C> out and call <C>registerTelemetry(wgo.telemetry)</C> yourself, or pass <C>telemetry: {'{ integrations: [wgo.telemetry] }'}</C> on a call.</P>
            </Step>
            <Step title="3. Define your functions with them">
              <Code lang="js" title="convex/chat.ts" code={convexAction} />
              <List items={[
                <><span className="text-fg">Actions</span> (<C>action</C>, <C>internalAction</C>) take an optional <C>wgo</C> argument, remove it before your handler runs, and start a <C>convex.action</C> span. Errors are recorded on the span and rethrown.</>,
                <><span className="text-fg">Mutations</span> (<C>mutation</C>, <C>internalMutation</C>) record nothing and can't call <C>fetch</C>. They only accept <C>wgo</C> and give you <C>ctx.wgo</C> to forward. Make the model call in an action.</>,
                <><span className="text-fg">HTTP actions</span> (<C>httpAction</C>) take the trace from the request's <C>traceparent</C> header and start a <C>convex.http</C> span.</>,
                <>The user is <C>ctx.auth.getUserIdentity()?.subject</C>. A public action ignores a <C>wgo.user</C> sent by the client, because a client could make one up. An internal action trusts the <C>wgo.user</C> and <C>wgo.session</C> your own server code forwarded.</>,
                <><C>@convex-dev/agent</C> needs nothing extra: wrap the action that calls the agent and everything the agent does is recorded inside it.</>,
              ]} />
            </Step>
            <Step title="4. Link calls to the browser">
              <P>Wrap the function you call from the page with <C>withWgo</C>. It adds the browser's <C>traceparent</C> to the arguments, so the LLM page can show which page or click started each call.</P>
              <Code lang="js" title="client" code={convexClient} />
              <P><C>withWgo</C> also works with <C>useMutation</C> results (including <C>.withOptimisticUpdate</C>) and with <C>(args) =&gt; convexHttpClient.action(api.x.y, args)</C>. The Convex function it calls has to be wrapped, because it must accept <C>wgo</C>.</P>
            </Step>
            <Step title="5. Scheduled and chained work">
              <P>Data in <C>AsyncLocalStorage</C> does not cross <C>ctx.scheduler</C> or <C>ctx.runAction</C>. Pass <C>wgo: ctx.wgo</C> in the arguments, as in <C>chat.send</C> above, and the scheduled action keeps the user and the trace. Its generations then appear under the same trace as the click.</P>
            </Step>
          </Section>

          <Section id="ai-sdk" title="AI SDK 7 with wgo-ai">
            <P>For a Node server, a serverless function or an edge runtime. <C>wgo-ai</C> is an AI SDK 7 telemetry integration.</P>
            <Step title="1. Install it and set the environment">
              <Code lang="sh" title="Terminal" code="npm install wgo-ai" />
              <Code lang="sh" title="Environment" code={wgoEnv} />
            </Step>
            <Step title="2. Register it once">
              <Code lang="js" title="ai.ts" code={plainSdk} />
              <P>Set <C>telemetry.functionId</C> on every call. It is the name the LLM page groups by. Calls inside a tool's <C>execute</C> nest under that tool's span. <C>wgo.flush()</C> waits for what is queued, for at most <C>flushTimeoutMs</C> (3 seconds). Call it before a serverless handler returns. <C>wgo.shutdown()</C> flushes and stops recording.</P>
              <P>To use it on single calls instead of registering it, pass it in <C>integrations</C>:</P>
              <Code lang="js" title="ai.ts" code={perCall} />
            </Step>
            <Step title="3. Name the user">
              <P>Outside Convex, give a call its user and session with <C>runWithWgoContext</C>. It uses <C>AsyncLocalStorage</C> where the runtime has it. If yours only exposes it through an import, hand it over once with <C>setAsyncLocalStorage</C> from <C>wgo-ai</C>.</P>
              <Code lang="js" title="ai.ts" code={withContext} />
              <P><C>wgo.startSpan</C> makes the request's own span. With the browser's <C>traceparent</C> as its parent, the LLM page shows the page or click that started the call; without one it starts a new trace.</P>
            </Step>
            <Step title="Options">
              <List items={[
                <><C>writeKey</C>, <C>endpoint</C> and <C>serviceName</C> default to <C>WGO_WRITE_KEY</C>, <C>WGO_ENDPOINT</C> and <C>WGO_SERVICE_NAME</C>. Spans are posted to <C>{'${endpoint}/v1/traces'}</C>.</>,
                <><C>recordInputs</C> and <C>recordOutputs</C> default to <C>true</C>. See <button onClick={() => scrollTo('privacy')} className="cursor-pointer text-accent hover:underline">Privacy and retention</button>.</>,
                <><C>maxContentChars</C> (default 16000) cuts longer prompts and responses per attribute, with a <C>…[truncated N chars]</C> marker.</>,
                <><C>flushTimeoutMs</C> (default 3000), <C>fetch</C> and <C>onError</C>. A failed post is retried once; the default <C>onError</C> warns once.</>,
              ]} />
            </Step>
          </Section>

          <Section id="strands" title="Strands Agents">
            <P>Strands Agents has OpenTelemetry built in, so no extra package is needed beyond its exporter. Use the same four variables for Python and TypeScript.</P>
            <Code lang="sh" title="Environment" code={strandsEnv} />
            <List items={[
              <><C>OTEL_EXPORTER_OTLP_ENDPOINT</C> is the base URL only. The exporter adds <C>/v1/traces</C>.</>,
              <><C>OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental</C> makes Strands use the current GenAI conventions: the provider is named in <C>gen_ai.provider.name</C> and messages are attributes and span events with structured parts. Without it Strands uses its older vocabulary, which WGO reads as well. Use the variable on a new setup.</>,
              <>Strands names its provider <C>strands-agents</C>, not the model's vendor. WGO takes the vendor from the model id, such as a Bedrock <C>us.anthropic.claude-sonnet-4-5-…</C>.</>,
              <>Strands reports usage on each model call and summed on the agent span. WGO counts each once, so totals don't double.</>,
            ]} />
            <Step title="Python on a server">
              <Code lang="sh" title="Terminal" code={`pip install 'strands-agents[otel]'`} />
              <Code lang="py" title="agent.py" code={strandsPy} />
              <P><C>StrandsTelemetry().setup_otlp_exporter()</C> adds a batch exporter to the tracer provider. A long-running process sends in the background. <C>trace_attributes</C> puts <C>user.id</C> and <C>session.id</C> on every span of the agent's traces.</P>
            </Step>
            <Step title="Python on AWS Lambda">
              <P>Lambda freezes the process when the handler returns, so the batch exporter would not get to send. The telemetry object keeps its provider as <C>tracer_provider</C>: call <C>force_flush()</C> on it before the handler returns.</P>
              <Code lang="py" title="handler.py" code={strandsLambda} />
              <Code lang="yaml" title="template.yaml (AWS SAM)" code={strandsLambdaSam} />
              <P>Install <C>strands-agents[otel]</C> into the function package, building on Linux or with <C>sam build --use-container</C>. Give the function a timeout longer than a model call and a flush.</P>
            </Step>
            <Step title="TypeScript">
              <Code lang="js" title="agent.ts" code={strandsTs} />
              <P><C>setupTracer({'{ exporters: { otlp: true } }'})</C> creates the provider and a batch exporter that reads the same environment variables. It also flushes when the process is about to exit by itself, but <C>forceFlush()</C> is what to call in a Lambda handler or a script that ends right after the agent returns.</P>
            </Step>
          </Section>

          <Section id="otel" title="AI SDK 6 and other emitters">
            <P>Anything that sends GenAI spans over OTLP/HTTP works, and gRPC doesn't. Point the exporter at WGO as in the <a href="#/docs/opentelemetry" className="text-accent hover:underline">OpenTelemetry guide</a>: your address as <C>OTEL_EXPORTER_OTLP_ENDPOINT</C> and <C>x-wgo-key</C> in <C>OTEL_EXPORTER_OTLP_HEADERS</C>.</P>
            <Step title="AI SDK 4 to 6">
              <P>Turn on <C>experimental_telemetry</C> on each call and register an OpenTelemetry tracer provider. WGO reads the <C>ai.*</C> spans, with <C>functionId</C> as the function and the user from <C>metadata.userId</C>.</P>
              <Code lang="js" title="ai.ts" code={ai6} />
              <P>Put the user in <C>metadata.userId</C> and the session in <C>metadata.sessionId</C>.</P>
            </Step>
            <Step title="AI SDK 7 with @ai-sdk/otel">
              <P>If you'd rather use the AI SDK's own OpenTelemetry integration than <C>wgo-ai</C>, register it with <C>runtimeContext: true</C> next to an OpenTelemetry provider set up as above, and pass the user in the call's runtime context as <C>userId</C>.</P>
              <Code lang="js" title="ai.ts" code={ai7otel} />
            </Step>
            <Step title="OpenLLMetry, OpenInference and others">
              <P>OpenLLMetry (Traceloop) and OpenInference instrument OpenAI, Anthropic, LangChain, LlamaIndex and many more libraries. Install the instrumentation for yours, set up an OpenTelemetry tracer provider with an OTLP/HTTP exporter, and set the variables above. WGO reads OpenInference's <C>openinference.span.kind</C> and <C>llm.token_count.*</C>, and the GenAI <C>gen_ai.*</C> attributes OpenLLMetry emits.</P>
            </Step>
          </Section>

          <Section id="identify" title="Users, sessions and functions">
            <P>WGO takes these from whichever attribute your framework sets, first match wins:</P>
            <List items={[
              <><span className="text-fg">User:</span> <C>enduser.id</C>, <C>user.id</C>, <C>ai.telemetry.metadata.userId</C> (also <C>user_id</C>), <C>ai.settings.runtimeContext.userId</C> and <C>ai.settings.context.userId</C>, <C>langfuse.user.id</C>, <C>user_id</C>.</>,
              <><span className="text-fg">Conversation:</span> <C>gen_ai.conversation.id</C>, <C>session.id</C>, <C>ai.telemetry.metadata.sessionId</C> (also <C>session_id</C>), <C>ai.settings.runtimeContext.sessionId</C> and <C>ai.settings.context.sessionId</C>, <C>langfuse.session.id</C>, <C>session_id</C>.</>,
              <><span className="text-fg">Function:</span> the agent name (<C>gen_ai.agent.name</C>, which the AI SDK 7 sets from <C>functionId</C>) or the AI SDK 6 <C>functionId</C>. Give every call or agent a name: a call without one has no function.</>,
            ]} />
            <P>The attribute can be on the model call or on a span above it, such as the agent or the root call. WGO looks up the trace. Use the same user id you pass to <C>WGO.identify()</C> in the browser, and the LLM page and <C>erase_user</C> agree on who it is.</P>
            <P>The <span className="text-fg">page</span> breakdown needs the browser to start the trace: the web script's <C>traceparent</C> header on a request to your backend (see <a href="#/docs?s=trace-linking" className="text-accent hover:underline">Browser requests and traces</a>), or <C>withWgo</C> on Convex.</P>
          </Section>

          <Section id="cost" title="Cost">
            <P>Each call has a cost in US dollars from one of two sources, and the page says which:</P>
            <List items={[
              <><span className="text-fg">Reported.</span> The telemetry includes the cost itself. <C>wgo-ai</C> stores Vercel AI Gateway's <C>providerMetadata.gateway.cost</C> and OpenRouter's <C>providerMetadata.openrouter.usage.cost</C> as <C>wgo.llm.cost_usd</C>. Anything that sends that attribute is used as is, so it is exact for discounts, batch pricing and fine-tuned models.</>,
              <><span className="text-fg">List price.</span> Without a reported cost, WGO multiplies the call's input, output, cache-read and cache-write tokens by the provider's published price per million tokens. It is an estimate: negotiated discounts, batch and priority tiers, long-context surcharges and regional pricing are not known.</>,
            ]} />
            <P>Prices are built in for Anthropic Claude, OpenAI GPT, o-series and embedding models, Google Gemini, Amazon Nova, Mistral and xAI Grok, including Bedrock, Vertex and gateway-prefixed ids and dated snapshots of them. The list was last checked on 2026-12-15 and grows with new releases. A model WGO has no price for gets no cost instead of a guess: its calls and tokens still count, the totals say how many calls are priced, and the <C>get_llm_usage</C> tool names the unpriced models. To cover one, have your telemetry report its cost.</P>
            <P>Spend is summed over model calls only. An agent run's usage repeats the calls inside it, so runs are never added on top.</P>
          </Section>

          <Section id="privacy" title="Privacy and retention">
            <P>Prompts, responses and tool arguments and results can hold personal data. Know what is recorded before you turn it on for production traffic.</P>
            <List items={[
              <><span className="text-fg">Recorded by default.</span> <C>wgo-ai</C> sends prompt and response text. Set <C>recordInputs: false</C> and <C>recordOutputs: false</C> in <C>wgoTelemetry</C> or <C>wgoConvex</C> to stop that. The AI SDK's per-call <C>telemetry.recordInputs</C> and <C>recordOutputs</C> are respected too. Tokens, cost, latency, model, user and errors are recorded either way.</>,
              <><span className="text-fg">Other emitters</span> follow their own settings. In Strands Agents the messages are in the spans it exports; the AI SDK 6 has <C>recordInputs</C> and <C>recordOutputs</C> in <C>experimental_telemetry</C>. A Collector can also drop the attributes before they reach WGO.</>,
              <><span className="text-fg">Retention.</span> The numbers of every LLM call (model, function, user, tokens, cost, latency, status) are kept 400 days. Prompt and response text only lives in the trace's spans, so it is kept for the project's raw retention, 14 days by default. After that the call stays in the totals and tables, but its conversation can't be opened.</>,
              <><span className="text-fg">Size.</span> <C>wgo-ai</C> cuts each attribute at <C>maxContentChars</C>, 16000 characters by default.</>,
              <><span className="text-fg">Erasure.</span> <C>erase_user</C> and <span className="text-fg">Settings → Personal data</span> cover a person's LLM calls, under the user id you send. The conversation text in spans is free-form and not searched for them.</>,
            ]} />
          </Section>

          <Section id="alerts" title="Alerts">
            <P>Triggers can watch LLM calls: pick the <C>llm</C> scope. A threshold trigger can use the <C>sum</C> aggregate, so one can fire on spend. Filter on <C>kind</C> so a run's repeated usage isn't added to its calls.</P>
            <Code lang="sh" title="Spend over a limit" code={triggerSum} />
            <P>A <span className="text-fg">match</span> trigger notifies on each call that fits, so use it for single expensive calls, failing calls or one user's calls.</P>
            <Code lang="sh" title="Any call over a dollar" code={triggerMatch} />
            <P>Other fields to filter on: <C>model</C>, <C>provider</C>, <C>function</C>, <C>userId</C>, <C>conversationId</C>, <C>service</C>, <C>status</C> (<C>ok</C> or <C>error</C>), <C>error</C>, <C>finishReason</C>, <C>toolName</C>, <C>costSource</C>, <C>traceId</C>, <C>inputTokens</C>, <C>outputTokens</C>, <C>cacheReadTokens</C>, <C>durationMs</C> and <C>ttftMs</C>. An anomaly trigger on the number of calls tells you when traffic is unusual for the time of day.</P>
          </Section>

          <Section id="mcp" title="Asking your AI assistant">
            <P>With <a href="#/docs?s=mcp" className="text-accent hover:underline">MCP</a> connected, two tools read this data: <C>get_llm_usage</C> (spend, tokens, latency and errors grouped by model, provider, function, user, page or service, with the previous period) and <C>list_llm_calls</C> (single calls, sorted by cost, latency or tokens). <C>get_trace</C> opens one call's conversation. Things to ask:</P>
            <List items={[
              '“What did we spend on LLM calls this week, and which model is most of it?”',
              '“Which users cost the most yesterday? What did their calls look like?”',
              '“Show the five most expensive calls today and tell me why they were big.”',
              '“Which page or button starts the most expensive generations?”',
              '“Did the support-chat function get slower or start failing after the last release?”',
              '“Are there models in use that WGO has no price for?”',
              '“Create an alert when LLM spend passes 5 dollars in an hour.”',
            ]} />
          </Section>
        </main>
      </div>
      <SiteFooter />
    </div>
  );
}
