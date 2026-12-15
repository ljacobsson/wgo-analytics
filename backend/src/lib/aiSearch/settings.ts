import { randomUUID } from 'node:crypto';
import type { AiCompetitor, AiLocation, AiProviderId, AiSearchSettings, AiSearchSettingsInput } from '../../contract';
import { query } from '../db';
import { estimateCost } from '../fixAgent/agent';
import { effectiveConfig, modelLabel } from '../fixConfig';
import { HttpError } from '../http';
import { aiSearchOn } from '../installSettings';
import { lastSlot, nextSlot, siteOrigin, validTz } from '../siteReviews';
import { CLASSIFY_ESTIMATE } from './classify';
import { SCAN_ESTIMATE } from './scan';
import { monthOf, providerRows, providerScopeOf, providerUsable } from './install';
import { isProviderId, providerInfo } from './providers';

/**
 * A project's AI search setup (ai_search_settings): owners change it, members read it. Turning it on needs the install
 * switch, a brand and a provider model the install has a key for. Nothing is asked here: the schedule only says when.
 */

interface Row {
  enabled: boolean;
  brand: string | null;
  aliases: string[] | null;
  domains: string[] | null;
  description: string | null;
  markets: string[] | null;
  languages: string[] | null;
  location: AiLocation | null;
  segments: string | null;
  competitors: AiCompetitor[] | null;
  providers: AiSearchSettingsInput['providers'] | null;
  schedule: AiSearchSettingsInput['schedule'];
  weekday: number;
  hour: number;
  tz: string;
  last_slot: Date | null;
  project_cap_usd: number | null;
  classify: boolean | null;
  suggest_competitors: boolean | null;
  month: string | null;
  month_spent_usd: number;
  suspended_at: Date | null;
  suspended_reason: string | null;
  updated_by: string | null;
  updated_at: Date | null;
}
type Input = Omit<AiSearchSettingsInput, 'competitors'> & { competitors: AiCompetitor[] };

const DEFAULTS: Input = {
  enabled: false, brand: '', aliases: [], domains: [], description: '', markets: [], languages: [], location: null, segments: '',
  competitors: [], providers: [], schedule: 'off', weekday: 1, hour: 6, tz: 'UTC', projectCapUsd: null, classify: false,
  suggestCompetitors: true,
};
const MAX_PROVIDERS = 6, MAX_COMPETITORS = 20, MAX_LIST = 10, MAX_CAP_USD = 1_000_000;

const rowOf = async (pid: string) => (await query<Row>('SELECT * FROM ai_search_settings WHERE project_id = $1', [pid]))[0];

function inputOf(r: Row): Input {
  return {
    enabled: r.enabled, brand: r.brand ?? '', aliases: r.aliases ?? [], domains: r.domains ?? [], description: r.description ?? '',
    markets: r.markets ?? [], languages: r.languages ?? [], location: r.location, segments: r.segments ?? '', competitors: r.competitors ?? [],
    providers: r.providers ?? [], schedule: r.schedule, weekday: r.weekday, hour: r.hour, tz: r.tz,
    projectCapUsd: r.project_cap_usd == null ? null : Number(r.project_cap_usd), classify: !!r.classify,
    suggestCompetitors: r.suggest_competitors !== false,
  };
}

/** The project's site host, the default domain. */
export async function siteHost(pid: string): Promise<string | null> {
  const origin = await siteOrigin(pid);
  try {
    return origin ? new URL(origin).hostname.replace(/^www\./, '') : null;
  } catch {
    return null;
  }
}

/** A cap suspension holds for its month only. */
function capSuspension(r: Row | undefined, now: number): AiSearchSettings['suspended'] {
  if (!r?.suspended_at) return null;
  if (r.suspended_reason === 'cap' && monthOf(r.suspended_at.getTime()) !== monthOf(now)) return null;
  return { at: r.suspended_at.toISOString(), reason: r.suspended_reason ?? 'cap' };
}

const scheduleOf = (s: Input) => ({ schedule: s.schedule, weekday: s.weekday, monthday: 1, hour: s.hour, tz: s.tz });

/** GET …/ai-search/settings */
export async function getSettings(pid: string, now = Date.now()): Promise<AiSearchSettings> {
  const [r, installEnabled, providers, host, cfg] = await Promise.all([rowOf(pid), aiSearchOn(), providerScopeOf(pid).then(providerRows), siteHost(pid), effectiveConfig(pid)]);
  const s = r ? inputOf(r) : { ...DEFAULTS, domains: host ? [host] : [] };
  const month = monthOf(now);
  const next = s.enabled && installEnabled ? nextSlot(scheduleOf(s), now) : null;
  return {
    ...s,
    installEnabled,
    available: providers.filter((p) => isProviderId(p.provider) && providerUsable(p, now))
      .map((p) => ({ provider: p.provider as AiProviderId, label: providerInfo(p.provider as AiProviderId).label, models: p.models.map((m) => m.id) })),
    usage: { month, spentUsd: r && r.month === month ? Number(r.month_spent_usd) : 0, capUsd: s.projectCapUsd },
    suspended: capSuspension(r, now),
    nextRunAt: next == null ? null : new Date(next).toISOString(),
    analysisModel: {
      label: modelLabel(cfg.provider, cfg.modelId), perAnswerUsd: estimateCost(cfg.modelId, CLASSIFY_ESTIMATE), perRunScanUsd: estimateCost(cfg.modelId, SCAN_ESTIMATE),
    },
    updatedBy: r?.updated_by ?? null,
    updatedAt: r?.updated_at?.toISOString() ?? null,
  };
}

// ---------------------------------------------------------------- validation

function text(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string') throw new HttpError(400, `${what} must be text`);
  const t = v.trim();
  if (t.length > max) throw new HttpError(400, `${what} is at most ${max} characters`);
  return t;
}

function list<T>(v: unknown, what: string, max: number, each: (x: unknown) => T): T[] {
  if (!Array.isArray(v)) throw new HttpError(400, `${what} must be a list`);
  if (v.length > max) throw new HttpError(400, `${what}: at most ${max}`);
  const out = v.map(each);
  return out.filter((x, i) => !out.slice(0, i).some((y) => JSON.stringify(y) === JSON.stringify(x)));
}

/** A host name from a domain or URL: "https://www.Example.com/x" → "www.example.com". */
export function domain(v: unknown): string {
  const raw = typeof v === 'string' ? v.trim() : '';
  let host = '';
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/\.$/, '');
  } catch { /* below */ }
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || host.length > 253) throw new HttpError(400, `"${raw.slice(0, 60)}" isn’t a domain`);
  return host;
}

export const country = (v: unknown): string => {
  const c = typeof v === 'string' ? v.trim().toUpperCase() : '';
  if (!/^[A-Z]{2}$/.test(c)) throw new HttpError(400, `"${String(v).slice(0, 20)}" isn’t a two-letter country code (ISO 3166), e.g. SE`);
  return c;
};

export const language = (v: unknown): string => {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(t)) throw new HttpError(400, `"${t.slice(0, 20)}" isn’t a language tag, e.g. sv or en-GB`);
  const [lang, region] = t.split('-');
  return region ? `${lang.toLowerCase()}-${region.length === 2 ? region.toUpperCase() : region}` : lang.toLowerCase();
};

function location(v: unknown): AiLocation | null {
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'location must be {country, region?, city?} or null');
  const o = v as Record<string, unknown>;
  const out: AiLocation = { country: country(o.country) };
  if (o.region != null && o.region !== '') out.region = text(o.region, 'location.region', 100);
  if (o.city != null && o.city !== '') out.city = text(o.city, 'location.city', 100);
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function competitor(v: unknown): AiCompetitor {
  if (typeof v !== 'object' || !v) throw new HttpError(400, 'Each competitor must be {name, aliases, domains}');
  const o = v as Record<string, unknown>;
  const name = text(o.name, 'A competitor’s name', 100);
  if (!name) throw new HttpError(400, 'Each competitor needs a name');
  return {
    id: typeof o.id === 'string' && UUID.test(o.id) ? o.id.toLowerCase() : randomUUID(),
    name,
    aliases: o.aliases === undefined ? [] : list(o.aliases, `${name}: aliases`, MAX_LIST, (x) => text(x, 'An alias', 100)).filter(Boolean),
    domains: o.domains === undefined ? [] : list(o.domains, `${name}: domains`, MAX_LIST, domain),
  };
}

const int = (v: unknown, min: number, max: number, what: string): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new HttpError(400, `${what} must be a whole number from ${min} to ${max}`);
  return v;
};

/** PATCH …/ai-search/settings (owners): a partial AiSearchSettingsInput. */
export async function saveSettings(pid: string, email: string, body: Partial<AiSearchSettingsInput>, now = Date.now()): Promise<AiSearchSettings> {
  if (typeof body !== 'object' || !body) throw new HttpError(400, 'Send the settings to change as JSON');
  const r = await rowOf(pid);
  const cur = r ? inputOf(r) : { ...DEFAULTS, domains: (await siteHost(pid).then((h) => (h ? [h] : []))) };
  const next: Input = { ...cur };

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false');
    next.enabled = body.enabled;
  }
  if (body.brand !== undefined) next.brand = text(body.brand, 'brand', 100);
  if (body.aliases !== undefined) next.aliases = list(body.aliases, 'aliases', MAX_LIST, (x) => text(x, 'An alias', 100)).filter(Boolean);
  if (body.domains !== undefined) next.domains = list(body.domains, 'domains', MAX_LIST, domain);
  if (body.description !== undefined) next.description = text(body.description, 'description', 4000);
  if (body.markets !== undefined) next.markets = list(body.markets, 'markets', MAX_LIST, country);
  if (body.languages !== undefined) next.languages = list(body.languages, 'languages', MAX_LIST, language);
  if (body.location !== undefined) next.location = location(body.location);
  if (body.segments !== undefined) next.segments = text(body.segments, 'segments', 2000);
  if (body.competitors !== undefined) next.competitors = list(body.competitors, 'competitors', MAX_COMPETITORS, competitor);
  if (body.schedule !== undefined) {
    if (!['off', 'daily', 'weekly'].includes(body.schedule as string)) throw new HttpError(400, 'schedule must be off, daily or weekly');
    next.schedule = body.schedule;
  }
  if (body.weekday !== undefined) next.weekday = int(body.weekday, 0, 6, 'weekday');
  if (body.hour !== undefined) next.hour = int(body.hour, 0, 23, 'hour');
  if (body.tz !== undefined) next.tz = validTz(body.tz);
  if (body.classify !== undefined) {
    if (typeof body.classify !== 'boolean') throw new HttpError(400, 'classify must be true or false');
    next.classify = body.classify;
  }
  if (body.suggestCompetitors !== undefined) {
    if (typeof body.suggestCompetitors !== 'boolean') throw new HttpError(400, 'suggestCompetitors must be true or false');
    next.suggestCompetitors = body.suggestCompetitors;
  }
  if (body.projectCapUsd !== undefined) {
    const c = body.projectCapUsd;
    if (c !== null && (typeof c !== 'number' || !Number.isFinite(c) || c <= 0 || c > MAX_CAP_USD)) throw new HttpError(400, `projectCapUsd must be null or more than 0 and at most ${MAX_CAP_USD}`);
    next.projectCapUsd = c === null ? null : Math.round(c * 100) / 100;
  }

  const installed = await providerScopeOf(pid).then(providerRows);
  if (body.providers !== undefined) {
    next.providers = list(body.providers, 'providers', MAX_PROVIDERS, (x) => {
      const o = (x ?? {}) as { provider?: unknown; model?: unknown; enabled?: unknown };
      const provider = typeof o.provider === 'string' ? o.provider : '';
      const model = typeof o.model === 'string' ? o.model.trim() : '';
      const row = installed.find((p) => p.provider === provider);
      if (!isProviderId(provider) || !row) throw new HttpError(400, `This WGO has no key for ${provider.slice(0, 40) || 'that provider'}`);
      if (!row.models.some((m) => m.id === model)) throw new HttpError(400, `${providerInfo(provider).label} model ${model.slice(0, 60)} isn’t one this WGO offers (${row.models.map((m) => m.id).join(', ')})`);
      if (o.enabled !== undefined && typeof o.enabled !== 'boolean') throw new HttpError(400, 'providers[].enabled must be true or false');
      return { provider, model, enabled: o.enabled ?? true };
    });
    const seen = new Set<string>();
    for (const p of next.providers) {
      const k = `${p.provider}/${p.model}`;
      if (seen.has(k)) throw new HttpError(400, `${k} is listed twice`);
      seen.add(k);
    }
  }

  if (next.enabled) {
    if (!(await aiSearchOn())) throw new HttpError(409, 'AI search is off for this WGO. An admin turns it on on the AI search page');
    if (!next.brand) throw new HttpError(400, 'Enter the brand to look for in answers first');
    const usable = installed.filter((p) => providerUsable(p, now));
    if (!next.providers.some((x) => x.enabled && usable.some((p) => p.provider === x.provider && p.models.some((m) => m.id === x.model)))) {
      throw new HttpError(400, 'Pick at least one provider model to ask first');
    }
  }

  // a changed schedule counts from now: the slot that just passed doesn't run
  const scheduleChanged = !r || next.schedule !== cur.schedule || next.weekday !== cur.weekday || next.hour !== cur.hour || next.tz !== cur.tz;
  const slot = scheduleChanged ? (next.schedule !== 'off' ? lastSlot(scheduleOf(next), now) : null) : r?.last_slot?.getTime() ?? null;
  // a cap suspension lifts when the cap leaves room (or goes)
  const spent = r && r.month === monthOf(now) ? Number(r.month_spent_usd) : 0;
  const liftCap = r?.suspended_reason === 'cap' && (next.projectCapUsd === null || next.projectCapUsd > spent);

  await query(
    `INSERT INTO ai_search_settings (project_id, enabled, brand, aliases, domains, description, markets, languages, location, segments,
       competitors, providers, schedule, weekday, hour, tz, last_slot, project_cap_usd, classify, suggest_competitors, updated_by, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11::jsonb, $12::jsonb, $13, $14, $15, $16, $17, $18, $21, $22, $19, now())
     ON CONFLICT (project_id) DO UPDATE SET enabled = EXCLUDED.enabled, brand = EXCLUDED.brand, aliases = EXCLUDED.aliases,
       domains = EXCLUDED.domains, description = EXCLUDED.description, markets = EXCLUDED.markets, languages = EXCLUDED.languages,
       location = EXCLUDED.location, segments = EXCLUDED.segments, competitors = EXCLUDED.competitors, providers = EXCLUDED.providers,
       schedule = EXCLUDED.schedule, weekday = EXCLUDED.weekday, hour = EXCLUDED.hour, tz = EXCLUDED.tz, last_slot = EXCLUDED.last_slot,
       project_cap_usd = EXCLUDED.project_cap_usd, classify = EXCLUDED.classify,
       suggest_competitors = EXCLUDED.suggest_competitors, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at,
       suspended_at = CASE WHEN $20 THEN NULL ELSE ai_search_settings.suspended_at END,
       suspended_reason = CASE WHEN $20 THEN NULL ELSE ai_search_settings.suspended_reason END`,
    [
      pid, next.enabled, next.brand || null, JSON.stringify(next.aliases), JSON.stringify(next.domains), next.description || null,
      JSON.stringify(next.markets), JSON.stringify(next.languages), next.location ? JSON.stringify(next.location) : null, next.segments || null,
      JSON.stringify(next.competitors), JSON.stringify(next.providers), next.schedule, next.weekday, next.hour, next.tz,
      slot == null ? null : new Date(slot), next.projectCapUsd, email, liftCap, next.classify, next.suggestCompetitors,
    ],
  );
  return getSettings(pid, now);
}
