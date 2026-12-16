import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, BarChart3, FlaskConical, Pause, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import type { Flag, FlagChange, FlagInput, FlagRule, FlagStatus, FlagVariant } from '../api/contract';
import { useConversions, useDeleteFlag, useFlag, useFlags, useGoals, useSaveFlag, useSite } from '../api/hooks';
import { cn, fmtDateTime, fmtNum, relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { navigate, pageHref, useRoute } from '../lib/router';
import { useTime } from '../lib/time';
import { Button, Card, CopyButton, EmptyState, ErrorState, Field, Segmented, Skeleton, useToast } from '../ui/kit';
import { RowsSkeleton, TableHead } from './common';
import { ExperimentResultsPage } from './flags/ExperimentResults';
import {
  ChangesEditor, changeProblems, rebase, cleanCondition, conditionProblems, ConditionsEditor, EditOnSite, FlagStatusText,
  experimentStatus, iconBtn, KEY_RE, PagesInput, pagesText, Percent, previewUrl, Section, slug, splitText, VARIANT_COLORS, variantName,
} from './flags/shared';

/** /experiments, /experiments/new, /experiments/{id}, /experiments/{id}/edit */
export function ExperimentsPage({ sub }: { sub?: string }) {
  const route = useRoute();
  const action = route.segments[4];
  if (sub === 'new') return <ExperimentEditor key="new" id={null} />;
  if (sub && action === 'edit') return <ExperimentEditor key={sub} id={sub} />;
  if (sub) return <ExperimentResultsPage id={sub} />;
  return <ExperimentList />;
}

const COLS = 'grid-cols-[minmax(260px,2fr)_150px_90px_minmax(140px,1fr)_110px_128px]';

function ExperimentRow({ f, goalName }: { f: Flag; goalName: (id: string | null) => string }) {
  const { project } = useProject(); const route = useRoute();
  const save = useSaveFlag(project.id);
  const del = useDeleteFlag(project.id);
  const open = () => navigate(pageHref(project.id, `experiments/${f.id}`, route.params));
  return (
    <div className={`group grid ${COLS} items-center gap-4 border-b border-line/60 px-4 py-3 text-[13px] transition-colors hover:bg-[var(--hl)]`}>
      <div className="min-w-0">
        <button onClick={open} className="block max-w-full truncate text-left font-medium hover:text-accent hover:underline cursor-pointer">{f.name}</button>
        <div className="mt-0.5 truncate text-[12px] text-faint"><span className="font-mono">{f.key}</span> · {f.variants.length} variants on {pagesText(f.pages)}</div>
      </div>
      <FlagStatusText s={f.status} label={experimentStatus(f)} />
      <div className="tnum text-[12.5px] text-muted">{splitText(f)}</div>
      <div className="truncate text-[12.5px] text-muted" title={goalName(f.goals.primary)}>{goalName(f.goals.primary)}</div>
      <div className="text-right text-[12.5px] text-muted" title={f.startedAt ? fmtDateTime(f.startedAt) : undefined}>{f.startedAt ? relTime(f.startedAt) : '–'}</div>
      <div className="flex items-center justify-end gap-0.5">
        <button onClick={open} className={iconBtn} title="Results"><BarChart3 size={14} /></button>
        {f.status === 'active'
          ? <button onClick={() => save.mutate({ id: f.id, input: { status: 'paused' } })} className={iconBtn} title="Pause: everyone sees your site as it is"><Pause size={14} /></button>
          : <button disabled={f.status === 'completed'} onClick={() => save.mutate({ id: f.id, input: { status: 'active' } })} className={iconBtn} title={f.status === 'completed' ? 'It has ended' : 'Start: split visitors on your site'}><Play size={14} /></button>}
        <button onClick={() => navigate(pageHref(project.id, `experiments/${f.id}/edit`, route.params))} className={iconBtn} title="Edit"><Pencil size={14} /></button>
        <button onClick={() => { if (confirm(`Delete experiment “${f.name}”? Its results go with it, and your site goes back to how it is without it.`)) del.mutate(f.id); }} className={cn(iconBtn, 'hover:!bg-bad/15 hover:!text-bad')} title="Delete"><Trash2 size={14} /></button>
      </div>
    </div>
  );
}

function ExperimentList() {
  const { project } = useProject(); const route = useRoute();
  const list = useFlags(project.id, 'experiment');
  const goals = useGoals(project.id);
  const goalName = (id: string | null) => (id ? goals.data?.find((g) => g.id === id)?.name ?? '…' : 'No goal');
  const create = () => navigate(pageHref(project.id, 'experiments/new', route.params));
  if (list.isError) return <ErrorState error={list.error} retry={() => list.refetch()} />;
  return (
    <div className="space-y-4">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <p className="max-w-3xl text-[13px] text-muted">
          Test changes to your site against how it is now. Make each variant in the visual editor, split visitors 50/50, 30/70 or between up to five variants, or by their sign-in token or request headers, and see which one reaches your goals more often. The WGO script runs it, with no code.
        </p>
        <Button variant="primary" className="shrink-0" onClick={create}><Plus size={15} />New experiment</Button>
      </div>
      <Card className="@container overflow-x-auto">
        <div className="min-w-[860px]">
          <TableHead className={COLS} cols={['Experiment', 'Status', 'Split', 'Primary goal', ['Started', 'text-right'], '']} />
          {!list.data ? <RowsSkeleton n={3} />
            : list.data.length === 0 ? (
              <EmptyState pinned icon={<FlaskConical size={22} />} title="No experiments yet"
                action={<Button variant="primary" onClick={create}><Plus size={15} />Create an experiment</Button>}>
                Try a new headline, button text or page layout on part of your visitors. WGO compares the variants on your goals, with uplift, confidence and guardrails such as errors and Web Vitals.
              </EmptyState>)
            : list.data.map((f) => <ExperimentRow key={f.id} f={f} goalName={goalName} />)}
        </div>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- editor

type Draft = Pick<FlagInput, 'key' | 'name' | 'description' | 'status' | 'pages' | 'variants' | 'rules' | 'audience' | 'unit' | 'goals'>;
const blank = (): Draft => ({
  key: '', name: '', description: '', status: 'draft', pages: [], unit: 'visitor',
  variants: [{ key: 'control', name: '', weight: 50, changes: [] }, { key: 'b', name: '', weight: 50, changes: [] }],
  rules: [], audience: { conditions: [], traffic: 100 }, goals: { primary: null, secondary: [], value: null },
});
const draftOf = (f: Flag): Draft => ({
  key: f.key, name: f.name, description: f.description ?? '', status: f.status, pages: f.pages, variants: f.variants,
  rules: f.rules, audience: f.audience, unit: f.unit, goals: { primary: f.goals.primary, secondary: f.goals.secondary, value: f.goals.value ?? null },
});

function problems(d: Draft): string[] {
  const out: string[] = [];
  if (!d.name.trim()) out.push('Give the experiment a name');
  if (!KEY_RE.test(d.key)) out.push('The key must be 1-60 lowercase letters, digits, - or _');
  const sum = d.variants.reduce((a, v) => a + v.weight, 0);
  if (sum !== 100) out.push(`The variant weights add up to ${sum}%, not 100%`);
  if (new Set(d.variants.map((v) => v.key)).size !== d.variants.length) out.push('Each variant needs its own key');
  d.variants.forEach((v, i) => {
    if (!/^[a-z0-9_-]{1,40}$/.test(v.key)) out.push(`${variantName(v, i)}: the key must be 1-40 lowercase letters, digits, - or _`);
    out.push(...changeProblems(v.changes, variantName(v, i)));
  });
  out.push(...conditionProblems(d.audience.conditions, 'Audience'));
  d.rules.forEach((r, i) => out.push(...conditionProblems(r.conditions, `Assignment ${i + 1}`)));
  if (d.status === 'active' && !d.goals.primary) out.push('Pick a primary goal before starting: it’s what the test is decided on');
  if (d.goals.value && (!d.goals.value.goal || !/^props\.[\w.:-]+$/.test(d.goals.value.field))) out.push('The value metric needs a goal and a field like props.props.total');
  return out;
}
const cleaned = (d: Draft): Draft => ({
  ...d, name: d.name.trim(),
  rules: d.rules.map((r) => ({ ...r, rollout: 100, conditions: r.conditions.map(cleanCondition) })),
  audience: { ...d.audience, conditions: d.audience.conditions.map(cleanCondition) },
});

const nextKey = (vs: FlagVariant[]) => 'bcdefgh'.split('').find((k) => !vs.some((v) => v.key === k)) ?? `v${vs.length + 1}`;
/** Whole percentages that add up to 100, the first ones taking the remainder. */
const even = (n: number) => Array.from({ length: n }, (_, i) => Math.floor(100 / n) + (i < 100 % n ? 1 : 0));

/** Users per variant to see a relative change of `mde` (two-sided 5%, 80% power), as backend/src/lib/stats.ts. */
export function sampleSize(p: number, mde: number): number | null {
  const p2 = p * (1 + mde);
  if (p <= 0 || p2 >= 1) return null;
  return Math.ceil(((1.959964 + 0.841621) ** 2 * (p * (1 - p) + p2 * (1 - p2))) / (p2 - p) ** 2);
}

function Estimate({ d }: { d: Draft }) {
  const { project } = useProject(); const { range } = useTime();
  const conv = useConversions(project.id, range);
  const [mde, setMde] = useState(0.1);
  const g = conv.data?.goals.find((x) => x.id === d.goals.primary);
  if (!d.goals.primary) return <p className="text-[12.5px] text-faint">Pick a primary goal to see how many visitors the test needs.</p>;
  if (!conv.data) return <Skeleton className="h-16" />;
  const rate = g && conv.data.sessions ? g.sessions / conv.data.sessions : 0;
  const n = rate ? sampleSize(rate, mde) : null;
  const days = Math.max(1 / 24, range.ms / 86400e3);
  const perDay = (conv.data.users / days) * (d.audience.traffic / 100);
  const smallest = Math.min(...d.variants.map((v) => v.weight)) / 100;
  const daysNeeded = n && perDay && smallest ? Math.ceil(n / (perDay * smallest)) : null;
  return (
    <div className="space-y-2 text-[12.5px]">
      <div className="flex flex-wrap items-center gap-2"><span className="text-muted">To see a change of</span>
        <Segmented value={String(mde)} onChange={(v) => setMde(Number(v))} options={[{ value: '0.05', label: '5%' }, { value: '0.1', label: '10%' }, { value: '0.2', label: '20%' }, { value: '0.3', label: '30%' }]} />
      </div>
      {!rate ? <p className="text-faint">The goal had no conversions in the selected range, so there’s no baseline to estimate from yet.</p> : (
        <p>About <span className="font-semibold tnum">{fmtNum(n)}</span> visitors per variant, with the goal converting {(rate * 100).toFixed(1)}% of sessions now.
          {daysNeeded !== null && <> At your traffic ({fmtNum(Math.round(perDay))} visitors a day in the test, if all of them reach its pages) that’s about <span className="font-semibold tnum">{fmtNum(daysNeeded)} days</span>; run it at least 7 to cover every weekday.</>}
        </p>
      )}
      <p className="text-[11.5px] text-faint">A rough guide from the page’s time range. The results page tracks it with real numbers.</p>
    </div>
  );
}

function VariantCard({ v, i, n, onChange, onDelete }: { v: FlagVariant; i: number; n: number; onChange: (v: FlagVariant) => void; onDelete: () => void }) {
  const [open, setOpen] = useState(i > 0);
  const set = (p: Partial<FlagVariant>) => onChange({ ...v, ...p });
  return (
    <div className="rounded-xl border border-line">
      <div className="flex flex-wrap items-center gap-2 p-3">
        <i className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: VARIANT_COLORS[i] }} />
        <input className="field !w-[110px] font-mono text-[12.5px]" value={v.key} aria-label="Variant key" maxLength={40} disabled={i === 0 && v.key === 'control'} spellCheck={false} onChange={(e) => set({ key: e.target.value })} />
        <input className="field flex-fill text-[13px]" value={v.name ?? ''} aria-label="Variant name" maxLength={80} placeholder={i === 0 ? 'Control: your site as it is' : 'What’s different, e.g. Pay now button'} onChange={(e) => set({ name: e.target.value })} />
        <button className="text-[12.5px] text-muted hover:text-fg cursor-pointer" onClick={() => setOpen(!open)}>{v.changes.length} change{v.changes.length === 1 ? '' : 's'} {open ? '▴' : '▾'}</button>
        {n > 2 && <button className={cn(iconBtn, 'hover:!text-bad')} title="Remove variant" onClick={onDelete}><Trash2 size={13} /></button>}
      </div>
      {open && <div className="border-t border-line/60 p-3">
        <ChangesEditor changes={v.changes} onChange={(changes: FlagChange[]) => set({ changes })} empty={i === 0 ? 'No changes: the control shows your site as it is.' : 'No changes yet. Use Edit on site to pick them on your page.'} />
      </div>}
    </div>
  );
}

function ExperimentEditor({ id }: { id: string | null }) {
  const { project } = useProject(); const route = useRoute();
  const existing = useFlag(project.id, id);
  const save = useSaveFlag(project.id);
  const goals = useGoals(project.id);
  const site = useSite(project.id);
  const toast = useToast();
  const [draft, setDraft] = useState<Draft | null>(id ? null : blank());
  const [saved, setSaved] = useState(id ? '' : JSON.stringify(blank()));
  const [keyTouched, setKeyTouched] = useState(!!id);
  const [error, setError] = useState('');
  const [tried, setTried] = useState(false);

  // the saved copy, on load and whenever it changes elsewhere (the visual editor saves in another tab): unsaved edits
  // here stay, everything else takes the newer copy
  useEffect(() => {
    // a save from this form fills the cache before persist() records it: that one isn't news
    if (!id || !existing.data || save.isPending) return;
    const server = draftOf(existing.data), s = JSON.stringify(server);
    if (s === saved) return;
    if (draft && JSON.stringify(draft) !== saved) setDraft(rebase(draft, JSON.parse(saved) as Draft, server));
    else setDraft(server);
    if (draft) toast({ title: 'Updated', body: 'This experiment has changes saved in the visual editor.', tone: 'good' });
    setSaved(s);
  }, [existing.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const issues = useMemo(() => (draft ? problems(draft) : []), [draft]);
  const dirty = !!draft && JSON.stringify(draft) !== saved;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [dirty]);

  if (id && existing.isError) return <ErrorState error={existing.error} retry={() => existing.refetch()} />;
  if (!draft) return <div className="space-y-4"><Skeleton className="h-10 w-80" /><Skeleton className="h-[60vh]" /></div>;

  const started = !!existing.data?.startedAt;
  const completed = existing.data?.status === 'completed';
  const savedWeights = existing.data?.variants.map((v) => `${v.key}:${v.weight}`).join() ?? '';
  const weightsChanged = started && draft.variants.map((v) => `${v.key}:${v.weight}`).join() !== savedWeights;
  const set = (p: Partial<Draft>) => setDraft((d) => ({ ...d!, ...p }));
  const setVariant = (i: number, v: FlagVariant) => set({ variants: draft.variants.map((x, k) => (k === i ? v : x)) });
  const setWeights = (ws: number[]) => set({ variants: draft.variants.map((v, i) => ({ ...v, weight: ws[i] })) });
  const setRule = (i: number, r: FlagRule) => set({ rules: draft.rules.map((x, k) => (k === i ? r : x)) });
  const setGoals = (p: Partial<Draft['goals']>) => set({ goals: { ...draft.goals, ...p } });
  const back = () => {
    if (dirty && !confirm('Leave without saving your changes?')) return;
    navigate(pageHref(project.id, id ? `experiments/${id}` : 'experiments', route.params));
  };
  // forEditor: Edit on site saves before it opens the editor, which saves into the saved experiment. It keeps the saved
  // status (a new experiment is a draft), so opening the editor never turns one on; a status picked here stays unsaved.
  const persist = async (forEditor = false): Promise<Flag | null> => {
    const d = forEditor ? { ...draft, status: existing.data?.status ?? 'draft' } : draft;
    const ps = forEditor ? problems(d) : issues;
    if (!forEditor || ps.length) setTried(true);
    if (ps.length) return null;
    setError('');
    try {
      const f = await save.mutateAsync({ id: id ?? undefined, input: id ? cleaned(d) : { kind: 'experiment', ...cleaned(d) } });
      setDraft(forEditor ? { ...draftOf(f), status: draft.status } : draftOf(f));
      setSaved(JSON.stringify(draftOf(f)));
      const none = !f.variants.slice(1).some((v) => v.changes.length);
      if (forEditor) toast({ title: id ? 'Experiment saved' : 'Experiment saved as a draft', body: 'Opening the visual editor.', tone: 'good' });
      else toast({ title: id ? 'Experiment saved' : 'Experiment created', body: none ? 'Next, make the variants with Edit on site.' : f.status === 'active' ? 'Running on your site within a minute.' : f.name, tone: 'good' });
      if (!id) navigate(pageHref(project.id, `experiments/${f.id}/edit`, route.params), true);
      return f;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  };
  const submit = () => persist();
  const origin = site.data?.origin;
  const sum = draft.variants.reduce((a, v) => a + v.weight, 0);
  const goalOptions = goals.data ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <button onClick={back} className="rounded-lg p-1.5 text-muted hover:bg-[var(--hl)] hover:text-fg cursor-pointer" title="Back"><ArrowLeft size={17} /></button>
        <input className="field !w-auto min-w-[240px] flex-1 !bg-transparent !border-transparent hover:!border-line focus:!border-accent text-[17px] font-semibold"
          value={draft.name} maxLength={120} autoFocus={!id} placeholder="Experiment name (only you see it)"
          onChange={(e) => set({ name: e.target.value, ...(keyTouched ? {} : { key: slug(e.target.value) }) })} />
        <div className="flex flex-wrap items-center gap-2">
          {completed ? <FlagStatusText s="completed" label={experimentStatus(existing.data!)} />
            : <Segmented<FlagStatus> value={draft.status} onChange={(status) => set({ status })} options={[{ value: 'draft', label: 'Draft' }, { value: 'active', label: 'Running' }, { value: 'paused', label: 'Paused' }]} />}
          <Button variant="primary" disabled={save.isPending || (!dirty && !!id)} onClick={submit}>{id ? 'Save' : draft.status === 'active' ? 'Create and start' : 'Create experiment'}</Button>
        </div>
      </div>
      {(error || (tried && issues.length > 0)) && (
        <div className="rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">
          {error || <ul className="list-inside list-disc space-y-0.5">{issues.map((x) => <li key={x}>{x}</li>)}</ul>}
        </div>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px] [&>*]:min-w-0">
        <div className="min-w-0 space-y-4">
          <Section title="Variants" sub="The first is the control, usually your site as it is. Make the others on your live site with the visual editor."
            right={<EditOnSite flag={{ id, pages: draft.pages }} dirty={dirty} onSave={() => persist(true)} variant="primary" />}>
            <div className="space-y-2.5">
              {draft.variants.map((v, i) => (
                <VariantCard key={i} v={v} i={i} n={draft.variants.length} onChange={(nv) => setVariant(i, nv)}
                  onDelete={() => { const vs = draft.variants.filter((_, k) => k !== i); const ws = even(vs.length); set({ variants: vs.map((x, k) => ({ ...x, weight: ws[k] })) }); }} />
              ))}
            </div>
            {draft.variants.length < 5 && (
              <button className="mt-3 inline-flex items-center gap-1 text-[12.5px] font-medium text-accent hover:underline cursor-pointer"
                onClick={() => { const vs = [...draft.variants, { key: nextKey(draft.variants), name: '', weight: 0, changes: [] }]; const ws = even(vs.length); set({ variants: vs.map((x, k) => ({ ...x, weight: ws[k] })) }); }}>
                <Plus size={13} />Add a variant</button>
            )}
          </Section>

          <Section title="Split" sub="The share of the audience each variant gets." right={draft.variants.length > 2 ? <Button size="sm" onClick={() => setWeights(even(draft.variants.length))}>Split evenly</Button> : undefined}>
            {draft.variants.length === 2 ? (
              <div>
                <div className="mb-1 flex justify-between text-[12.5px]"><span>{variantName(draft.variants[0], 0)} <span className="tnum font-semibold">{draft.variants[0].weight}%</span></span><span>{variantName(draft.variants[1], 1)} <span className="tnum font-semibold">{draft.variants[1].weight}%</span></span></div>
                <input type="range" min={1} max={99} value={draft.variants[0].weight} aria-label="Control's share" className="w-full accent-accent cursor-pointer" onChange={(e) => setWeights([Number(e.target.value), 100 - Number(e.target.value)])} />
                <div className="mt-2 flex flex-wrap gap-1.5">{[[50, 50], [30, 70], [70, 30], [10, 90], [90, 10]].map(([a, b]) => (
                  <button key={a} className={cn('rounded-md border px-2 py-0.5 text-[12px] tnum cursor-pointer', draft.variants[0].weight === a ? 'border-accent text-fg' : 'border-line text-muted hover:text-fg')} onClick={() => setWeights([a, b])}>{a}/{b}</button>
                ))}</div>
              </div>
            ) : (
              <div className="space-y-2">
                {draft.variants.map((v, i) => (
                  <div key={i} className="flex items-center gap-3"><span className="w-28 shrink-0 truncate text-[12.5px] sm:w-40"><i className="mr-1.5 inline-block h-2 w-2 rounded-full" style={{ background: VARIANT_COLORS[i] }} />{variantName(v, i)}</span>
                    <div className="min-w-0 flex-1"><Percent value={v.weight} label={`${variantName(v, i)} share`} onChange={(w) => setWeights(draft.variants.map((x, k) => (k === i ? w : x.weight)))} /></div></div>
                ))}
                <p className={cn('text-[12px]', sum === 100 ? 'text-faint' : 'text-bad')}>Total {sum}%{sum !== 100 && ': make it 100%'}</p>
              </div>
            )}
            {weightsChanged && <p className="mt-3 rounded-lg bg-warn/10 px-3 py-2 text-[12.5px] text-warn">Visitors already in the test keep the variant they have; only new ones follow the new split. The results stay correct per variant, but the sample-ratio check compares with the new split, and may warn for a while.</p>}
          </Section>

          <Section title="Assign by request" sub="Optional: give visitors whose request matches a fixed variant, e.g. header.x-tenant equals beta, or jwt.plan equals enterprise. Others get one by the split.">
            <div className="space-y-3">
              {draft.rules.map((r, i) => (
                <div key={i} className="rounded-xl border border-line p-3 sm:p-4">
                  <div className="mb-3 flex flex-wrap items-center gap-2 text-[13px]">
                    <span className="font-medium">Visitors who match get</span>
                    <select className="field !w-auto" value={r.variant ?? draft.variants[0].key} onChange={(e) => setRule(i, { ...r, variant: e.target.value })}>
                      {draft.variants.map((v, k) => <option key={v.key} value={v.key}>{variantName(v, k)}</option>)}
                    </select>
                    <span className="flex-fill" />
                    <button className={cn(iconBtn, 'hover:!text-bad')} title="Remove" onClick={() => set({ rules: draft.rules.filter((_, k) => k !== i) })}><Trash2 size={13} /></button>
                  </div>
                  <ConditionsEditor conditions={r.conditions} onChange={(conditions) => setRule(i, { ...r, conditions })} empty="Add a condition: a rule without one would pin everyone." />
                </div>
              ))}
              {draft.rules.length < 20 && <Button size="sm" onClick={() => set({ rules: [...draft.rules, { conditions: [{ field: '', op: 'eq', value: '' }], rollout: 100, variant: draft.variants[1]?.key ?? draft.variants[0].key }] })}><Plus size={13} />Add an assignment</Button>}
              {draft.rules.length > 0 && <p className="text-[11.5px] text-faint">Pinned visitors count in the results like the others, so they’re not a random split. To keep them out of the comparison, leave them out of the audience instead.</p>}
            </div>
          </Section>

          <Section title="Audience" sub="Who takes part. Everyone else sees your site as it is and isn’t counted.">
            <ConditionsEditor conditions={draft.audience.conditions} onChange={(conditions) => set({ audience: { ...draft.audience, conditions } })} empty="Every visitor on its pages." />
            <div className="mt-4">
              <div className="mb-1 text-[12px] text-muted">Share of them in the test: {draft.audience.traffic}%</div>
              <Percent value={draft.audience.traffic} label="Traffic" onChange={(traffic) => set({ audience: { ...draft.audience, traffic } })} />
            </div>
          </Section>
        </div>

        <div className="space-y-4">
          <Section title="Goals" sub="What decides the test. Goals count after a visitor first saw the experiment.">
            <div className="space-y-4">
              <Field label="Primary goal">
                <select className="field" value={draft.goals.primary ?? ''} onChange={(e) => setGoals({ primary: e.target.value || null, secondary: draft.goals.secondary.filter((g) => g !== e.target.value) })}>
                  <option value="">Pick a goal…</option>
                  {goalOptions.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                </select>
              </Field>
              {!goalOptions.length && goals.data && <p className="text-[12px] text-faint">No goals yet. <a className="text-accent hover:underline" href={'#' + pageHref(project.id, 'goals', route.params)}>Create one on the Goals page</a>, such as a visit to /thank-you or a signup event.</p>}
              {goalOptions.length > 1 && (
                <div>
                  <div className="mb-1.5 text-[12px] font-medium text-muted">Also compare (up to 5)</div>
                  <div className="space-y-1">{goalOptions.filter((g) => g.id !== draft.goals.primary).map((g) => {
                    const on = draft.goals.secondary.includes(g.id);
                    return <label key={g.id} className="flex items-center gap-2 text-[12.5px] cursor-pointer"><input type="checkbox" className="accent-accent" checked={on} disabled={!on && draft.goals.secondary.length >= 5}
                      onChange={() => setGoals({ secondary: on ? draft.goals.secondary.filter((x) => x !== g.id) : [...draft.goals.secondary, g.id] })} />{g.name}</label>;
                  })}</div>
                </div>
              )}
              <div>
                <label className="flex items-center gap-2 text-[12.5px] cursor-pointer"><input type="checkbox" className="accent-accent" checked={!!draft.goals.value}
                  onChange={(e) => setGoals({ value: e.target.checked ? { goal: draft.goals.primary ?? '', field: 'props.' } : null })} />Compare a value too, such as the order total</label>
                {draft.goals.value && (
                  <div className="mt-2 grid gap-2 sm:grid-cols-2 xl:grid-cols-1">
                    <select className="field" aria-label="Goal with the value" value={draft.goals.value.goal} onChange={(e) => setGoals({ value: { ...draft.goals.value!, goal: e.target.value } })}>
                      <option value="">Goal with the value…</option>
                      {goalOptions.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                    </select>
                    <input className="field font-mono text-[12.5px]" aria-label="Field" value={draft.goals.value.field} placeholder="props.props.total" spellCheck={false} onChange={(e) => setGoals({ value: { ...draft.goals.value!, field: e.target.value } })} />
                    <p className="text-[11.5px] text-faint sm:col-span-2 xl:col-span-1">A number on the goal’s events. For <code>wgo.track('purchase', {'{'} total: 49 {'}'})</code> it’s <code>props.props.total</code>. Visitors without one count as 0.</p>
                  </div>
                )}
              </div>
            </div>
          </Section>
          <Section title="How long to run it"><Estimate d={draft} /></Section>
          <Section title="Settings">
            <div className="space-y-4">
              <Field label="Key" hint="Its name in events and preview links: lowercase letters, digits, - and _.">
                <input className="field font-mono text-[12.5px]" value={draft.key} maxLength={60} spellCheck={false} onChange={(e) => { setKeyTouched(true); set({ key: e.target.value }); }} placeholder="checkout-copy" />
              </Field>
              <Field label="Pages" hint="Paths where it runs, * matches anything: /pricing, /checkout/*. Empty: every page.">
                <PagesInput pages={draft.pages} onChange={(pages) => set({ pages })} />
              </Field>
              <Field label="Split by" hint={draft.unit === 'user' ? 'Signed-in users get the same variant on every device; visitors without a user id (from the JWT or identify) aren’t in the test. The only choice with data-cookieless, which keeps no id in the browser.' : 'Each browser keeps its variant on every visit. With data-cookieless, use signed-in users instead.'}>
                <Segmented value={draft.unit} onChange={(unit) => set({ unit })} options={[{ value: 'visitor', label: 'Visitors' }, { value: 'user', label: 'Signed-in users' }]} />
              </Field>
              <Field label="Hypothesis">
                <textarea className="field min-h-[60px] text-[13px]" value={draft.description ?? ''} onChange={(e) => set({ description: e.target.value })} placeholder="“Pay now” is clearer, so more visitors finish checkout" />
              </Field>
            </div>
          </Section>
          <Section title="Try a variant" sub="Open your site with a variant forced, in your browser only. These visits aren’t counted.">
            {!origin || !KEY_RE.test(draft.key)
              ? <p className="text-[12.5px] text-faint">{!KEY_RE.test(draft.key) ? 'Give it a key first.' : `Add #wgo-preview=${draft.key}:<variant> to any page URL of your site.`}</p>
              : <div className="space-y-2">{draft.variants.map((v, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <span className="w-24 truncate text-[12.5px] text-muted">{variantName(v, i)}</span>
                    <a href={previewUrl(origin, draft.key, v.key)} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1 truncate font-mono text-[12px] text-accent hover:underline">{previewUrl(origin, draft.key, v.key)}</a>
                    <CopyButton text={previewUrl(origin, draft.key, v.key)} />
                  </div>
                ))}</div>}
            {draft.status !== 'active' && <p className="mt-3 text-[12px] text-faint">Preview links work while it runs. Before that, preview the variants with Edit on site.</p>}
          </Section>
        </div>
      </div>
    </div>
  );
}
