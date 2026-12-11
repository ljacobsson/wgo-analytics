import type { AiBudgetUnit, AiModelPrices, AiProviderConfig, AiProviderId, AiProviderInput, AiProviderTest, AiSearchInstall } from '../api/contract';
import { AI_PROVIDERS } from '../api/contract';
import { fixAgentKeyHint } from './fixes';

/**
 * /api/install/ai-search in mock mode: the switch and provider keys and budgets, in localStorage. A key containing
 * "bad" is rejected, as the provider would; the key itself is never kept, only its last 4 characters.
 */

export class AiInstallMockError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

interface Saved {
  enabled: boolean; models: Array<{ id: string; prices: AiModelPrices | null }>; budget: { unit: AiBudgetUnit; limit: number }; alertAt: number[];
  hint: string; setBy: string; setAt: string; updatedBy: string; updatedAt: string;
}
interface State { enabled: boolean; providers: Partial<Record<AiProviderId, Saved>> }
const KEY = 'wgo.mock.aiSearchInstall';
/** What each mock provider offers: its models, WGO's list prices for them (backend: providers/*.ts) and its keys. */
const PROVIDERS: Record<AiProviderId, { models: string[]; checkedOn: string; key: RegExp; rejected: string }> = {
  openai: { models: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-5', 'gpt-5-mini'], checkedOn: '2026-12-03', key: /^sk-[A-Za-z0-9_-]{16,400}$/, rejected: 'OpenAI rejected the key: Incorrect API key provided: [redacted].' },
  anthropic: { models: ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'], checkedOn: '2026-12-04', key: /^sk-ant-[A-Za-z0-9_-]{16,400}$/, rejected: 'Anthropic rejected the key: invalid x-api-key' },
  gemini: { models: ['gemini-3.8-flash', 'gemini-4-carbon', 'gemini-4-hydrogen'], checkedOn: '2026-12-04', key: /^[A-Za-z0-9_.-]{30,200}$/, rejected: 'Gemini rejected the key: API key not valid. Please pass a valid API key.' },
};
export const LIST: Record<string, AiModelPrices> = {
  'gpt-4.1': { inputPerMTok: 2, outputPerMTok: 8, perSearch: 0.01 },
  'gpt-4.1-mini': { inputPerMTok: 0.4, outputPerMTok: 1.6, perSearch: 0.0132 },
  'gpt-5': { inputPerMTok: 1.25, outputPerMTok: 10, perSearch: 0.01 },
  'gpt-5-mini': { inputPerMTok: 0.25, outputPerMTok: 2, perSearch: 0.01 },
  'claude-haiku-5-5': { inputPerMTok: 0.1, outputPerMTok: 0.5, perSearch: 0.01 },
  'claude-opus-5-5': { inputPerMTok: 4, outputPerMTok: 20, perSearch: 0.01 },
  'claude-sonnet-5-5': { inputPerMTok: 2, outputPerMTok: 10, perSearch: 0.01 },
  'gemini-3.8-flash': { inputPerMTok: 1.5, outputPerMTok: 7.5, perSearch: 0.014 },
  'gemini-4-carbon': { inputPerMTok: 4, outputPerMTok: 20, perSearch: 0.014 },
  'gemini-4-hydrogen': { inputPerMTok: 1.5, outputPerMTok: 7.5, perSearch: 0.014 },
};
const listOf = (p: AiProviderId) => Object.fromEntries(PROVIDERS[p].models.map((m) => [m, LIST[m]]));

/** A fresh browser: AI search is on, with OpenAI, Anthropic and Gemini keys saved, two models each. */
const demo = (): State['providers'] => {
  const at = new Date(Date.now() - 20 * 86400e3).toISOString();
  const saved = (models: string[], limit: number, hint: string): Saved => ({
    enabled: true, models: models.map((id) => ({ id, prices: null })), budget: { unit: 'usd', limit }, alertAt: [0.5, 0.8, 1],
    hint, setBy: 'admin@example.com', setAt: at, updatedBy: 'admin@example.com', updatedAt: at,
  });
  return {
    openai: saved(['gpt-5-mini', 'gpt-4.1-mini'], 25, 'x7Qa'),
    anthropic: saved(['claude-haiku-5-5', 'claude-sonnet-5-5'], 25, 'm2Rk'),
    gemini: saved(['gemini-3.8-flash', 'gemini-4-hydrogen'], 25, 'Lq9w'),
  };
};
const load = (): State => {
  const stored = localStorage.getItem(KEY);
  if (!stored) return { enabled: true, providers: demo() };
  try { return { enabled: false, providers: {}, ...(JSON.parse(stored) as Partial<State>) }; } catch { return { enabled: true, providers: demo() }; }
};
const save = (s: State) => localStorage.setItem(KEY, JSON.stringify(s));

export const aiSearchOn = () => load().enabled;

const month = () => new Date().toISOString().slice(0, 7);

function config(p: AiProviderId, s: Saved | undefined): AiProviderConfig {
  const label = AI_PROVIDERS.find((x) => x.id === p)!.label;
  const listPrices = { checkedOn: PROVIDERS[p].checkedOn, models: listOf(p) };
  if (!s) return { provider: p, label, configured: false, enabled: false, key: null, models: [], listPrices, budget: null, alertAt: [0.5, 0.8, 1], usage: { month: month(), used: 0, reserved: 0, alerted: [] }, suspended: null, updatedBy: null, updatedAt: null };
  // a little of the budget used already, so the usage bar shows something
  const used = s.budget.unit === 'usd' ? Math.round(s.budget.limit * 0.34 * 100) / 100 : Math.round(s.budget.limit * 0.34);
  return {
    provider: p, label, configured: true, enabled: s.enabled, key: { hint: s.hint, setBy: s.setBy, setAt: s.setAt },
    models: s.models.map((m) => ({ id: m.id, prices: m.prices ?? LIST[m.id] ?? null, priceSource: m.prices ? 'admin' : LIST[m.id] ? 'builtin' : null })), listPrices,
    budget: s.budget, alertAt: s.alertAt, usage: { month: month(), used, reserved: 0, alerted: s.alertAt.filter((a) => a <= 0.34) }, suspended: null, updatedBy: s.updatedBy, updatedAt: s.updatedAt,
  };
}

function view(): AiSearchInstall {
  const s = load();
  const agent = fixAgentKeyHint();
  return { enabled: aiSearchOn(), providers: AI_PROVIDERS.map((p) => config(p.id, s.providers[p.id])), githubAgentKey: agent ? { hint: agent } : null };
}

/** The provider models projects can pick: saved, enabled providers (AiSearchSettings.available). */
export function availableModels(): Array<{ provider: AiProviderId; label: string; models: string[] }> {
  const s = load();
  return AI_PROVIDERS.flatMap((p) => {
    const saved = s.providers[p.id];
    return saved?.enabled ? [{ provider: p.id, label: p.label, models: saved.models.map((m) => m.id) }] : [];
  });
}

const isProvider = (p: string | undefined): p is AiProviderId => AI_PROVIDERS.some((x) => x.id === p);

export function aiSearchInstallApi(method: string, parts: string[], body: unknown, email: string, admin: boolean): AiSearchInstall | AiProviderTest {
  if (!admin) throw new AiInstallMockError(403, 'Only admins can see what the install costs and manage budgets');
  const [, , what, provider, action] = parts; // install, ai-search, providers, {provider}, test
  const s = load();
  if (!what && method === 'GET') return view();
  if (!what && method === 'PATCH') {
    const enabled = (body as { enabled?: unknown })?.enabled;
    if (typeof enabled !== 'boolean') throw new AiInstallMockError(400, 'enabled must be true or false');
    save({ ...s, enabled });
    return view();
  }
  if (what !== 'providers' || !isProvider(provider)) throw new AiInstallMockError(404, 'Not found');
  const cur = s.providers[provider];
  const { label, keyPlaceholder } = AI_PROVIDERS.find((x) => x.id === provider)!;
  const known = PROVIDERS[provider];
  // useGithubAgentKey: the GitHub Agent's key, as the backend copies it (mock keys end in their hint)
  const shared = () => {
    if (provider !== 'anthropic') throw new AiInstallMockError(400, 'Only Anthropic can use the GitHub Agent’s key');
    const hint = fixAgentKeyHint();
    if (!hint) throw new AiInstallMockError(400, 'The GitHub Agent has no Claude API key saved');
    return `sk-ant-api03-githubagentkey000000${hint}`;
  };
  if (action === 'test' && method === 'POST') {
    const given = (body as { useGithubAgentKey?: boolean })?.useGithubAgentKey ? shared() : (body as { apiKey?: string })?.apiKey;
    if (!given && !cur) throw new AiInstallMockError(400, `No ${label} API key is saved`);
    return given?.includes('bad') ? { ok: false, error: known.rejected } : { ok: true, models: known.models };
  }
  if (!action && method === 'DELETE') {
    delete s.providers[provider];
    save(s);
    return view();
  }
  if (!action && method === 'PUT') {
    const b = (body ?? {}) as Partial<AiProviderInput>;
    const key = b.useGithubAgentKey ? shared() : b.apiKey?.trim();
    if (!cur && !key) throw new AiInstallMockError(400, `${label} needs an API key`);
    if (key !== undefined && !known.key.test(key)) throw new AiInstallMockError(400, `That doesn’t look like a valid ${label} API key (${keyPlaceholder})`);
    if (key?.includes('bad')) throw new AiInstallMockError(400, known.rejected);
    if (!b.models?.length) throw new AiInstallMockError(400, 'models must list 1 to 10 models');
    if (!b.budget || !(b.budget.limit > 0)) throw new AiInstallMockError(400, 'A monthly budget is required');
    const models = b.models.map((m) => ({ id: m.id.trim(), prices: m.prices ? { ...m.prices, perSearch: m.prices.perSearch ?? 0 } : null }));
    const unpriced = models.filter((m) => !m.prices && !LIST[m.id]).map((m) => m.id);
    if (b.budget.unit === 'usd' && unpriced.length) throw new AiInstallMockError(400, `WGO has no price for ${unpriced.join(', ')}. Enter its prices, or count the budget in tokens`);
    const at = new Date().toISOString();
    s.providers[provider] = {
      enabled: b.enabled ?? cur?.enabled ?? true, models, budget: b.budget, alertAt: b.alertAt ?? cur?.alertAt ?? [0.5, 0.8, 1],
      hint: key ? key.slice(-4) : cur!.hint, setBy: key ? email : cur!.setBy, setAt: key ? at : cur!.setAt, updatedBy: email, updatedAt: at,
    };
    save(s);
    return view();
  }
  throw new AiInstallMockError(405, 'Method not allowed');
}
