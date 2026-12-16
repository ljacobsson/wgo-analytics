import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowUp, BarChart3, Pause, Pencil, Play, Plus, ToggleRight, Trash2 } from 'lucide-react';
import type { Flag, FlagChange, FlagInput, FlagRule, FlagStatus, FlagUsage } from '../api/contract';
import { useDeleteFlag, useFlag, useFlagUsage, useFlags, useSaveFlag, useSite } from '../api/hooks';
import { BarList } from '../charts/BarList';
import { TimeChart } from '../charts/TimeChart';
import { cn, fmtDateTime, fmtNum, relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { navigate, pageHref, useRoute } from '../lib/router';
import { useTime } from '../lib/time';
import { Button, Card, CardHeader, CopyButton, EmptyState, ErrorState, Field, Segmented, Skeleton, useToast } from '../ui/kit';
import { InfoTip } from '../ui/InfoTip';
import { RowsSkeleton, TableHead } from './common';
import {
  ChangesEditor, changeProblems, rebase, cleanCondition, conditionProblems, ConditionsEditor, describeChange, describeConditions, EditOnSite,
  FlagStatusText, iconBtn, KEY_RE, newChange, PagesInput, pagesText, Percent, previewUrl, Section, slug,
} from './flags/shared';

/** /flags, /flags/new, /flags/{id}, /flags/{id}/edit */
export function FlagsPage({ sub }: { sub?: string }) {
  const route = useRoute();
  const action = route.segments[4];
  if (sub === 'new') return <FlagEditor key="new" id={null} />;
  if (sub && action === 'edit') return <FlagEditor key={sub} id={sub} />;
  if (sub) return <FlagDetail id={sub} />;
  return <FlagList />;
}

/** "Staff (jwt.email ends with @acme.dev), then 25% of everyone" */
export function rulesText(f: Pick<Flag, 'rules'>): string {
  if (!f.rules.length) return 'Off for everyone';
  return f.rules.map((r) => `${r.rollout < 100 ? `${r.rollout}% of ` : ''}${r.conditions.length ? describeConditions(r.conditions) : 'everyone'}`).join(', then ');
}

const COLS = 'grid-cols-[minmax(260px,2fr)_100px_minmax(200px,1.5fr)_120px_128px]';

function FlagRow({ f }: { f: Flag }) {
  const { project } = useProject(); const route = useRoute();
  const save = useSaveFlag(project.id);
  const del = useDeleteFlag(project.id);
  const open = () => navigate(pageHref(project.id, `flags/${f.id}`, route.params));
  const changes = f.variants.reduce((a, v) => a + v.changes.length, 0);
  return (
    <div className={`group grid ${COLS} items-center gap-4 border-b border-line/60 px-4 py-3 text-[13px] transition-colors hover:bg-[var(--hl)]`}>
      <div className="min-w-0">
        <button onClick={open} className="block max-w-full truncate text-left font-medium hover:text-accent hover:underline cursor-pointer">{f.name}</button>
        <div className="mt-0.5 truncate text-[12px] text-faint"><span className="font-mono">{f.key}</span> · {changes} change{changes === 1 ? '' : 's'} on {pagesText(f.pages)}</div>
      </div>
      <FlagStatusText s={f.status} />
      <div className="truncate text-[12.5px] text-muted" title={rulesText(f)}>{rulesText(f)}</div>
      <div className="text-right text-[12.5px] text-muted" title={fmtDateTime(f.updatedAt)}>{relTime(f.updatedAt)}</div>
      <div className="flex items-center justify-end gap-0.5">
        <button onClick={open} className={iconBtn} title="Usage"><BarChart3 size={14} /></button>
        {f.status === 'active'
          ? <button onClick={() => save.mutate({ id: f.id, input: { status: 'paused' } })} className={iconBtn} title="Pause: everyone gets off"><Pause size={14} /></button>
          : <button onClick={() => save.mutate({ id: f.id, input: { status: 'active' } })} className={iconBtn} title="Activate: apply the rules on your site"><Play size={14} /></button>}
        <button onClick={() => navigate(pageHref(project.id, `flags/${f.id}/edit`, route.params))} className={iconBtn} title="Edit"><Pencil size={14} /></button>
        <button onClick={() => { if (confirm(`Delete flag “${f.name}”? Your site goes back to how it is without it.`)) del.mutate(f.id); }} className={cn(iconBtn, 'hover:!bg-bad/15 hover:!text-bad')} title="Delete"><Trash2 size={14} /></button>
      </div>
    </div>
  );
}

function FlagList() {
  const { project } = useProject(); const route = useRoute();
  const list = useFlags(project.id, 'flag');
  const create = () => navigate(pageHref(project.id, 'flags/new', route.params));
  if (list.isError) return <ErrorState error={list.error} retry={() => list.refetch()} />;
  return (
    <div className="space-y-4">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <p className="max-w-3xl text-[13px] text-muted">
          Turn parts of your site on or off for the visitors you choose: by page, country or device, or by what the visitor’s request carries, such as the email or groups in their sign-in token (JWT) or a header your app sends. Pick the elements on your live site; the WGO script does the rest, with no code.
        </p>
        <Button variant="primary" className="shrink-0" onClick={create}><Plus size={15} />New flag</Button>
      </div>
      <Card className="@container overflow-x-auto">
        <div className="min-w-[820px]">
          <TableHead className={COLS} cols={['Flag', 'Status', 'Who gets it', ['Changed', 'text-right'], '']} />
          {!list.data ? <RowsSkeleton n={3} />
            : list.data.length === 0 ? (
              <EmptyState pinned icon={<ToggleRight size={22} />} title="No feature flags yet"
                action={<Button variant="primary" onClick={create}><Plus size={15} />Create a flag</Button>}>
                Hide a banner for signed-in customers, show a new checkout to your staff first, or roll a change out to 10% of visitors. You’ll see who got it and whether errors went up.
              </EmptyState>)
            : list.data.map((f) => <FlagRow key={f.id} f={f} />)}
        </div>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- editor

type Draft = Pick<FlagInput, 'key' | 'name' | 'description' | 'status' | 'pages' | 'variants' | 'rules' | 'unit'>;
const blank = (): Draft => ({
  key: '', name: '', description: '', status: 'draft', pages: [], unit: 'visitor',
  variants: [{ key: 'off', weight: 0, changes: [] }, { key: 'on', weight: 0, changes: [] }],
  rules: [{ conditions: [], rollout: 100 }],
});
const draftOf = (f: Flag): Draft => ({ key: f.key, name: f.name, description: f.description ?? '', status: f.status, pages: f.pages, variants: f.variants, rules: f.rules, unit: f.unit });

function problems(d: Draft): string[] {
  const out: string[] = [];
  if (!d.name.trim()) out.push('Give the flag a name');
  if (!KEY_RE.test(d.key)) out.push('The key must be 1-60 lowercase letters, digits, - or _');
  d.rules.forEach((r, i) => out.push(...conditionProblems(r.conditions, `Rule ${i + 1}`)));
  for (const v of d.variants) out.push(...changeProblems(v.changes, v.key === 'on' ? 'When on' : 'When off'));
  return out;
}
const cleaned = (d: Draft): Draft => ({ ...d, name: d.name.trim(), rules: d.rules.map((r) => ({ ...r, conditions: r.conditions.map(cleanCondition) })) });

function RuleCard({ r, i, n, onChange, onMove, onDelete }: { r: FlagRule; i: number; n: number; onChange: (r: FlagRule) => void; onMove: (d: -1 | 1) => void; onDelete: () => void }) {
  return (
    <div className="rounded-xl border border-line p-3 sm:p-4">
      <div className="mb-3 flex items-center gap-2">
        <span className="min-w-0 flex-1 text-[13px] font-medium">{i === 0 ? 'Visitors who match' : 'Otherwise, visitors who match'}</span>
        <button className={iconBtn} disabled={i === 0} title="Try it earlier" onClick={() => onMove(-1)}><ArrowUp size={13} /></button>
        <button className={iconBtn} disabled={i === n - 1} title="Try it later" onClick={() => onMove(1)}><ArrowDown size={13} /></button>
        <button className={cn(iconBtn, 'hover:!text-bad')} title="Remove rule" onClick={onDelete}><Trash2 size={13} /></button>
      </div>
      <ConditionsEditor conditions={r.conditions} onChange={(conditions) => onChange({ ...r, conditions })} empty="No conditions: every visitor matches this rule." />
      <div className="mt-4">
        <div className="mb-1 text-[12px] text-muted">get it on: {r.rollout}% of them{r.rollout < 100 ? ', the rest get off' : ''}</div>
        <Percent value={r.rollout} label="Rollout" onChange={(rollout) => onChange({ ...r, rollout })} />
      </div>
    </div>
  );
}

function FlagEditor({ id }: { id: string | null }) {
  const { project } = useProject(); const route = useRoute();
  const existing = useFlag(project.id, id);
  const save = useSaveFlag(project.id);
  const site = useSite(project.id);
  const toast = useToast();
  const [draft, setDraft] = useState<Draft | null>(id ? null : blank());
  const [saved, setSaved] = useState(id ? '' : JSON.stringify(blank()));
  const [keyTouched, setKeyTouched] = useState(!!id);
  const [error, setError] = useState('');
  const [tried, setTried] = useState(false);
  const [quick, setQuick] = useState('');

  // the saved copy, on load and whenever it changes elsewhere (the visual editor saves in another tab): unsaved edits
  // here stay, everything else takes the newer copy
  useEffect(() => {
    // a save from this form fills the cache before persist() records it: that one isn't news
    if (!id || !existing.data || save.isPending) return;
    const server = draftOf(existing.data), s = JSON.stringify(server);
    if (s === saved) return;
    if (draft && JSON.stringify(draft) !== saved) setDraft(rebase(draft, JSON.parse(saved) as Draft, server));
    else setDraft(server);
    if (draft) toast({ title: 'Updated', body: 'This flag has changes saved in the visual editor.', tone: 'good' });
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

  const set = (p: Partial<Draft>) => setDraft((d) => ({ ...d!, ...p }));
  const variant = (key: 'on' | 'off') => draft.variants.find((v) => v.key === key)!;
  const setChanges = (key: 'on' | 'off', changes: FlagChange[]) => set({ variants: draft.variants.map((v) => (v.key === key ? { ...v, changes } : v)) });
  const setRule = (i: number, r: FlagRule) => set({ rules: draft.rules.map((x, k) => (k === i ? r : x)) });
  const back = () => {
    if (dirty && !confirm('Leave without saving your changes?')) return;
    navigate(pageHref(project.id, id ? `flags/${id}` : 'flags', route.params));
  };
  // forEditor: Edit on site saves before it opens the editor, which saves into the saved flag. It keeps the saved
  // status (a new flag is a draft), so opening the editor never turns one on; a status picked here stays unsaved.
  const persist = async (forEditor = false): Promise<Flag | null> => {
    const d = forEditor ? { ...draft, status: existing.data?.status ?? 'draft' } : draft;
    const ps = forEditor ? problems(d) : issues;
    if (!forEditor || ps.length) setTried(true);
    if (ps.length) return null;
    setError('');
    try {
      const f = await save.mutateAsync({ id: id ?? undefined, input: id ? cleaned(d) : { kind: 'flag', ...cleaned(d), audience: { conditions: [], traffic: 100 }, goals: { primary: null, secondary: [], value: null } } });
      setDraft(forEditor ? { ...draftOf(f), status: draft.status } : draftOf(f));
      setSaved(JSON.stringify(draftOf(f)));
      const none = !f.variants.some((v) => v.changes.length);
      if (forEditor) toast({ title: id ? 'Flag saved' : 'Flag saved as a draft', body: 'Opening the visual editor.', tone: 'good' });
      else toast({ title: id ? 'Flag saved' : 'Flag created', body: none ? 'Next, pick what it changes with Edit on site.' : f.status === 'active' ? 'Live on your site within a minute.' : f.name, tone: 'good' });
      if (!id) navigate(pageHref(project.id, `flags/${f.id}/edit`, route.params), true);
      return f;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  };
  const submit = () => persist();
  const addQuick = (key: 'on' | 'off') => {
    const sel = quick.trim();
    if (!sel) return;
    setChanges(key, [...variant(key).changes, newChange(variant(key).changes, 'hide', sel)]);
    setQuick('');
  };
  const origin = site.data?.origin;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <button onClick={back} className="rounded-lg p-1.5 text-muted hover:bg-[var(--hl)] hover:text-fg cursor-pointer" title="Back"><ArrowLeft size={17} /></button>
        <input className="field !w-auto min-w-[240px] flex-1 !bg-transparent !border-transparent hover:!border-line focus:!border-accent text-[17px] font-semibold"
          value={draft.name} maxLength={120} autoFocus={!id} placeholder="Flag name (only you see it)"
          onChange={(e) => set({ name: e.target.value, ...(keyTouched ? {} : { key: slug(e.target.value) }) })} />
        <div className="flex flex-wrap items-center gap-2">
          <Segmented<FlagStatus> value={draft.status} onChange={(status) => set({ status })} options={[{ value: 'draft', label: 'Draft' }, { value: 'active', label: 'Active' }, { value: 'paused', label: 'Paused' }]} />
          <Button variant="primary" disabled={save.isPending || (!dirty && !!id)} onClick={submit}>{id ? 'Save' : draft.status === 'active' ? 'Create and turn on' : 'Create flag'}</Button>
        </div>
      </div>
      {(error || (tried && issues.length > 0)) && (
        <div className="rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">
          {error || <ul className="list-inside list-disc space-y-0.5">{issues.map((x) => <li key={x}>{x}</li>)}</ul>}
        </div>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px] [&>*]:min-w-0">
        <div className="min-w-0 space-y-4">
          <Section title="What it changes" sub="Pick elements on your live site, or add changes by hand. Visitors who get the flag on see the “on” changes; everyone else sees the “off” ones."
            right={<EditOnSite flag={{ id, pages: draft.pages }} dirty={dirty} onSave={() => persist(true)} variant="primary" />}>
            <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg bg-[var(--hl)] p-3">
              <span className="w-full text-[12.5px] text-muted">A quick toggle: the elements that match</span>
              <input className="field flex-fill font-mono text-[12.5px]" value={quick} placeholder="#new-checkout, .beta-badge" spellCheck={false} onChange={(e) => setQuick(e.target.value)} />
              <Button size="sm" disabled={!quick.trim()} onClick={() => addQuick('off')} title="Off hides them: only visitors with the flag on see them">Show only when on</Button>
              <Button size="sm" disabled={!quick.trim()} onClick={() => addQuick('on')} title="On hides them">Hide when on</Button>
            </div>
            <div className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
              <div><div className="mb-2 flex items-center gap-1.5 text-[13px] font-medium"><i className="h-1.5 w-1.5 rounded-full bg-good" />When on</div>
                <ChangesEditor changes={variant('on').changes} onChange={(c) => setChanges('on', c)} empty="Nothing changes for visitors with the flag on." /></div>
              <div><div className="mb-2 flex items-center gap-1.5 text-[13px] font-medium"><i className="h-1.5 w-1.5 rounded-full bg-[var(--line-strong)]" />When off</div>
                <ChangesEditor changes={variant('off').changes} onChange={(c) => setChanges('off', c)} empty="Visitors with the flag off see your site as it is." /></div>
            </div>
          </Section>

          <Section title="Who gets it on" sub="Rules are tried from the top; the first one a visitor matches decides. Visitors no rule matches get it off.">
            <div className="space-y-3">
              {draft.rules.map((r, i) => (
                <RuleCard key={i} r={r} i={i} n={draft.rules.length} onChange={(nr) => setRule(i, nr)}
                  onMove={(d) => { const rs = [...draft.rules]; [rs[i], rs[i + d]] = [rs[i + d], rs[i]]; set({ rules: rs }); }}
                  onDelete={() => set({ rules: draft.rules.filter((_, k) => k !== i) })} />
              ))}
              {draft.rules.length < 20 && <Button size="sm" onClick={() => set({ rules: [...draft.rules, { conditions: [{ field: '', op: 'eq', value: '' }], rollout: 100 }] })}><Plus size={13} />Add a rule</Button>}
              <p className="text-[12.5px] text-faint">Everyone else: off.</p>
            </div>
          </Section>
        </div>

        <div className="space-y-4">
          <Section title="Settings">
            <div className="space-y-4">
              <Field label="Key" hint="Its name in events and preview links: lowercase letters, digits, - and _.">
                <input className="field font-mono text-[12.5px]" value={draft.key} maxLength={60} spellCheck={false} onChange={(e) => { setKeyTouched(true); set({ key: e.target.value }); }} placeholder="new-checkout" />
              </Field>
              <Field label="Pages" hint="Paths where it applies, * matches anything: /pricing, /docs/*. Empty: every page.">
                <PagesInput pages={draft.pages} onChange={(pages) => set({ pages })} />
              </Field>
              <Field label="Percentages count" hint={draft.unit === 'user' ? 'Signed-in users: a user gets the same on every device. Visitors without a user id (from the JWT or identify) get it off. The only choice with data-cookieless.' : 'Browsers: a visitor keeps the same value on every visit, until they clear their storage.'}>
                <Segmented value={draft.unit} onChange={(unit) => set({ unit })} options={[{ value: 'visitor', label: 'Visitors' }, { value: 'user', label: 'Signed-in users' }]} />
              </Field>
              <Field label="Description">
                <textarea className="field min-h-[60px] text-[13px]" value={draft.description ?? ''} onChange={(e) => set({ description: e.target.value })} placeholder="What it’s for, and when it can go" />
              </Field>
            </div>
          </Section>
          <Section title="Try it" sub="Open your site with a value forced, in your browser only. These visits aren’t counted.">
            {!origin || !KEY_RE.test(draft.key)
              ? <p className="text-[12.5px] text-faint">{!KEY_RE.test(draft.key) ? 'Give it a key first.' : 'Add #wgo-preview=' + draft.key + ':on to any page URL of your site.'}</p>
              : <div className="space-y-2">{(['on', 'off'] as const).map((v) => (
                  <div key={v} className="flex items-center gap-2">
                    <span className="w-8 text-[12.5px] text-muted">{v}</span>
                    <a href={previewUrl(origin, draft.key, v)} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1 truncate font-mono text-[12px] text-accent hover:underline">{previewUrl(origin, draft.key, v)}</a>
                    <CopyButton text={previewUrl(origin, draft.key, v)} />
                  </div>
                ))}</div>}
            {draft.status === 'draft' && <p className="mt-3 text-[12px] text-faint">Your site doesn’t apply a draft, and preview links work once it’s active. Until then, preview it with Edit on site.</p>}
          </Section>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- usage

const VALUE_COLOR: Record<string, string> = { on: 'var(--s3)', off: 'var(--s1)' };
const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(a / b < 0.1 ? 1 : 0)}%` : '–');

function Stat({ label, value, sub }: { label: string; value: string; sub?: React.ReactNode }) {
  return (
    <Card className="p-4">
      <div className="text-[12px] font-medium text-muted">{label}</div>
      <div className="mt-1 tnum text-[24px] font-semibold tracking-tight">{value}</div>
      {sub && <div className="text-[11.5px] text-faint">{sub}</div>}
    </Card>
  );
}

function Breakdown({ u }: { u: FlagUsage }) {
  const [dim, setDim] = useState<'device' | 'browser' | 'country'>('device');
  const rows = u.breakdown.find((b) => b.dimension === dim)?.rows ?? [];
  return (
    <Card>
      <CardHeader title="Who got which" sub="Exposed sessions" right={<Segmented value={dim} onChange={setDim} options={[{ value: 'device', label: 'Device' }, { value: 'browser', label: 'Browser' }, { value: 'country', label: 'Country' }]} />} />
      <div className="overflow-x-auto px-4 pb-3">
        <table className="w-full min-w-[360px] text-[12.5px]">
          <thead><tr className="text-left text-[11.5px] text-faint"><th className="py-1.5 font-medium">{dim === 'device' ? 'Device' : dim === 'browser' ? 'Browser' : 'Country'}</th><th className="py-1.5 text-right font-medium">On</th><th className="py-1.5 text-right font-medium">Off</th><th className="py-1.5 text-right font-medium">Share on</th></tr></thead>
          <tbody>
            {rows.map((r) => {
              const on = r.values.on ?? 0, off = r.values.off ?? 0;
              return <tr key={r.key} className="border-t border-line/60"><td className="py-1.5">{r.key}</td><td className="py-1.5 text-right tnum">{fmtNum(on)}</td><td className="py-1.5 text-right tnum">{fmtNum(off)}</td><td className="py-1.5 text-right tnum text-muted">{pct(on, on + off)}</td></tr>;
            })}
            {!rows.length && <tr><td colSpan={4} className="py-4 text-center text-faint">No exposures in this range.</td></tr>}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Health({ u }: { u: FlagUsage }) {
  const on = u.health.find((h) => h.value === 'on'), off = u.health.find((h) => h.value === 'off');
  const row = (label: string, k: 'errorSessions' | 'failedSessions') => {
    const a = on && on.sessions ? on[k] / on.sessions : null, b = off && off.sessions ? off[k] / off.sessions : null;
    const worse = a !== null && b !== null && b > 0 && a / b > 1.25 && (on?.[k] ?? 0) >= 10;
    return (
      <tr className="border-t border-line/60">
        <td className="py-2">{label}</td>
        <td className={cn('py-2 text-right tnum', worse && 'font-medium text-bad')}>{a === null ? '–' : pct(on![k], on!.sessions)}</td>
        <td className="py-2 text-right tnum">{b === null ? '–' : pct(off![k], off!.sessions)}</td>
      </tr>
    );
  };
  return (
    <Card>
      <CardHeader title="Did it break anything?" sub="Sessions with a problem after the flag applied" />
      <div className="px-4 pb-3">
        <table className="w-full text-[12.5px]">
          <thead><tr className="text-left text-[11.5px] text-faint"><th className="py-1.5 font-medium" /><th className="py-1.5 text-right font-medium">On</th><th className="py-1.5 text-right font-medium">Off</th></tr></thead>
          <tbody>{row('JavaScript errors', 'errorSessions')}{row('Failed requests', 'failedSessions')}</tbody>
        </table>
        <p className="mt-2 text-[11.5px] text-faint">Red: at least a quarter more often with it on. Visitors aren’t split at random by rules, so compare with care.</p>
      </div>
    </Card>
  );
}

function FlagDetail({ id }: { id: string }) {
  const { project } = useProject(); const route = useRoute(); const { range } = useTime();
  const flag = useFlag(project.id, id);
  const usage = useFlagUsage(project.id, id, range);
  const save = useSaveFlag(project.id);
  const del = useDeleteFlag(project.id);
  const toast = useToast();
  if (flag.isError) return <ErrorState error={flag.error} retry={() => flag.refetch()} />;
  const f = flag.data;
  if (!f) return <div className="space-y-4"><Skeleton className="h-10 w-80" /><div className="grid gap-4 md:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-24" />)}</div><Skeleton className="h-64" /></div>;
  const u = usage.data;
  const on = u?.values.find((v) => v.value === 'on')?.sessions ?? 0;
  const everyone = f.rules[0] && !f.rules[0].conditions.length && f.rules[0].rollout === 100;
  const days = Math.floor((Date.now() - Date.parse(f.updatedAt)) / 86400e3);
  const ruleName = (i: number) => (i < 0 ? 'No rule matched (off)' : `Rule ${i + 1}: ${f.rules[i] ? `${f.rules[i].rollout < 100 ? `${f.rules[i].rollout}% of ` : ''}${describeConditions(f.rules[i].conditions, 'everyone')}` : '(removed)'}`);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-3">
        <button onClick={() => navigate(pageHref(project.id, 'flags', route.params))} className="mt-0.5 rounded-lg p-1.5 text-muted hover:bg-[var(--hl)] hover:text-fg cursor-pointer" title="All flags"><ArrowLeft size={17} /></button>
        <div className="flex-fill">
          <h2 className="truncate text-[17px] font-semibold tracking-tight">{f.name}</h2>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-muted"><FlagStatusText s={f.status} /><span className="font-mono">{f.key}</span><span>{rulesText(f)}</span></div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {f.status === 'active'
            ? <Button onClick={() => save.mutate({ id, input: { status: 'paused' } })}><Pause size={14} />Pause</Button>
            : <Button onClick={() => save.mutate({ id, input: { status: 'active' } }, { onSuccess: () => toast({ title: 'Flag active', body: 'Live on your site within a minute.', tone: 'good' }) })}><Play size={14} />Activate</Button>}
          <EditOnSite flag={f} />
          <Button onClick={() => navigate(pageHref(project.id, `flags/${id}/edit`, route.params))}><Pencil size={14} />Edit</Button>
          <button onClick={() => { if (confirm(`Delete flag “${f.name}”? Your site goes back to how it is without it.`)) { del.mutate(id); navigate(pageHref(project.id, 'flags', route.params)); } }}
            className="rounded-lg p-2 text-muted hover:bg-bad/15 hover:text-bad cursor-pointer" title="Delete"><Trash2 size={15} /></button>
        </div>
      </div>

      {f.status === 'active' && everyone && days >= 30 && (
        <Card className="p-4 text-[13px] text-muted">Everyone has had it on for {days} days. Once you’re sure, make the change in your site itself and delete the flag, so the page doesn’t change after it loads.</Card>
      )}
      {f.status === 'draft' && <Card className="p-4 text-[13px] text-muted">This flag is a draft, so your site doesn’t apply it yet. <button className="font-medium text-accent hover:underline cursor-pointer" onClick={() => save.mutate({ id, input: { status: 'active' } })}>Activate it</button> when the changes and rules are ready.</Card>}

      {usage.isError ? <ErrorState error={usage.error} retry={() => usage.refetch()} /> : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Stat label="Exposed sessions" value={u ? fmtNum(u.sessions) : '…'} sub={<span className="inline-flex items-center gap-1">on a page it changes
              <InfoTip label="How is it counted?">A session counts once the flag’s page was open and an element it changes was on it. The SDK sends a <code>feature_flag</code> event then, once per session and value. These are raw events: ranges older than the project’s retention count fewer.</InfoTip></span>} />
            <Stat label="Visitors" value={u ? fmtNum(u.users) : '…'} />
            <Stat label="Got it on" value={u ? pct(on, u.sessions) : '…'} sub={u ? `${fmtNum(on)} sessions` : undefined} />
            <Stat label="Last seen" value={u?.lastExposureAt ? relTime(u.lastExposureAt) : '–'} sub={u?.lastExposureAt ? fmtDateTime(u.lastExposureAt) : f.status === 'active' ? 'Nobody in this range' : undefined} />
          </div>
          <Card>
            <CardHeader title="Exposed sessions" sub="By the value they got" />
            <div className="px-3 pb-3">
              {!u ? <Skeleton className="h-[220px]" /> : (
                <TimeChart mode="bars" height={220} bucketMs={u.bucket * 1000} times={u.series.map((s) => Date.parse(s.t))}
                  series={['on', 'off'].map((v) => ({ key: v, label: v === 'on' ? 'On' : 'Off', color: VALUE_COLOR[v], values: u.series.map((s) => s.values[v] ?? 0) }))} />
              )}
            </div>
          </Card>
          <div className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
            <Card>
              <CardHeader title="Which rule decided" sub="Sessions per rule" />
              {u && u.rules.length ? <BarList rows={u.rules.map((r) => ({ key: String(r.rule), label: ruleName(r.rule), value: r.sessions }))} color="var(--s3)" />
                : <p className="px-4 pb-4 text-[12.5px] text-faint">No exposures in this range.</p>}
            </Card>
            <Card>
              <CardHeader title="Pages" sub="Where visitors got it" />
              {u && u.pages.length ? <BarList mono rows={u.pages.map((p) => ({ key: p.path, label: p.path, value: p.sessions }))} />
                : <p className="px-4 pb-4 text-[12.5px] text-faint">No exposures in this range.</p>}
            </Card>
            {u && <Breakdown u={u} />}
            {u && <Health u={u} />}
          </div>
        </>
      )}

      <Card>
        <CardHeader title="What it changes" right={<Button size="sm" onClick={() => navigate(pageHref(project.id, `flags/${id}/edit`, route.params))}><Pencil size={13} />Edit</Button>} />
        <div className="grid gap-4 px-4 pb-4 md:grid-cols-2">
          {(['on', 'off'] as const).map((k) => {
            const v = f.variants.find((x) => x.key === k);
            return (
              <div key={k}>
                <div className="mb-1.5 text-[12.5px] font-medium">When {k}</div>
                {v?.changes.length ? <ul className="space-y-1">{v.changes.map((c) => <li key={c.id} className="truncate font-mono text-[12px] text-muted" title={describeChange(c)}>{describeChange(c)}</li>)}</ul>
                  : <p className="text-[12.5px] text-faint">{k === 'off' ? 'The site as it is' : 'Nothing'}</p>}
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}
