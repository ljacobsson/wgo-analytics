import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowUp, Check } from 'lucide-react';
import type { DatasetListItem, SummaryConfig, SummaryInput, SummaryRange, SummarySectionConfig, SummarySectionDef, SummarySectionId, SummarySources } from '../../api/contract';
import { SUMMARY_PRESETS, SUMMARY_RANGES, SUMMARY_SECTIONS } from '../../api/contract';
import { useDatasets, useMe, useMembers, useSaveSummary, useStartSummaryRun, useSummary, useSummaryPreview, useSummarySources } from '../../api/hooks';
import { cn } from '../../lib/format';
import { useProject } from '../../lib/project';
import { navigate, pageHref, useRoute } from '../../lib/router';
import { periodLabel, summaryWindows } from '../../lib/summaries/window';
import { Button, Card, ErrorState, Field, Segmented, Skeleton, useToast } from '../../ui/kit';
import { WEEKDAYS } from './schedule';
import { ReportView } from './SummaryReport';
import { CustomSectionEditor, newCustomItem } from './CustomSection';

const STEPS = ['Focus', 'Metrics', 'Period', 'Schedule and delivery', 'Review'] as const;
const DAY = 86_400_000;
const browserTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
const zones = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return ['UTC']; } })();
const def = (id: SummarySectionId) => SUMMARY_SECTIONS.find((s) => s.id === id)!;
const defaults = (d: SummarySectionDef, datasets?: DatasetListItem[]): SummarySectionConfig => (d.id === 'custom'
  ? { id: 'custom', metrics: [], charts: [], items: [newCustomItem(datasets)] }
  : { id: d.id, metrics: d.metrics.filter((m) => m.default).map((m) => m.id), charts: d.charts.filter((c) => c.default).map((c) => c.id) });
const presetName = (p: { label: string }) => `${p.label} summary`;
const available = (src: SummarySources | undefined, id: SummarySectionId) => src?.sections[id]?.available ?? true;
/** Keep the catalog's order for picked ids (the report shows them in that order unless moved). */
const inOrder = (ids: string[], all: ReadonlyArray<{ id: string }>) => all.map((x) => x.id).filter((x) => ids.includes(x));

function Check2({ checked, disabled, onChange, label, hint }: { checked: boolean; disabled?: boolean; onChange: (b: boolean) => void; label: string; hint?: string | null }) {
  return (
    <label className={cn('flex items-start gap-2.5 py-1', disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer')}>
      <input type="checkbox" className="mt-[3px] accent-[var(--accent)]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0"><span className="text-[13px]">{label}</span>{hint && <span className="block text-[11.5px] text-faint">{hint}</span>}</span>
    </label>
  );
}

/** Creates or edits an executive summary in five steps; the last one previews the report. */
export function SummaryWizard({ id, preset }: { id: string | null; preset?: string | null }) {
  const { project } = useProject();
  const route = useRoute();
  const toast = useToast();
  const me = useMe();
  const sources = useSummarySources(project.id);
  const existing = useSummary(project.id, id);
  const members = useMembers(project.id);
  const datasets = useDatasets(project.id);
  const save = useSaveSummary(project.id);
  const start = useStartSummaryRun(project.id);
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<SummaryInput | null>(null);
  const [error, setError] = useState('');

  // start from the saved summary, or from the preset the list linked to
  useEffect(() => {
    if (draft) return;
    if (id) { if (existing.data) { const { name, config, schedule, weekday, monthday, hour, recipients } = existing.data; setDraft({ name, config, schedule, weekday, monthday, hour, recipients }); } return; }
    if (!sources.data || (me.isPending && me.fetchStatus !== 'idle')) return; // a demo has no account
    const p = SUMMARY_PRESETS.find((x) => x.id === preset);
    setDraft({
      name: p ? presetName(p) : '', schedule: 'weekly', weekday: 1, monthday: 1, hour: 7, recipients: me.data?.email ? [me.data.email.toLowerCase()] : [],
      config: { sections: (p?.sections ?? []).filter((x) => available(sources.data, x)).map((x) => defaults(def(x))), range: 'last_week', tz: browserTz() },
    });
  }, [existing.data, sources.data, me.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const cfg = draft?.config;
  const setConfig = (c: Partial<SummaryConfig>) => setDraft((d) => (d ? { ...d, config: { ...d.config, ...c } } : d));
  const setSection = (sid: SummarySectionId, f: (s: SummarySectionConfig) => SummarySectionConfig) => setConfig({ sections: cfg!.sections.map((s) => (s.id === sid ? f(s) : s)) });

  const problems = useMemo(() => {
    if (!draft) return ['…'];
    const out: string[][] = [[], [], [], [], []];
    if (!draft.config.sections.length) out[0].push('Pick at least one section');
    for (const s of draft.config.sections) {
      if (s.id !== 'custom') { if (!s.metrics.length && !s.charts.length) out[1].push(`${def(s.id).title}: pick at least one number or chart`); continue; }
      const title = s.title || def(s.id).title;
      if (!s.items?.length) out[1].push(`${title}: add at least one number or chart`);
      s.items?.forEach((it, k) => {
        if (!it.title.trim()) out[1].push(`${title}: give number or chart ${k + 1} a title`);
        else if (!it.sql.query.trim()) out[1].push(`${title}: ${it.title.trim()} needs a SQL query`);
      });
    }
    if (!draft.name.trim()) out[4].push('Give the summary a name');
    return out;
  }, [draft]);
  const stepOk = (i: number) => Array.isArray(problems[i]) && !(problems[i] as string[]).length;
  const firstBad = [0, 1, 2, 3].find((i) => !stepOk(i));
  // the preview is computed only on the last step, and again when the config changes
  const preview = useSummaryPreview(project.id, step === 4 && firstBad === undefined && cfg ? cfg : null);

  const submit = async () => {
    if (!draft) return;
    setError('');
    try {
      const s = await save.mutateAsync({ id: id ?? undefined, input: { ...draft, name: draft.name.trim() } });
      toast({ title: id ? 'Summary saved' : 'Summary created', body: s.name, tone: 'good' });
      if (id) { navigate(pageHref(project.id, `summaries/${s.id}`, route.params)); return; }
      // a new summary runs once now, so it opens on a report
      const r = await start.mutateAsync(s.id).catch(() => null);
      navigate(pageHref(project.id, `summaries/${s.id}`, route.params, r ? { run: r.id } : {}));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (existing.isError) return <ErrorState error={existing.error} retry={() => existing.refetch()} />;
  if (sources.isError) return <ErrorState error={sources.error} retry={() => sources.refetch()} />;
  const back = '#' + pageHref(project.id, id ? `summaries/${id}` : 'summaries', route.params);
  return (
    <div className="mx-auto max-w-[1100px] space-y-4">
      <div>
        <a href={back} className="inline-flex items-center gap-1 text-[12px] text-muted hover:text-fg"><ArrowLeft size={12} />{id ? 'Back to the summary' : 'Executive summaries'}</a>
        <h1 className="mt-1 text-[20px] font-semibold tracking-tight">{id ? `Edit ${existing.data?.name ?? 'summary'}` : 'New executive summary'}</h1>
      </div>
      <ol className="flex flex-wrap gap-x-1 border-b border-line">
        {STEPS.map((label, i) => {
          const reachable = i <= step || firstBad === undefined || i <= firstBad;
          return (
            <li key={label}>
              <button disabled={!reachable} onClick={() => setStep(i)} aria-current={i === step ? 'step' : undefined}
                className={cn('-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-[13px]', i === step ? 'border-[var(--accent)] font-medium text-fg' : 'border-transparent text-muted enabled:hover:text-fg enabled:cursor-pointer disabled:opacity-45')}>
                {i < step && stepOk(i) ? <Check size={13} className="text-faint" /> : <span className="tnum text-faint">{i + 1}</span>}{label}
              </button>
            </li>);
        })}
      </ol>

      {!draft || !cfg ? <Skeleton className="h-80" /> : (
        <>
          {step === 0 && (
            <div className="space-y-4">
              <Card className="p-4">
                <h2 className="text-[14px] font-semibold">Start from</h2>
                <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                  {SUMMARY_PRESETS.map((p) => {
                    const ids = p.sections.filter((x) => available(sources.data, x));
                    const on = ids.length > 0 && ids.length === cfg.sections.length && ids.every((x) => cfg.sections.some((s) => s.id === x));
                    return (
                      <button key={p.id} onClick={() => setDraft({
                        ...draft, config: { ...cfg, sections: ids.map((x) => cfg.sections.find((s) => s.id === x) ?? defaults(def(x))) },
                        // a preset names the summary, until you name it yourself
                        name: !draft.name.trim() || SUMMARY_PRESETS.some((q) => draft.name === presetName(q)) ? presetName(p) : draft.name,
                      })}
                        className={cn('cursor-pointer rounded-xl border p-3 text-left transition-colors', on ? 'border-accent/60 bg-accent/10' : 'border-line hover:border-[var(--line-strong)]')}>
                        <div className="text-[13px] font-semibold">{p.label}</div>
                        <div className="mt-0.5 text-[12px] text-muted">{p.description}</div>
                      </button>);
                  })}
                </div>
              </Card>
              <Card className="p-4">
                <h2 className="text-[14px] font-semibold">Sections</h2>
                <p className="mt-0.5 text-[12.5px] text-muted">Pick what the summary covers. The next step chooses the numbers and charts of each.</p>
                <div className="mt-3 grid gap-x-6 sm:grid-cols-2">
                  {SUMMARY_SECTIONS.map((d) => {
                    const src = sources.data?.sections[d.id];
                    const on = cfg.sections.some((s) => s.id === d.id);
                    return (
                      <Check2 key={d.id} label={d.title} checked={on} disabled={!on && src?.available === false}
                        hint={src?.available === false ? src.reason : d.description}
                        onChange={(b) => setConfig({ sections: b ? inOrder([...cfg.sections.map((s) => s.id), d.id], SUMMARY_SECTIONS).map((x) => cfg.sections.find((s) => s.id === x) ?? defaults(def(x as SummarySectionId), datasets.data)) : cfg.sections.filter((s) => s.id !== d.id) })} />);
                  })}
                </div>
              </Card>
            </div>
          )}

          {step === 1 && (
            <div className="space-y-3">
              {cfg.sections.map((s, i) => {
                const d = def(s.id);
                const move = (by: number) => { const next = [...cfg.sections]; next.splice(i, 1); next.splice(i + by, 0, s); setConfig({ sections: next }); };
                return (
                  <Card key={s.id} className="p-4">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-[14px] font-semibold">{s.title || d.title}</h2>
                      <div className="flex items-center gap-1">
                        <Button size="sm" variant="ghost" disabled={i === 0} onClick={() => move(-1)} title="Move up"><ArrowUp size={13} /></Button>
                        <Button size="sm" variant="ghost" disabled={i === cfg.sections.length - 1} onClick={() => move(1)} title="Move down"><ArrowDown size={13} /></Button>
                      </div>
                    </div>
                    {s.id === 'custom' ? <CustomSectionEditor s={s} onChange={(x) => setSection(s.id, () => x)} /> : <>
                    <div className="mt-2 grid gap-x-8 gap-y-3 md:grid-cols-2">
                      <div>
                        <div className="mb-1 text-[12px] font-medium text-muted">Numbers, each with its trend</div>
                        {d.metrics.map((m) => <Check2 key={m.id} label={m.label} hint={m.description} checked={s.metrics.includes(m.id)}
                          onChange={(b) => setSection(s.id, (x) => ({ ...x, metrics: b ? inOrder([...x.metrics, m.id], d.metrics) : x.metrics.filter((y) => y !== m.id) }))} />)}
                      </div>
                      <div>
                        <div className="mb-1 text-[12px] font-medium text-muted">Charts</div>
                        {d.charts.map((c) => <Check2 key={c.id} label={c.label} checked={s.charts.includes(c.id)}
                          onChange={(b) => setSection(s.id, (x) => ({ ...x, charts: b ? inOrder([...x.charts, c.id], d.charts) : x.charts.filter((y) => y !== c.id) }))} />)}
                        {(s.id === 'conversions' || s.id === 'ai_traffic') && (sources.data?.goals.length ?? 0) > 0 && (
                          <div className="mt-3 max-w-[320px]">
                            <Field label="Goal" hint={s.id === 'ai_traffic' ? 'For AI conversions' : undefined}>
                              <select className="field" value={s.goalId ?? ''} onChange={(e) => setSection(s.id, (x) => { const { goalId: _g, ...rest } = x; return e.target.value ? { ...rest, goalId: e.target.value } : rest; })}>
                                <option value="">The first goal ({sources.data!.goals[0].name})</option>
                                {sources.data!.goals.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                              </select>
                            </Field>
                          </div>
                        )}
                      </div>
                    </div>
                    {!s.metrics.length && !s.charts.length && <p className="mt-2 text-[12px] text-bad">Pick at least one number or chart, or remove the section in the first step.</p>}
                    </>}
                  </Card>);
              })}
            </div>
          )}

          {step === 2 && <PeriodStep cfg={cfg} rawDays={sources.data?.rawDays ?? 14} onChange={setConfig} />}

          {step === 3 && (
            <Card className="space-y-4 p-4">
              <div>
                <h2 className="text-[14px] font-semibold">Schedule</h2>
                <p className="mt-0.5 text-[12.5px] text-muted">A scheduled run covers the period that just ended. You can also run it by hand at any time.</p>
                <div className="mt-3"><Segmented value={draft.schedule} onChange={(v) => setDraft({ ...draft, schedule: v })}
                  options={[{ value: 'off', label: 'Only by hand' }, { value: 'daily', label: 'Daily' }, { value: 'weekly', label: 'Weekly' }, { value: 'monthly', label: 'Monthly' }]} /></div>
                {draft.schedule !== 'off' && (
                  <div className="mt-3 flex flex-wrap gap-3">
                    {draft.schedule === 'weekly' && <Field label="On"><select className="field !w-auto" value={draft.weekday} onChange={(e) => setDraft({ ...draft, weekday: Number(e.target.value) })}>{[1, 2, 3, 4, 5, 6, 0].map((d) => <option key={d} value={d}>{WEEKDAYS[d]}</option>)}</select></Field>}
                    {draft.schedule === 'monthly' && <Field label="On day"><select className="field !w-auto" value={draft.monthday} onChange={(e) => setDraft({ ...draft, monthday: Number(e.target.value) })}>{Array.from({ length: 28 }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}</select></Field>}
                    <Field label="At"><select className="field !w-auto" value={draft.hour} onChange={(e) => setDraft({ ...draft, hour: Number(e.target.value) })}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}</select></Field>
                    <Field label="Time zone"><select className="field !w-auto" value={cfg.tz} onChange={(e) => setConfig({ tz: e.target.value })}>{(zones.includes(cfg.tz) ? zones : [cfg.tz, ...zones]).map((z) => <option key={z} value={z}>{z}</option>)}</select></Field>
                  </div>
                )}
              </div>
              <div className="border-t border-line pt-4">
                <h2 className="text-[14px] font-semibold">Email</h2>
                <p className="mt-0.5 text-[12.5px] text-muted">{draft.schedule === 'off' ? 'Recipients get an email when the summary runs on a schedule.' : 'After each scheduled run, these members get an email with the highlights, the headline numbers and links to the report and the PowerPoint.'}</p>
                <div className="mt-2 grid gap-x-6 sm:grid-cols-2">
                  {members.isPending ? <Skeleton className="h-16" /> : (members.data ?? []).map((m) => {
                    const e = m.email.toLowerCase();
                    return <Check2 key={e} label={m.email} checked={draft.recipients.includes(e)} disabled={!draft.recipients.includes(e) && draft.recipients.length >= 20}
                      onChange={(b) => setDraft({ ...draft, recipients: b ? [...draft.recipients, e] : draft.recipients.filter((x) => x !== e) })} />;
                  })}
                </div>
                {draft.recipients.some((r) => members.data && !members.data.some((m) => m.email.toLowerCase() === r)) && (
                  <p className="mt-1 text-[12px] text-faint">Some recipients are no longer members of {project.name} and won’t get it: {draft.recipients.filter((r) => !members.data!.some((m) => m.email.toLowerCase() === r)).join(', ')}.</p>
                )}
              </div>
              <div className="border-t border-line pt-4">
                <h2 className="text-[14px] font-semibold">Slack or a webhook</h2>
                <p className="mt-0.5 text-[12.5px] text-muted">
                  Post each run with a trigger of the kind “When an executive summary runs”.{' '}
                  {id ? <a className="text-accent hover:underline" href={'#' + pageHref(project.id, 'triggers', route.params, { new: '1', kind: 'executive_summary', summaryId: id })}>Create a trigger for this summary</a>
                    : 'You can create one on the Triggers page once the summary is saved.'}
                </p>
              </div>
            </Card>
          )}

          {step === 4 && (
            <div className="space-y-4">
              <Card className="p-4">
                <div className="max-w-[480px]"><Field label="Name"><input autoFocus className="field" maxLength={120} value={draft.name} placeholder="Weekly management summary" onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></Field></div>
                <p className="mt-2 text-[12px] text-muted">Preview with today’s numbers: {periodLabel(summaryWindows(cfg.range, cfg.tz).period, cfg.tz)}, compared with {periodLabel(summaryWindows(cfg.range, cfg.tz).previous, cfg.tz)}.</p>
              </Card>
              {preview.isError ? <ErrorState error={preview.error} retry={() => preview.refetch()} />
                : preview.data ? <ReportView report={preview.data} />
                : <div className="space-y-3"><Skeleton className="h-40" /><Skeleton className="h-72" /></div>}
            </div>
          )}

          {error && <p className="rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">{error}</p>}
          <div className="sticky bottom-0 -mx-1 flex items-center justify-between gap-3 border-t border-line bg-[var(--bg)] px-1 py-3">
            <span className="text-[12px] text-faint">{(problems[step] as string[])[0] ?? ''}</span>
            <div className="flex gap-2">
              {step > 0 && <Button variant="ghost" onClick={() => setStep(step - 1)}>Back</Button>}
              {step < STEPS.length - 1
                ? <Button variant="primary" disabled={!stepOk(step)} onClick={() => setStep(step + 1)}>Next</Button>
                : <Button variant="primary" disabled={firstBad !== undefined || !stepOk(4) || save.isPending || start.isPending} onClick={submit}>{id ? 'Save' : 'Save and run'}</Button>}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function PeriodStep({ cfg, rawDays, onChange }: { cfg: SummaryConfig; rawDays: number; onChange: (c: Partial<SummaryConfig>) => void }) {
  const now = Date.now();
  // numbers read from raw events can only compare as far back as raw events are kept
  const rawOnly = cfg.sections.flatMap((s) => def(s.id).metrics.filter((m) => s.metrics.includes(m.id) && /raw/.test(m.description)).map((m) => m.label));
  return (
    <Card className="p-4">
      <h2 className="text-[14px] font-semibold">Period</h2>
      <p className="mt-0.5 text-[12.5px] text-muted">Each number is compared with the period of the same length right before it. Days are counted in {cfg.tz}.</p>
      <div className="mt-3 divide-y divide-line rounded-xl border border-line">
        {SUMMARY_RANGES.map((r) => {
          const w = summaryWindows(r.id as SummaryRange, cfg.tz, now);
          const tooOld = w.previous.from.getTime() < now - rawDays * DAY;
          return (
            <label key={r.id} className={cn('flex cursor-pointer items-start gap-3 px-3 py-2.5', cfg.range === r.id && 'bg-[var(--hl)]')}>
              <input type="radio" name="summary-range" className="mt-[3px] accent-[var(--accent)]" checked={cfg.range === r.id} onChange={() => onChange({ range: r.id })} />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="text-[13px] font-medium">{r.label}</span>
                  <span className="text-[12px] text-muted tnum">{periodLabel(w.period, cfg.tz)} <span className="text-faint">vs {periodLabel(w.previous, cfg.tz)}</span></span>
                </span>
                {tooOld && rawOnly.length > 0 && cfg.range === r.id && (
                  <span className="mt-1 block text-[12px] text-faint">Raw events are kept {rawDays} days, so {rawOnly.join(', ')} won’t compare with the previous period{w.period.from.getTime() < now - rawDays * DAY ? ' and only count the kept days' : ''}.</span>
                )}
              </span>
            </label>);
        })}
      </div>
    </Card>
  );
}
