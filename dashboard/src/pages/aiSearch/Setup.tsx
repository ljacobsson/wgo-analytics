import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Loader2, Plus, Sparkles, X } from 'lucide-react';
import type { AiAnalysis, AiAutofill, AiAutofillCompetitor, AiProviderId, AiSearchSchedule, AiSearchSettings, AiSearchSettingsInput } from '../../api/contract';
import { AI_PROVIDERS } from '../../api/contract';
import { useAiAnalyses, useAiAnalysisEstimate, useAiAutofill, useAiSearchSettings, useSaveAiSearchSettings, useStartAiAnalysis, useStartAiAutofill } from '../../api/hooks';
import { fmtDateTime, fmtNum, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { Button, Card, CardHeader, ErrorState, Field, Segmented, Skeleton, Switch, useToast } from '../../ui/kit';
import { ANALYSIS_STATUS, usd } from './shared';

/**
 * A project's AI search settings (owners): monitoring on or off, the brand and competitors to look for in answers,
 * the models to ask, where to ask from, the schedule and an optional monthly cap; whether the agents' model reads the
 * answers, and looks in each run's answers for competitors to suggest; and analysing stored answers again.
 */

interface CompetitorDraft { id?: string; name: string; aliases: string; domains: string }
interface Draft {
  brand: string; aliases: string; domains: string; description: string; competitors: CompetitorDraft[]; classify: boolean; suggestCompetitors: boolean;
  models: string[]; // "provider:model"
  country: string; city: string;
  schedule: AiSearchSchedule; weekday: number; hour: number; tz: string;
  cap: string;
}

/** Cents to a tenth: "$0.015" for what one answer costs to read. */
const fineUsd = (n: number) => (n > 0 && n < 0.1 ? `$${n.toFixed(3)}` : usd(n));
const listOf = (s: string) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
const keyOf = (provider: string, model: string) => `${provider}:${model}`;

const draftOf = (s: AiSearchSettings): Draft => ({
  brand: s.brand, aliases: s.aliases.join(', '), domains: s.domains.join(', '), description: s.description, classify: s.classify, suggestCompetitors: s.suggestCompetitors,
  competitors: s.competitors.map((c) => ({ id: c.id, name: c.name, aliases: c.aliases.join(', '), domains: c.domains.join(', ') })),
  models: s.providers.filter((p) => p.enabled).map((p) => keyOf(p.provider, p.model)),
  country: s.location?.country ?? '', city: s.location?.city ?? '',
  schedule: s.schedule, weekday: s.weekday, hour: s.hour, tz: s.tz,
  cap: s.projectCapUsd == null ? '' : String(s.projectCapUsd),
});

function inputOf(d: Draft): Partial<AiSearchSettingsInput> | string {
  if (d.brand.trim().length > 100) return 'The brand is at most 100 characters';
  if (d.description.trim().length > 4000) return 'The description is at most 4,000 characters';
  const cap = d.cap.trim() ? Number(d.cap) : null;
  if (cap !== null && (!Number.isFinite(cap) || cap <= 0)) return 'The monthly cap is an amount in dollars, or empty for none';
  if (d.city.trim() && !d.country.trim()) return 'Give the country of the city';
  if (d.country.trim() && !/^[A-Za-z]{2}$/.test(d.country.trim())) return 'The country is a two-letter code, e.g. SE';
  if (d.models.length > 6) return 'Pick at most 6 models';
  const unnamed = d.competitors.find((c) => !c.name.trim() && (c.aliases.trim() || c.domains.trim()));
  if (unnamed) return 'Each competitor needs a name';
  return {
    brand: d.brand.trim(), aliases: listOf(d.aliases), domains: listOf(d.domains), description: d.description.trim(), classify: d.classify, suggestCompetitors: d.suggestCompetitors,
    competitors: d.competitors.filter((c) => c.name.trim()).map((c) => ({ ...(c.id ? { id: c.id } : {}), name: c.name.trim(), aliases: listOf(c.aliases), domains: listOf(c.domains) })),
    providers: d.models.map((k) => { const [provider, ...m] = k.split(':'); return { provider: provider as AiProviderId, model: m.join(':'), enabled: true }; }),
    location: d.country.trim() ? { country: d.country.trim().toUpperCase(), ...(d.city.trim() ? { city: d.city.trim() } : {}) } : null,
    schedule: d.schedule, weekday: d.weekday, hour: d.hour, tz: d.tz,
    projectCapUsd: cap,
  };
}

/** The fields of `input` that differ from what's saved, so a save doesn't resend (and re-check) the rest. */
function changed(input: Partial<AiSearchSettingsInput>, saved: AiSearchSettings): Partial<AiSearchSettingsInput> {
  const before = inputOf(draftOf(saved));
  if (typeof before === 'string') return input;
  return Object.fromEntries(Object.entries(input).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k as keyof typeof before])));
}

export function ProjectSetup() {
  const { project } = useProject();
  const settings = useAiSearchSettings(project.id);
  if (settings.isError) return <ErrorState error={settings.error} retry={() => settings.refetch()} />;
  if (!settings.data) return <div className="max-w-[920px] space-y-4"><Skeleton className="h-28" /><Skeleton className="h-96" /></div>;
  return <SetupForm s={settings.data} />;
}

function SetupForm({ s }: { s: AiSearchSettings }) {
  const { project } = useProject();
  const save = useSaveAiSearchSettings(project.id);
  const toast = useToast();
  const [d, setD] = useState<Draft>(() => draftOf(s));
  useEffect(() => { setD(draftOf(s)); }, [s]);
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const setComp = (i: number, p: Partial<CompetitorDraft>) => set({ competitors: d.competitors.map((c, j) => (j === i ? { ...c, ...p } : c)) });

  const input = inputOf(d);
  const problem = typeof input === 'string' ? input : null;
  const dirty = JSON.stringify(d) !== JSON.stringify(draftOf(s));

  const submit = () => {
    if (typeof input === 'string') return;
    save.mutate(changed(input, s), {
      onSuccess: () => toast({ title: 'AI search settings saved', tone: 'good' }),
      onError: (er) => toast({ title: 'Couldn’t save the settings', body: (er as Error).message, tone: 'bad' }),
    });
  };
  const flip = (enabled: boolean) => {
    // turning it on saves the form too, so what's checked is what's on screen
    const body = enabled && typeof input !== 'string' ? { ...changed(input, s), enabled } : { enabled };
    save.mutate(body, {
      onSuccess: () => toast({ title: enabled ? 'Monitoring is on' : 'Monitoring is off', body: enabled ? 'Questions are asked on the schedule, or now from the Questions tab.' : 'Nothing is asked for this project.', tone: 'good' }),
      onError: (er) => toast({ title: enabled ? 'Couldn’t turn monitoring on' : 'Couldn’t turn monitoring off', body: (er as Error).message, tone: 'bad' }),
    });
  };

  // models the install offers, plus ones picked earlier that it no longer does
  const offered = s.available.flatMap((a) => a.models.map((m) => ({ key: keyOf(a.provider, m), label: `${a.label} ${m}`, ok: true })));
  // providers whose web search can't be asked as from a place
  const placeless = s.available.filter((a) => AI_PROVIDERS.find((p) => p.id === a.provider)?.location === false).map((a) => a.label);
  const gone = d.models.filter((k) => !offered.some((o) => o.key === k)).map((k) => ({ key: k, label: k.replace(':', ' '), ok: false }));

  // filling in with AI: the brand and competitors as typed go along; what comes back fills the form, never saves it
  const autofill = useAiAutofill(project.id);
  const startAutofill = useStartAiAutofill(project.id);
  const fill = autofill.data ?? null;
  const filling = !!fill && (fill.status === 'queued' || fill.status === 'running');
  const [shownFill, setShownFill] = useState<string | null>(null);
  useEffect(() => { if (filling) setShownFill(fill.id); }, [filling, fill?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const cannotFill = !s.installEnabled ? 'AI search is off for this WGO' : !s.available.length ? 'No AI provider can be asked' : null;
  const askFill = () => startAutofill.mutate(
    { brand: d.brand.trim(), domains: listOf(d.domains), competitors: d.competitors.map((c) => c.name.trim()).filter(Boolean) },
    { onSuccess: (r) => setShownFill(r.id), onError: (er) => toast({ title: 'Couldn’t fill in with AI', body: (er as Error).message, tone: 'bad' }) },
  );
  const useBrand = (b: NonNullable<AiAutofill['brand']>) => set({
    ...(b.name ? { brand: b.name } : {}), ...(b.aliases.length ? { aliases: b.aliases.join(', ') } : {}),
    ...(b.domains.length ? { domains: b.domains.join(', ') } : {}), ...(b.description ? { description: b.description } : {}),
  });
  const addCompetitors = (cs: AiAutofillCompetitor[]) => {
    const have = new Set(d.competitors.map((c) => c.name.trim().toLowerCase()));
    const fresh = cs.filter((c) => !have.has(c.name.toLowerCase())).map((c) => ({ name: c.name, aliases: c.aliases.join(', '), domains: c.domains.join(', ') }));
    // an empty row left from "Add a competitor" is filled first
    const kept = d.competitors.filter((c) => c.id || c.name.trim() || c.aliases.trim() || c.domains.trim());
    set({ competitors: [...kept, ...fresh].slice(0, 20) });
  };

  return (
    <div className="max-w-[920px] space-y-4">
      <Card>
        <CardHeader title="Monitoring" sub="Asks AI assistants this project’s questions and records what they answer about the brand."
          right={<Switch checked={s.enabled} onChange={(v) => !save.isPending && flip(v)} label={<span className="text-[12.5px] text-fg">{s.enabled ? 'On' : 'Off'}</span>} />} />
        <div className="space-y-1.5 px-4 pb-4 text-[12.5px] text-muted">
          {!s.installEnabled && <p className="flex items-center gap-1.5 text-warn"><AlertTriangle size={13} />AI search is off for this WGO. An admin turns it on and adds a provider key.</p>}
          {s.installEnabled && !s.available.length && <p className="flex items-center gap-1.5 text-warn"><AlertTriangle size={13} />No AI provider can be asked: an admin adds a key, or raises a used-up budget.</p>}
          {s.suspended && <p className="flex items-center gap-1.5 text-warn"><AlertTriangle size={13} />Paused until next month: this project’s monthly cap is used up.</p>}
          <p>
            {s.enabled && s.nextRunAt ? `Next scheduled run ${fmtDateTime(s.nextRunAt)}. ` : s.enabled ? 'No schedule: runs start from the Questions tab. ' : ''}
            This month: {usd(s.usage.spentUsd)}{s.usage.capUsd != null ? ` of the ${usd(s.usage.capUsd)} cap` : ''}, WGO’s estimate from the providers’ prices.
          </p>
          <p className="text-faint">Only the questions and the search options (model, approximate location) are sent to the providers, never visitor data.</p>
        </div>
      </Card>

      <Card>
        <CardHeader title="What to look for" sub="An answer mentions the brand when it has the name, an alias or a domain as a whole word, in any case."
          right={<Button size="sm" disabled={!!cannotFill || filling || startAutofill.isPending} title={cannotFill ?? 'Looks the brand up on the web and suggests its details and competitors'} onClick={askFill}>
            {filling || startAutofill.isPending ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}Fill in with AI
          </Button>} />
        {fill && fill.id === shownFill && (
          <AutofillPanel fill={fill} d={d} onUseBrand={useBrand} onAdd={addCompetitors} onClose={() => setShownFill(null)} />
        )}
        <div className="grid gap-4 px-4 pb-4 sm:grid-cols-2">
          <Field label="Brand"><input className="field" value={d.brand} maxLength={100} placeholder="Acme Ceramics" onChange={(e) => set({ brand: e.target.value })} /></Field>
          <Field label="Other names" hint="Separated by commas, e.g. a short name or an old one."><input className="field" value={d.aliases} placeholder="Acme" onChange={(e) => set({ aliases: e.target.value })} /></Field>
          <Field label="Your domains" hint="Separated by commas. Subdomains count too: a citation of shop.example.com is yours when example.com is here.">
            <input className="field font-mono text-[12px]" value={d.domains} placeholder="example.com" onChange={(e) => set({ domains: e.target.value })} />
          </Field>
          <div className="sm:col-span-2">
            <Field label="Description" hint="What the brand is and offers, in a few sentences. Answers are checked against it for what they get wrong, and suggested questions start from it.">
              <textarea className="field min-h-[4.5rem]" maxLength={4000} value={d.description} onChange={(e) => set({ description: e.target.value })}
                placeholder="Acme Ceramics makes handmade stoneware mugs and bowls in Malmö, and ships across the EU." />
            </Field>
          </div>
        </div>
        <div className="space-y-2 border-t border-line px-4 py-4">
          <div className="text-[11.5px] font-medium text-muted">Competitors</div>
          {d.competitors.length > 0 && (
            <div className="grid grid-cols-[minmax(140px,1fr)_minmax(120px,1fr)_minmax(140px,1.2fr)_28px] gap-2 text-[11px] text-faint">
              <span>Name</span><span>Other names</span><span>Domains</span><span />
            </div>
          )}
          {d.competitors.map((c, i) => (
            <div key={c.id ?? `new-${i}`} className="grid grid-cols-[minmax(140px,1fr)_minmax(120px,1fr)_minmax(140px,1.2fr)_28px] items-center gap-2">
              <input className="field text-[12.5px]" value={c.name} placeholder="Name" aria-label="Competitor name" onChange={(e) => setComp(i, { name: e.target.value })} />
              <input className="field text-[12.5px]" value={c.aliases} placeholder="comma separated" aria-label={`Other names of ${c.name || 'the competitor'}`} onChange={(e) => setComp(i, { aliases: e.target.value })} />
              <input className="field font-mono text-[12px]" value={c.domains} placeholder="rival.com" aria-label={`Domains of ${c.name || 'the competitor'}`} onChange={(e) => setComp(i, { domains: e.target.value })} />
              <button className="grid h-7 w-7 place-items-center rounded-md text-faint hover:bg-[var(--hl)] hover:text-fg cursor-pointer" aria-label={`Remove ${c.name || 'competitor'}`}
                onClick={() => set({ competitors: d.competitors.filter((_, j) => j !== i) })}><X size={14} /></button>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-3">
            {d.competitors.length < 20 && <Button size="sm" variant="ghost" onClick={() => set({ competitors: [...d.competitors, { name: '', aliases: '', domains: '' }] })}><Plus size={13} />Add a competitor</Button>}
            <span className="text-[11.5px] text-faint">Citations of a competitor’s domains are counted as theirs on the Visibility tab.</span>
          </div>
        </div>
      </Card>

      <Card>
        <CardHeader title="How to ask" sub="Each run asks every question once of each model picked here." />
        <div className="space-y-4 px-4 pb-4">
          <div className="space-y-1.5">
            <div className="text-[11.5px] font-medium text-muted">Models</div>
            {offered.length + gone.length === 0 ? <p className="text-[12.5px] text-faint">No models yet: an admin adds a provider key with the models projects may use.</p> : (
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {[...offered, ...gone].map((o) => (
                  <label key={o.key} className="flex items-center gap-2 text-[12.5px]">
                    <input type="checkbox" checked={d.models.includes(o.key)}
                      onChange={(e) => set({ models: e.target.checked ? [...d.models, o.key] : d.models.filter((k) => k !== o.key) })} />
                    <span className="font-mono text-[12px]">{o.label}</span>{!o.ok && <span className="text-[11.5px] text-warn">not available now</span>}
                  </label>
                ))}
              </div>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-[120px_1fr]">
            <Field label="Ask from country"><input className="field uppercase" value={d.country} maxLength={2} placeholder="SE" onChange={(e) => set({ country: e.target.value })} /></Field>
            <Field label="City (optional)" hint={`Providers search as someone there. A question with its own market is asked from that country.${placeless.length ? ` ${placeless.join(' and ')} can’t be asked from a place: ${placeless.length > 1 ? 'they answer' : 'it answers'} as from nowhere in particular.` : ''}`}><input className="field" value={d.city} placeholder="Stockholm" onChange={(e) => set({ city: e.target.value })} /></Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-[auto_1fr_1fr_1.4fr] sm:items-end">
            <div className="space-y-1">
              <div className="text-[11.5px] font-medium text-muted">Schedule</div>
              <Segmented<AiSearchSchedule> value={d.schedule} onChange={(v) => set({ schedule: v })}
                options={[{ value: 'off', label: 'Off' }, { value: 'daily', label: 'Daily' }, { value: 'weekly', label: 'Weekly' }]} />
            </div>
            {d.schedule === 'weekly' ? (
              <Field label="Day">
                <select className="field" value={d.weekday} onChange={(e) => set({ weekday: Number(e.target.value) })}>
                  {['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((w, i) => <option key={w} value={i}>{w}</option>)}
                </select>
              </Field>
            ) : <span className="hidden sm:block" />}
            <Field label="At">
              <select className="field" value={d.hour} disabled={d.schedule === 'off'} onChange={(e) => set({ hour: Number(e.target.value) })}>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
              </select>
            </Field>
            <Field label="Time zone"><input className="field" value={d.tz} disabled={d.schedule === 'off'} onChange={(e) => set({ tz: e.target.value })} /></Field>
          </div>
          <Field label="Monthly cap for this project ($, optional)" hint="On top of the providers’ budgets, which an admin sets for all projects together. When it’s used up, nothing more is asked for this project until next month.">
            <input className="field tnum max-w-[200px]" inputMode="decimal" value={d.cap} placeholder="none" onChange={(e) => set({ cap: e.target.value })} />
          </Field>
        </div>
      </Card>

      <Card>
        <CardHeader title="Reading the answers"
          sub="The agents’ model reads each new answer that mentions you or a competitor: whether it recommends each, in what tone, and what it may get wrong or leave out about you against the description."
          right={<Switch checked={d.classify} onChange={(v) => set({ classify: v })} label={<span className="text-[12.5px] text-fg">{d.classify ? 'On' : 'Off'}</span>} />} />
        <div className="space-y-1.5 px-4 pb-4 text-[12.5px] text-muted">
          <p>
            {s.analysisModel.label}: {s.analysisModel.perAnswerUsd != null ? `about ${fineUsd(s.analysisModel.perAnswerUsd)} an answer, counted towards this project’s monthly cap` : 'WGO has no price for this model, so its cost isn’t counted'}.
            {' '}An answer that mentions nobody isn’t sent: it recommends nobody.
          </p>
          <p className="text-faint">Only the question, the answer and the brand’s names and description are sent to the model, never visitor data. What it says is kept only with quotes found word for word in the answer.</p>
          {d.classify && !d.description.trim() && <p className="flex items-center gap-1.5 text-warn"><AlertTriangle size={13} />Describe the brand above to find what answers get wrong about it.</p>}
        </div>
      </Card>

      <Card>
        <CardHeader title="Suggesting competitors"
          sub="After each run, the agents’ model reads its answers for other businesses they name, ones you could add as competitors. The Visibility tab shows them, with how many answers named each."
          right={<Switch checked={d.suggestCompetitors} onChange={(v) => set({ suggestCompetitors: v })} label={<span className="text-[12.5px] text-fg">{d.suggestCompetitors ? 'On' : 'Off'}</span>} />} />
        <div className="space-y-1.5 px-4 pb-4 text-[12.5px] text-muted">
          <p>
            {s.analysisModel.label}: {s.analysisModel.perRunScanUsd != null ? `about ${fineUsd(s.analysisModel.perRunScanUsd)} a run, counted towards this project’s monthly cap` : 'WGO has no price for this model, so its cost isn’t counted'}.
          </p>
          <p className="text-faint">Only the questions, the answers and the brand’s and competitors’ names and description are sent to the model, never visitor data. A business is suggested only when its name is in the answers; WGO counts the answers that name it itself.</p>
        </div>
      </Card>

      {/* one save for the cards above; it stays in view while the form is changed */}
      <Card className={dirty ? 'sticky bottom-3 z-10 shadow-lg' : ''}>
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          {problem && dirty ? <span className="text-[12px] text-warn">{problem}</span>
            : <span className="text-[12px] text-faint">{s.updatedBy && s.updatedAt ? `Changed by ${s.updatedBy} ${relTime(s.updatedAt)}.` : ''}</span>}
          <span className="ml-auto flex gap-2">
            {dirty && <Button variant="ghost" disabled={save.isPending} onClick={() => setD(draftOf(s))}>Undo</Button>}
            <Button variant="primary" disabled={!dirty || !!problem || save.isPending} onClick={submit}>Save</Button>
          </span>
        </div>
      </Card>

      <AnalysesCard s={s} dirty={dirty} />
    </div>
  );
}

const DAY = 86400e3;
const RANGES = [7, 30, 90, 400];
const date = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const liveAnalysis = (a: AiAnalysis) => a.status === 'queued' || a.status === 'running';

/** Reading stored answers again with the saved settings (and optionally the model), and the latest analyses. */
function AnalysesCard({ s, dirty }: { s: AiSearchSettings; dirty: boolean }) {
  const { project } = useProject();
  const toast = useToast();
  const [days, setDays] = useState(30);
  const [classify, setClassify] = useState(false);
  const range = useMemo(() => {
    const to = Math.floor(Date.now() / 60e3) * 60e3;
    return { from: new Date(to - days * DAY).toISOString(), to: new Date(to).toISOString() };
  }, [days]);
  const est = useAiAnalysisEstimate(project.id, { ...range, classify }, s.installEnabled);
  const list = useAiAnalyses(project.id);
  const start = useStartAiAnalysis(project.id);
  const going = list.data?.some((a) => a.kind === 'range' && liveAnalysis(a));
  const e = est.data;
  const go = () => start.mutate({ ...range, classify }, {
    onSuccess: () => toast({ title: 'Analysing the answers again', body: 'The reports update as it goes.', tone: 'good' }),
    onError: (er) => toast({ title: 'Couldn’t start the analysis', body: (er as Error).message, tone: 'bad' }),
  });
  return (
    <Card>
      <CardHeader title="Analyse answers again"
        sub="Reads the stored answers again with the saved settings: a competitor, other name or domain added since is found in earlier answers. Earlier analyses are kept." />
      <div className="space-y-3 px-4 pb-4">
        <div className="flex flex-wrap items-end gap-4">
          <Field label="Answers from">
            <select className="field !w-auto" value={days} onChange={(ev) => setDays(Number(ev.target.value))}>
              {RANGES.map((n) => <option key={n} value={n}>the last {n} days</option>)}
            </select>
          </Field>
          <label className="flex h-9 items-center gap-2 text-[12.5px]">
            <input type="checkbox" checked={classify} onChange={(ev) => setClassify(ev.target.checked)} />Also have the agents’ model read them
          </label>
          <Button variant="primary" className="ml-auto" disabled={!s.installEnabled || !e?.answers || going || dirty || start.isPending} onClick={go}>Analyse</Button>
        </div>
        <p className="text-[12.5px] text-muted">
          {dirty ? <span className="text-warn">Save the settings first: answers are analysed with the saved ones.</span>
            : going ? 'An analysis is going: one runs at a time.'
            : !e ? 'Counting the answers…'
            : !e.answers ? 'No answers in this range.'
            : <>
              {fmtNum(e.answers)} answers{e.unavailable ? `, ${fmtNum(e.unavailable)} of them without a stored response (they stay as they are)` : ''}. Reading them again costs nothing.
              {classify && (e.toClassify
                ? ` ${fmtNum(e.toClassify)} mention you or a competitor and go to ${e.model}: ${e.estimateUsd != null ? `about ${usd(e.estimateUsd)}, counted towards this project’s monthly cap` : 'WGO has no price for this model, so the cost isn’t counted'}.`
                : ' None mentions you or a competitor, so the model isn’t asked.')}
            </>}
        </p>
        {!!list.data?.length && (
          <div className="divide-y divide-line/60 border-t border-line">
            {list.data.map((a) => (
              <div key={a.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2 text-[12.5px]">
                <span className="min-w-[220px] flex-1">
                  {a.kind === 'run' ? 'A run’s answers, read by the model' : `Answers from ${date(a.from!)} to ${date(a.to!)}${a.classify ? ', also read by the model' : ''}`}
                </span>
                <span className={a.status === 'failed' ? 'text-bad' : a.status === 'partial' ? 'text-warn' : liveAnalysis(a) ? 'text-accent' : 'text-muted'}>{ANALYSIS_STATUS[a.status]}</span>
                <span className="tnum text-muted">
                  {fmtNum(a.counts.done)} of {fmtNum(a.counts.total)}{a.classify ? `, ${fmtNum(a.counts.classified)} read` : ''}{a.counts.skipped ? `, ${fmtNum(a.counts.skipped)} skipped` : ''}{a.counts.failed ? `, ${fmtNum(a.counts.failed)} not read` : ''}
                </span>
                {a.costUsd != null && a.classify && <span className="tnum text-faint">{usd(a.costUsd)}</span>}
                <span className="text-faint">{relTime(a.createdAt)}</span>
                {a.error && <span className="basis-full text-[12px] text-muted">{a.error}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}

/** What filling in with AI found: the brand's details to use, and competitors to add to the form. */
function AutofillPanel({ fill, d, onUseBrand, onAdd, onClose }: {
  fill: AiAutofill; d: Draft; onUseBrand: (b: NonNullable<AiAutofill['brand']>) => void; onAdd: (cs: AiAutofillCompetitor[]) => void; onClose: () => void;
}) {
  const listed = new Set(d.competitors.map((c) => c.name.trim().toLowerCase()));
  const b = fill.brand;
  const brandUsed = !!b && (!b.name || d.brand === b.name) && (!b.description || d.description === b.description)
    && (!b.aliases.length || d.aliases === b.aliases.join(', ')) && (!b.domains.length || d.domains === b.domains.join(', '));
  const open = fill.competitors.filter((c) => !listed.has(c.name.toLowerCase()));
  const full = d.competitors.filter((c) => c.name.trim()).length >= 20;
  const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };

  return (
    <div className="mx-4 mb-4 rounded-lg border border-line bg-[var(--hl)] text-[12.5px]">
      <div className="flex items-start gap-3 px-3.5 py-2.5">
        <p className="min-w-0 flex-1 text-muted">
          {fill.status === 'queued' || fill.status === 'running'
            ? <span className="inline-flex items-center gap-1.5"><Loader2 size={13} className="animate-spin" />Asking {fill.label} with web search. This takes up to a minute.</span>
            : fill.status === 'failed' ? <span className="text-bad">{fill.error ?? 'It didn’t work.'} </span>
              : <>Found with {fill.label} and web search{fill.costUsd != null ? `, for about ${fineUsd(fill.costUsd)}` : ''}. Check it, then save the settings: nothing is saved until you do.</>}
        </p>
        <button className="shrink-0 cursor-pointer rounded p-0.5 text-faint hover:text-fg" aria-label="Close" onClick={onClose}><X size={14} /></button>
      </div>
      {fill.status === 'done' && (
        <div className="divide-y divide-line border-t border-line">
          {b && (
            <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-3.5 py-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div><span className="font-medium">{b.name || d.brand}</span>
                  {b.aliases.length > 0 && <span className="text-muted">, also {b.aliases.join(', ')}</span>}
                  {b.domains.length > 0 && <span className="ml-2 font-mono text-[11.5px] text-faint">{b.domains.join(', ')}</span>}
                </div>
                {b.description && <p className="text-muted">{b.description}</p>}
              </div>
              {brandUsed
                ? <span className="inline-flex items-center gap-1 text-[12px] text-good"><Check size={13} />In the form</span>
                : <Button size="sm" onClick={() => onUseBrand(b)}>Use for the brand</Button>}
            </div>
          )}
          {fill.competitors.length > 0 ? (
            <div className="px-3.5 py-3">
              <div className="mb-2 flex items-center justify-between gap-3">
                <span className="font-medium">Competitors</span>
                {open.length > 1 && <Button size="sm" variant="ghost" disabled={full} onClick={() => onAdd(open)}><Plus size={13} />Add all {open.length}</Button>}
              </div>
              <ul className="space-y-2">
                {fill.competitors.map((c) => (
                  <li key={c.name} className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <span>{c.name}</span>
                      {c.domains.length > 0 && <span className="ml-2 font-mono text-[11.5px] text-faint">{c.domains.join(', ')}</span>}
                      {c.why && <p className="text-[12px] text-muted">{c.why}</p>}
                    </div>
                    {listed.has(c.name.toLowerCase())
                      ? <span className="inline-flex shrink-0 items-center gap-1 text-[12px] text-good"><Check size={13} />Added</span>
                      : <Button size="sm" variant="ghost" className="shrink-0" disabled={full} onClick={() => onAdd([c])}><Plus size={13} />Add</Button>}
                  </li>
                ))}
              </ul>
            </div>
          ) : <p className="px-3.5 py-3 text-muted">No competitors found besides the ones listed.</p>}
          {fill.sources.length > 0 && (
            <p className="px-3.5 py-2 text-[11.5px] text-faint">
              Sources: {fill.sources.map((u, i) => <span key={u}>{i > 0 && ', '}<a className="hover:text-accent hover:underline" href={u} target="_blank" rel="noreferrer noopener">{host(u)}</a></span>)}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
