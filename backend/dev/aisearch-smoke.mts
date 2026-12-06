/**
 * Asks a provider real questions with web search, through WGO's provider module, and checks that the answer can be
 * read: text, citations, searches and token usage. Costs real money, capped at $1 (a run with the defaults costs a few
 * cents). The key is read from the environment ({PROVIDER}_API_KEY) and never printed.
 *
 *   OPENAI_API_KEY=sk-… npm run aisearch:smoke -- [--model gpt-5-mini] [--prompt "…"]… [--country SE] [--city Stockholm]
 *                                                  [--cap 1] [--save test/fixtures/aiSearch/openai/recorded]
 *   ANTHROPIC_API_KEY=sk-ant-… npm run aisearch:smoke -- --provider anthropic [--model claude-haiku-5-5] …
 *
 * --save writes each response body as JSON (the key is never in it), to compare with or replace the hand-written
 * fixtures in test/fixtures/aiSearch/{provider}.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { costUsd, worstCase } from '../src/lib/aiSearch/cost';
import { builtinPrices, isProviderId, providerInfo, providerModule } from '../src/lib/aiSearch/providers';
import { ProviderError } from '../src/lib/aiSearch/providers/types';

const { values } = parseArgs({
  options: {
    provider: { type: 'string', default: 'openai' },
    model: { type: 'string' },
    prompt: { type: 'string', multiple: true },
    country: { type: 'string' },
    city: { type: 'string' },
    cap: { type: 'string', default: '1' },
    save: { type: 'string' },
  },
});

const PROMPTS = values.prompt?.length ? values.prompt : [
  'What are the best privacy-friendly web analytics tools?',
  'Which project management tools do small design agencies recommend?',
];
const MAX_OUTPUT = 2000, MAX_SEARCHES = 3;

const DEFAULT_MODEL: Record<string, string> = { openai: 'gpt-5-mini', anthropic: 'claude-haiku-5-5', gemini: 'gemini-4-hydrogen' };
const provider = values.provider!;
if (!isProviderId(provider)) fail(`--provider must be one of ${Object.keys(DEFAULT_MODEL).join(', ')}`);
const { keyPattern, listModels, search } = providerModule(provider);
const { label, usageUrl } = providerInfo(provider);
const env = `${provider.toUpperCase()}_API_KEY`;
const key = process.env[env]?.trim();
if (!key) fail(`Set ${env}`);
if (!keyPattern.test(key)) fail(`${env} doesn’t look like a valid ${label} key`);
const cap = Math.min(Number(values.cap), 1);
if (!(cap > 0)) fail('--cap must be a number of dollars above 0 (at most 1)');
const model = values.model ?? DEFAULT_MODEL[provider];
const prices = builtinPrices(provider, model);
if (!prices) fail(`WGO has no price for ${model}, so the cost can’t be capped. Pick a model in providers/${provider}.ts.`);
const worst = costUsd(prices, worstCase(MAX_OUTPUT, MAX_SEARCHES));

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

const models = await listModels(key).catch((e: unknown) => fail(e instanceof ProviderError ? e.message : 'Listing models failed'));
console.log(`The key works and can use ${models.length} models${models.includes(model) ? '' : `; ${model} isn’t among them`}.`);
console.log(`At most $${worst.toFixed(4)} per question, $${cap.toFixed(2)} in all.\n`);

let spent = 0, failed = 0;
for (const [i, prompt] of PROMPTS.entries()) {
  if (spent + worst > cap) { console.log(`Stopping: the next question could take the total over $${cap.toFixed(2)}.`); break; }
  console.log(`— ${prompt}`);
  try {
    const r = await search(key, { model, prompt, location: { country: values.country, city: values.city }, maxOutputTokens: MAX_OUTPUT, maxSearches: MAX_SEARCHES });
    const cost = costUsd(prices, r.usage);
    spent += cost;
    console.log(`  ${r.modelVersion}, ${(r.latencyMs / 1000).toFixed(1)} s${r.incomplete ? `, cut short: ${r.incomplete}` : ''}`);
    console.log(`  ${r.usage.inputTokens} input + ${r.usage.outputTokens} output tokens, ${r.usage.searchCalls} searches: about $${cost.toFixed(4)}`);
    if (r.queries.length) console.log(`  searched for: ${r.queries.map((q) => JSON.stringify(q)).join(', ')}`);
    console.log(`  ${r.citations.filter((c) => c.inline).length} cited in the text, ${r.citations.filter((c) => !c.inline).length} more consulted`);
    for (const c of r.citations.slice(0, 5)) console.log(`    ${c.position}. ${c.inline ? '' : '(consulted) '}${c.url}`);
    console.log(`  ${(r.refusal ?? r.text).slice(0, 300).replace(/\s+/g, ' ')}${(r.refusal ?? r.text).length > 300 ? '…' : ''}\n`);
    if (values.save) {
      mkdirSync(values.save, { recursive: true });
      const file = join(values.save, `${model}-${i + 1}.json`);
      writeFileSync(file, `${JSON.stringify(r.raw, null, 2)}\n`);
      console.log(`  saved ${file}\n`);
    }
  } catch (e) {
    failed++;
    // the key can't be in the message: ProviderError messages are redacted
    console.log(e instanceof ProviderError ? `  failed (${e.kind}, ${e.code}): ${e.message}\n` : `  failed: ${(e as Error).message}\n`);
  }
}
console.log(`About $${spent.toFixed(4)} spent. Check it on ${usageUrl}`);
process.exit(failed ? 1 : 0);
