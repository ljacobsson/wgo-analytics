import { useEffect, useMemo, useState } from 'react';
import { Bot, ChevronDown, ChevronRight, ExternalLink, Gauge, Loader2, Pin, Play, Plus, Settings2, Trash2 } from 'lucide-react';
import type {
  LighthouseAudit, LighthouseCategory, LighthouseFormFactor, LighthouseMetrics, LighthouseOverview, LighthousePage, LighthouseResult,
  LighthouseScores, LighthouseSettings,
} from '../api/contract';
import {
  useLighthouse, useLighthousePage, usePageVitals, usePinLighthousePage, useRunLighthouse, useSaveLighthouseSettings, useStartFix, useUnpinLighthousePage,
} from '../api/hooks';
import { Sparkline } from '../charts/Sparkline';
import { TimeChart } from '../charts/TimeChart';
import { AddToDashboard } from '../dashboards/AddToDashboard';
import { cn, fmtDateTime, fmtMs, fmtNum, relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { useRoute, useSetParams } from '../lib/router';
import { validGlobs } from '../lib/siteGlob';
import { fmtVital, LAB_RATINGS, rate, RATINGS, scoreTone, toneOf, VITAL_INFO, VitalBar } from '../lib/vitals';
import { Button, Card, Dialog, Drawer, EmptyState, ErrorState, Field, Segmented, Skeleton, Switch, useToast } from '../ui/kit';
import { InfoTip } from '../ui/InfoTip';
import { Markdown } from './siteReview/shared';

const SCORES: Array<{ key: keyof LighthouseScores; category: LighthouseCategory; label: string }> = [
  { key: 'performance', category: 'performance', label: 'Performance' },
  { key: 'accessibility', category: 'accessibility', label: 'Accessibility' },
  { key: 'bestPractices', category: 'best-practices', label: 'Best practices' },
  { key: 'seo', category: 'seo', label: 'SEO' },
];
const DEVICE_LABEL: Record<LighthouseFormFactor, string> = { mobile: 'Mobile', desktop: 'Desktop' };
/** The GitHub Agent takes at most this many audits in one run (backend lib/lighthouse.ts MAX_FIX_AUDITS). */
const MAX_FIX_AUDITS = 20;
const kib = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MiB` : `${Math.round(b / 1024)} KiB`);
const lines = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);
/** "in 3 hours" for a time ahead (relTime is for the past). */
function until(iso: string, now = Date.now()): string {
  const m = Math.round((Date.parse(iso) - now) / 60_000);
  if (m < 2) return 'in a minute or two';
  if (m < 90) return `in ${m} minutes`;
  if (m < 36 * 60) return `in ${Math.round(m / 60)} hours`;
  return `in ${Math.round(m / 1440)} days`;
}

const Dot = ({ tone }: { tone: string }) => <span className="mr-1 inline-block h-2 w-2 rounded-full align-[0px]" style={{ background: tone }} />;

function Score({ value, className }: { value: number | null | undefined; className?: string }) {
  return <span className={cn('tnum font-semibold', className)} style={{ color: scoreTone(value) }}>{value ?? '–'}</span>;
}

/** Lighthouse's gauge: a ring filled to the score, in the score's colour. */
function ScoreRing({ value, label }: { value: number | null; label: string }) {
  const r = 26, c = 2 * Math.PI * r;
  const tone = scoreTone(value);
  return (
    <div className="flex flex-col items-center gap-1.5">
      <svg width="64" height="64" viewBox="0 0 64 64" role="img" aria-label={`${label}: ${value ?? 'no score'}`}>
        <circle cx="32" cy="32" r={r} fill="none" strokeWidth="5" style={{ stroke: `color-mix(in srgb, ${tone} 18%, transparent)` }} />
        {value !== null && <circle cx="32" cy="32" r={r} fill="none" strokeWidth="5" strokeLinecap="round" transform="rotate(-90 32 32)"
          strokeDasharray={`${(value / 100) * c} ${c}`} style={{ stroke: tone, transition: 'stroke-dasharray .5s' }} />}
        <text x="32" y="37" textAnchor="middle" className="tnum" style={{ fill: tone, fontSize: 17, fontWeight: 600 }}>{value ?? '–'}</text>
      </svg>
      <span className="text-[12px] text-muted">{label}</span>
    </div>
  );
}

function resultFor(p: LighthousePage, ff: LighthouseFormFactor): LighthouseResult | undefined {
  return p.results.find((r) => r.formFactor === ff);
}

function status(p: LighthousePage, ff: LighthouseFormFactor): string {
  if (p.redirectTo) return `Skipped: redirects to ${p.redirectTo}`;
  const r = resultFor(p, ff);
  if (p.pending) return r ? 'Auditing again soon' : 'Waiting for the first audit';
  if (!r) return p.lastRunAt ? `Not audited on ${ff}` : 'Waiting for the first audit';
  return r.error ? `Failed: ${r.error}` : '';
}

// ---------------------------------------------------------------- settings

function SettingsDialog({ open, onClose, data }: { open: boolean; onClose: () => void; data: LighthouseOverview }) {
  const { project } = useProject();
  const owner = project.role === 'owner';
  const save = useSaveLighthouseSettings(project.id);
  const pin = usePinLighthousePage(project.id);
  const unpin = useUnpinLighthousePage(project.id);
  const toast = useToast();
  const s = data.settings;
  const [enabled, setEnabled] = useState(s.enabled);
  const [topPages, setTopPages] = useState(String(s.topPages));
  const [schedule, setSchedule] = useState(s.schedule);
  const [devices, setDevices] = useState<LighthouseFormFactor[]>(s.formFactors);
  const [exclude, setExclude] = useState(s.exclude.join('\n'));
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    setEnabled(s.enabled); setTopPages(String(s.topPages)); setSchedule(s.schedule); setDevices(s.formFactors); setExclude(s.exclude.join('\n')); setUrl(''); setError('');
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const pinned = data.pages.filter((p) => p.source === 'pinned');
  const toggle = (f: LighthouseFormFactor) => setDevices((d) => (d.includes(f) ? d.filter((x) => x !== f) : [...d, f]));
  const n = Number(topPages);
  const valid = Number.isInteger(n) && n >= 0 && n <= 20 && devices.length > 0;
  const submit = async () => {
    setError('');
    try {
      await save.mutateAsync({ enabled, topPages: n, schedule, formFactors: devices, exclude: validGlobs(lines(exclude)) });
      toast({ title: 'Lighthouse settings saved', tone: 'good' });
      onClose();
    } catch (e) { setError((e as Error).message); }
  };
  const addPin = async () => {
    setError('');
    try {
      await pin.mutateAsync(url.trim());
      setUrl('');
    } catch (e) { setError((e as Error).message); }
  };

  return (
    <Dialog open={open} onClose={onClose} width={580} title="Lighthouse settings"
      footer={owner
        ? <><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!valid || save.isPending} onClick={submit}>Save</Button></>
        : <><span className="mr-auto self-center text-[12.5px] text-muted">Only project owners can change these settings.</span><Button onClick={onClose}>Close</Button></>}>
      <div className="space-y-4">
        {owner && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-line px-3 py-2">
            <span className="text-[12.5px] text-muted">{enabled ? 'Audits run on the schedule below.' : 'Audits stop; the pages and their history are kept.'}</span>
            <Switch checked={enabled} onChange={setEnabled} label="Audits on" />
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Most viewed pages" hint={`From the last 14 days on ${s.origin ?? 'your site, once WGO has seen it'}. 0 audits pinned URLs only.`}>
            <input className="field tnum" type="number" min={0} max={20} value={topPages} readOnly={!owner} onChange={(e) => setTopPages(e.target.value)} />
          </Field>
          <Field label="Audit each page">
            <select className="field" value={schedule} disabled={!owner} onChange={(e) => setSchedule(e.target.value as typeof schedule)}>
              <option value="daily">Daily</option><option value="weekly">Weekly</option>
            </select>
          </Field>
        </div>
        <div>
          <span className="mb-1 block text-[11.5px] font-medium text-muted">Devices</span>
          <div className="flex gap-4">
            {(['mobile', 'desktop'] as const).map((f) => (
              <label key={f} className="inline-flex cursor-pointer items-center gap-2 text-[13px]">
                <input type="checkbox" checked={devices.includes(f)} disabled={!owner} onChange={() => toggle(f)} />{DEVICE_LABEL[f]}
              </label>
            ))}
          </div>
          <span className="mt-1 block text-[11px] text-faint">Mobile emulates a mid-range phone on a slow 4G connection, as PageSpeed Insights does. Each device is a separate audit.</span>
        </div>
        <Field label="Leave out of the most viewed pages" hint="One path pattern per line: * matches within a segment, ** across them. Pages behind a sign-in are skipped on their own.">
          <textarea className="field min-h-[5rem] font-mono text-[12px]" spellCheck={false} placeholder={'/app/**\n/checkout/*'} value={exclude} readOnly={!owner} onChange={(e) => setExclude(e.target.value)} />
        </Field>
        <div>
          <span className="mb-1 block text-[11.5px] font-medium text-muted">Pinned URLs ({pinned.length} of {s.maxPinned})</span>
          {pinned.length > 0 && (
            <ul className="mb-2 divide-y divide-line rounded-lg border border-line">
              {pinned.map((p) => (
                <li key={p.id} className="flex items-center gap-2 px-3 py-1.5">
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{p.url}</span>
                  {owner && <Button variant="ghost" size="sm" disabled={unpin.isPending} onClick={() => unpin.mutate(p.id)} aria-label={`Unpin ${p.url}`}><Trash2 size={13} /></Button>}
                </li>
              ))}
            </ul>
          )}
          {owner && pinned.length < s.maxPinned && (
            <div className="flex gap-2">
              <input className="field font-mono text-[12.5px]" value={url} placeholder="https://example.com/pricing" onChange={(e) => setUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && /^https?:\/\//i.test(url.trim())) void addPin(); }} />
              <Button disabled={!/^https?:\/\//i.test(url.trim()) || pin.isPending} onClick={addPin}><Pin size={13} />Pin</Button>
            </div>
          )}
          <span className="mt-1 block text-[11px] text-faint">Any public page, also on another host (a staging site, say). Audited at once, then on the schedule.</span>
        </div>
        {error && <p className="text-[12.5px] text-bad">{error}</p>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- one page

const LAB_VS_FIELD: Array<{ lab: keyof LighthouseMetrics; field: 'lcp' | 'fcp' | 'cls' | 'ttfb' | 'inp' }> = [
  { lab: 'lcp', field: 'lcp' }, { lab: 'fcp', field: 'fcp' }, { lab: 'cls', field: 'cls' }, { lab: 'tbt', field: 'inp' }, { lab: 'ttfb', field: 'ttfb' },
];
const FIELD_DAYS = 28;

function LabVsField({ metrics, path, ff }: { metrics: LighthouseMetrics; path: string; ff: LighthouseFormFactor }) {
  const { project } = useProject();
  const range = useMemo(() => {
    const to = new Date(Math.ceil(Date.now() / 3600e3) * 3600e3);
    return { from: new Date(to.getTime() - FIELD_DAYS * 86400e3).toISOString(), to: to.toISOString(), label: `Last ${FIELD_DAYS} days`, preset: 'custom' as const, ms: FIELD_DAYS * 86400e3 };
  }, []);
  const field = usePageVitals(project.id, range, path);
  const samples = field.data?.samples ?? 0;
  return (
    <div>
      <h4 className="mb-1 flex items-center gap-1 text-[13px] font-semibold">
        Lab run and real visitors
        <InfoTip label="Lab and real visitors">
          <b className="text-fg">Lab:</b> one Lighthouse run ({ff}), with a simulated device and network. Repeatable, so it shows what changed.{' '}
          <b className="text-fg">Real visitors:</b> the 75th percentile of this page’s loads in the last {FIELD_DAYS} days, from the WGO script. This is what people
          actually got. TBT has no visitor counterpart; INP, its real-world measure, is shown next to it.
        </InfoTip>
      </h4>
      <p className="mb-3 text-[11.5px] text-faint">
        <b className="mr-1 inline-block h-2.5 w-[5px] rounded border-[1.5px] border-fg align-[-1px]" />lab
        <b className="ml-3 mr-1 inline-block h-2.5 w-[3px] rounded bg-fg align-[-1px]" />real visitors, p75 of {fmtNum(samples)} page loads
      </p>
      <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
        {LAB_VS_FIELD.map(({ lab, field: fk }) => {
          const r = LAB_RATINGS[lab] ?? RATINGS[lab];
          const labVal = metrics[lab];
          const fieldVal = samples ? field.data?.p75[fk] ?? null : null;
          const fr = RATINGS[fk];
          return (
            <div key={lab}>
              <div className="flex items-baseline justify-between gap-2 text-[12px]">
                <span className="inline-flex items-center gap-1 font-medium text-muted">{r.label}{lab !== fk && <span className="font-normal text-faint"> / {fr.label}</span>}
                  <InfoTip label={`What is ${r.label}?`}><b className="text-fg">{VITAL_INFO[lab].name}.</b> {VITAL_INFO[lab].what}</InfoTip>
                </span>
                <span className="tnum">
                  <span style={{ color: toneOf(rate(labVal, r)) }}>{fmtVital(lab, labVal)}</span><span className="text-faint">{r.unit && ` ${r.unit}`} lab</span>
                  <span className="mx-1.5 text-faint">·</span>
                  <span style={{ color: toneOf(rate(fieldVal, fr)) }}>{field.isPending ? '…' : fmtVital(fk, fieldVal)}</span><span className="text-faint">{fieldVal != null && fr.unit && ` ${fr.unit}`} visitors</span>
                </span>
              </div>
              {lab === fk
                ? <VitalBar r={r} values={[{ value: fieldVal, title: 'Real visitors (p75)' }, { value: labVal, title: 'Lab', hollow: true }]} />
                : <VitalBar r={r} values={[{ value: labVal, title: 'Lab', hollow: true }]} />}
            </div>
          );
        })}
      </div>
      {!field.isPending && !samples && <p className="mt-2 text-[11.5px] text-faint">No Web Vitals from real visitors of {path} in the last {FIELD_DAYS} days.</p>}
    </div>
  );
}

function AuditRow({ a, onFix, fixing }: { a: LighthouseAudit; onFix?: () => void; fixing?: boolean }) {
  const [open, setOpen] = useState(false);
  const saving = [a.savingsMs ? fmtMs(a.savingsMs) : null, a.savingsBytes ? kib(a.savingsBytes) : null].filter(Boolean).join(', ');
  const tone = a.score === null ? 'var(--faint)' : a.score < 0.5 ? 'var(--bad)' : 'var(--warn)';
  return (
    <li>
      <button className="flex w-full cursor-pointer items-start gap-2 px-3 py-2 text-left hover:bg-[var(--hl)]" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="mt-[5px] inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: tone }} />
        <span className="min-w-0 flex-1 text-[12.5px]">{a.title}{a.displayValue && !/^est savings/i.test(a.displayValue) && <span className="text-muted">: {a.displayValue}</span>}</span>
        {saving && <span className="tnum shrink-0 text-[11.5px] text-faint">saves {saving}</span>}
        {open ? <ChevronDown size={14} className="mt-0.5 shrink-0 text-faint" /> : <ChevronRight size={14} className="mt-0.5 shrink-0 text-faint" />}
      </button>
      {open && (
        <div className="space-y-2 px-3 pb-3 pl-7">
          <Markdown text={a.description} className="text-[12px] text-muted" />
          {a.items.length > 0 && (
            <ul className="space-y-1">
              {a.items.map((it, i) => (
                <li key={i} className="rounded-md border border-line px-2 py-1.5 text-[11.5px]">
                  <div className="flex items-baseline gap-2">
                    <span className="min-w-0 flex-1 break-all">{it.label ?? it.url}</span>
                    {it.value && <span className="tnum shrink-0 text-faint">{it.value}</span>}
                  </div>
                  {it.label && it.url && <div className="mt-0.5 truncate font-mono text-[11px] text-faint">{it.url}</div>}
                  {it.snippet && <code className="mt-0.5 block truncate font-mono text-[11px] text-faint">{it.snippet}</code>}
                </li>
              ))}
            </ul>
          )}
          {onFix && (
            <Button size="sm" variant="ghost" disabled={fixing} onClick={onFix} title="The agent changes your repository for this audit and opens a draft pull request">
              <Bot size={12} />Fix this with GitHub Agent
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

function PageDrawer({ page, ff, settings, onClose }: { page: LighthousePage | null; ff: LighthouseFormFactor; settings: LighthouseSettings; onClose: () => void }) {
  const { project } = useProject();
  const owner = project.role === 'owner';
  const toast = useToast();
  const detail = useLighthousePage(project.id, page?.id ?? null, ff, page?.pending);
  const run = useRunLighthouse(project.id);
  const unpin = useUnpinLighthousePage(project.id);
  const save = useSaveLighthouseSettings(project.id);
  const startFix = useStartFix(project.id);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [started, setStarted] = useState<number | null>(null);
  useEffect(() => setStarted(null), [page?.id, ff]);
  const report = detail.data?.report ?? null;

  const chart = useMemo(() => {
    const h = (detail.data?.history ?? []).filter((x) => !x.error);
    if (h.length < 2) return null;
    return {
      times: h.map((x) => Date.parse(x.t)),
      series: SCORES.map((s, i) => ({ key: s.key, label: s.label, color: `var(--s${i + 1})`, values: h.map((x) => x.scores[s.key]) })),
    };
  }, [detail.data]);

  const runNow = async () => {
    if (!page) return;
    try {
      const r = await run.mutateAsync(page.id);
      toast({ title: r.queued ? 'Audit queued' : 'Audited a few minutes ago', body: r.queued ? 'Results show up here in about a minute.' : 'Try again in a few minutes.', tone: r.queued ? 'good' : undefined });
    } catch (e) { toast({ title: 'Could not start the audit', body: (e as Error).message, tone: 'bad' }); }
  };
  const exclude = async () => {
    if (!page) return;
    await save.mutateAsync({ exclude: [...settings.exclude, page.path] });
    toast({ title: `${page.path} left out`, body: 'The next most viewed page takes its place.' });
    onClose();
  };

  const fix = (audits: LighthouseAudit[]) => {
    if (!page) return;
    startFix.mutate({ kind: 'lighthouse', pageId: page.id, formFactor: ff, auditIds: audits.map((a) => a.id) }, {
      onSuccess: () => setStarted(audits.length),
      onError: (e) => toast({ title: 'Couldn’t start the GitHub Agent', body: (e as Error).message, tone: 'bad' }),
    });
  };
  const canFix = settings.fixAgent;

  const groups = SCORES.map((s) => ({ ...s, audits: (report?.audits ?? []).filter((a) => a.category === s.category) })).filter((g) => g.audits.length);

  return (
    <Drawer open={!!page} onClose={onClose} width={720} title={page ? <span className="font-mono text-[14px]">{page.path}</span> : ''}>
      {page && (
        <div className="space-y-6 p-5">
          <div>
            <a href={page.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 break-all font-mono text-[12.5px] text-accent hover:underline">{page.url}<ExternalLink size={12} /></a>
            <p className="mt-1 text-[12.5px] text-muted">
              {page.source === 'pinned' ? 'Pinned.' : `One of the most viewed pages: ${fmtNum(page.views ?? 0)} views in the last 14 days.`}{' '}
              {report ? <>Audited on {ff} {relTime(report.ranAt)} ({fmtDateTime(report.ranAt)}).</> : status(page, ff)}
              {report?.finalUrl && report.finalUrl !== page.url && <> Ended up on <span className="font-mono">{report.finalUrl}</span>.</>}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" size="sm" disabled={run.isPending || page.pending || !!page.redirectTo} onClick={runNow}>
              {page.pending ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}{page.pending ? 'Auditing' : 'Run now'}
            </Button>
            <AddToDashboard tile={() => ({ viz: 'line', measures: [{ source: 'lighthouse', agg: 'avg', field: 'performance', filters: [{ field: 'pageId', op: 'eq', value: page.id }, { field: 'formFactor', op: 'eq', value: ff }], label: `${page.path} performance (${ff})`, unit: 'none', better: 'up' }] })} />
            {owner && page.source === 'pinned' && <Button variant="ghost" size="sm" disabled={unpin.isPending} onClick={async () => { await unpin.mutateAsync(page.id); onClose(); }}><Trash2 size={13} />Unpin</Button>}
            {owner && page.source === 'top' && <Button variant="ghost" size="sm" disabled={save.isPending} onClick={exclude} title={`Add ${page.path} to the exclude patterns`}>Leave out</Button>}
          </div>

          {detail.isPending ? <Skeleton className="h-24" /> : report?.error ? (
            <p className="rounded-lg border border-line p-3 text-[12.5px] text-bad">The last audit failed: {report.error}</p>
          ) : report ? (
            <>
              <div className="grid grid-cols-4 gap-2">{SCORES.map((s) => <ScoreRing key={s.key} value={report.scores[s.key]} label={s.label} />)}</div>
              <LabVsField metrics={report.metrics} path={page.path} ff={ff} />
            </>
          ) : <p className="text-[12.5px] text-faint">{status(page, ff)}</p>}

          <div>
            <h4 className="mb-2 text-[13px] font-semibold">Scores over time</h4>
            {chart ? <TimeChart times={chart.times} series={chart.series} mode="line" height={200} zoom={false} format={(n) => String(Math.round(n))} axisFormat={(n) => String(Math.round(n))} />
              : <p className="text-[12.5px] text-faint">The chart starts after the second audit.</p>}
          </div>

          {report && !report.error && (
            <div>
              <h4 className="mb-1 text-[13px] font-semibold">What to fix</h4>
              <p className="mb-2 text-[11.5px] text-faint">Failing audits of the last run, heaviest first. Savings are Lighthouse’s estimates.</p>
              {started !== null && (
                <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2 text-[12.5px]">
                  <Bot size={14} className="text-accent" />
                  <span>The GitHub Agent is working on {started === 1 ? 'this audit' : `${started} audits`} and will open one draft pull request.</span>
                  <a className="text-accent hover:underline" href={`#/p/${project.id}/pull-requests`}>See Pull requests</a>
                  <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setStarted(null)}>Close</Button>
                </div>
              )}
              {!groups.length ? <p className="text-[12.5px] text-muted">Nothing failed. Every audit passed on {ff}.</p> : (
                <div className="space-y-3">
                  {groups.map((g) => (
                    <div key={g.key} className="rounded-lg border border-line">
                      <div className="flex items-center gap-2 pr-2">
                        <button className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 py-2 text-left" onClick={() => setCollapsed((c) => ({ ...c, [g.key]: !c[g.key] }))} aria-expanded={!collapsed[g.key]}>
                          <span className="flex-1 text-[12.5px] font-medium">{g.label} <Score value={report.scores[g.key]} className="ml-1 text-[12.5px]" /></span>
                          <span className="text-[11.5px] text-faint">{g.audits.length} to fix</span>
                          {collapsed[g.key] ? <ChevronRight size={14} className="text-faint" /> : <ChevronDown size={14} className="text-faint" />}
                        </button>
                        {canFix && (
                          <Button size="sm" variant="secondary" disabled={startFix.isPending || g.audits.length > MAX_FIX_AUDITS} onClick={() => fix(g.audits)}
                            title={g.audits.length > MAX_FIX_AUDITS ? `The GitHub Agent takes at most ${MAX_FIX_AUDITS} audits at a time` : `The agent changes your repository for these ${g.audits.length === 1 ? 'audit' : `${g.audits.length} audits`} and opens one draft pull request`}>
                            {startFix.isPending ? <Loader2 size={12} className="animate-spin" /> : <Bot size={12} />}Fix with GitHub Agent
                          </Button>
                        )}
                      </div>
                      {!collapsed[g.key] && <ul className="divide-y divide-line border-t border-line">{g.audits.map((a) => <AuditRow key={a.id} a={a} onFix={canFix ? () => fix([a]) : undefined} fixing={startFix.isPending} />)}</ul>}
                    </div>
                  ))}
                </div>
              )}
              <p className="mt-3 text-[11.5px] text-faint">Performance, accessibility and SEO audits also show up in Site review, ranked by the page’s traffic.</p>
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}

// ---------------------------------------------------------------- the page

function PageRow({ p, ff, onOpen }: { p: LighthousePage; ff: LighthouseFormFactor; onOpen: () => void }) {
  const r = resultFor(p, ff);
  const note = status(p, ff);
  const trend = p.trend.filter((v): v is number => v !== null);
  return (
    <button onClick={onOpen} className={cn('grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_repeat(4,3.5rem)] items-center gap-x-3 border-b border-line px-4 py-3 text-left transition-colors last:border-b-0 hover:bg-[var(--hl)] md:grid-cols-[minmax(0,1fr)_repeat(4,4.75rem)_6rem_5.5rem]', p.redirectTo && 'opacity-60')}>
      <span className="min-w-0">
        <span className="flex items-center gap-1.5 truncate text-[13.5px] font-medium">
          {p.source === 'pinned' && <Pin size={12} className="shrink-0 text-faint" aria-label="Pinned" />}
          <span className="truncate font-mono text-[12.5px]">{p.path}</span>
        </span>
        <span className={cn('mt-0.5 flex items-center gap-1.5 truncate text-[11.5px]', r?.error ? 'text-bad' : 'text-faint')}>
          {p.pending && <Loader2 size={11} className="shrink-0 animate-spin" />}
          {note || (p.source === 'pinned' ? p.url : `${fmtNum(p.views ?? 0)} views`)}
        </span>
      </span>
      {SCORES.map((s) => <span key={s.key} className="text-right text-[15px]"><Score value={r?.scores[s.key]} /></span>)}
      <span className="hidden md:block">{trend.length > 1 ? <Sparkline data={trend} height={26} color={scoreTone(trend[trend.length - 1])} /> : null}</span>
      <span className="hidden text-right text-[12px] text-faint md:block">{r ? relTime(r.ranAt) : ''}</span>
    </button>
  );
}

export function LighthousePage() {
  const { project } = useProject();
  const owner = project.role === 'owner';
  const { params } = useRoute();
  const setParams = useSetParams();
  const ff: LighthouseFormFactor = params.get('device') === 'desktop' ? 'desktop' : 'mobile';
  const data = useLighthouse(project.id, ff);
  const save = useSaveLighthouseSettings(project.id);
  const run = useRunLighthouse(project.id);
  const toast = useToast();
  const openId = params.get('page');
  const setOpenId = (id: string | null) => setParams({ page: id }, !id); // opening adds a history entry, so Back closes it
  const [settingsOpen, setSettingsOpen] = useState(false);

  if (data.isError) return <ErrorState error={data.error} retry={() => data.refetch()} />;
  if (data.isPending) return <div className="space-y-3">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-14" />)}</div>;
  const o = data.data;
  const s = o.settings;
  const open = o.pages.find((p) => p.id === openId) ?? null;

  if (!s.enabled) {
    return (
      <Card>
        <EmptyState icon={<Gauge size={22} />} title="Lighthouse audits are off"
          action={owner ? <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate({ enabled: true })}><Play size={14} />Turn on</Button> : undefined}>
          WGO runs Google Lighthouse on your most viewed pages every day, in your own AWS account: performance, accessibility, best practices and SEO scores,
          lab Web Vitals next to what real visitors get, and what to fix on each page. Failing audits also become Site review findings.
          {!s.origin && <> WGO hasn’t seen your public site yet; you can pin URLs once it’s on.</>}
          {!owner && <span className="mt-2 block">A project owner turns it on.</span>}
        </EmptyState>
      </Card>
    );
  }

  const devices = s.formFactors;
  const shown = devices.includes(ff) ? ff : devices[0];
  const pendingCount = o.pages.filter((p) => p.pending).length;
  const runAll = async () => {
    try {
      const r = await run.mutateAsync(undefined);
      toast({ title: r.queued ? `${r.queued} page${r.queued === 1 ? '' : 's'} queued` : 'Everything was audited a few minutes ago', body: r.queued ? 'Each audit takes about half a minute.' : undefined, tone: r.queued ? 'good' : undefined });
    } catch (e) { toast({ title: 'Could not start the audits', body: (e as Error).message, tone: 'bad' }); }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <p className="text-[13px] text-muted">
          Google Lighthouse audits of your {s.topPages ? `${s.topPages} most viewed pages` : 'pinned pages'}{s.topPages && o.pages.some((p) => p.source === 'pinned') ? ' and pinned URLs' : ''},{' '}
          {s.schedule === 'daily' ? 'every day' : 'every week'}, run by WGO in your AWS account.
          {pendingCount > 0 ? ` Auditing ${pendingCount} page${pendingCount === 1 ? '' : 's'} now.` : o.nextRunAt ? ` Next audit ${until(o.nextRunAt)}.` : ''}
        </p>
        <div className="flex shrink-0 items-center gap-2">
          {devices.length > 1 && <Segmented value={shown} onChange={(v) => setParams({ device: v === 'mobile' ? null : v })} options={devices.map((d) => ({ value: d, label: DEVICE_LABEL[d] }))} />}
          <Button disabled={run.isPending || !o.pages.length} onClick={runAll}><Play size={14} />Run all now</Button>
          <Button variant="ghost" onClick={() => setSettingsOpen(true)} aria-label="Lighthouse settings"><Settings2 size={15} />Settings</Button>
        </div>
      </div>

      <Card className="overflow-hidden">
        {o.pages.length === 0 ? (
          <EmptyState icon={<Gauge size={22} />} title={s.origin ? 'Picking the pages to audit' : 'No pages to audit yet'}
            action={owner ? <Button variant="primary" onClick={() => setSettingsOpen(true)}><Plus size={15} />Pin a URL</Button> : undefined}>
            {s.origin
              ? <>WGO audits the most viewed pages of {s.origin} once it has seen some traffic there. Pin a URL to audit it right away.</>
              : <>WGO finds your public site from the pages the script sees (localhost doesn’t count). Until then, pin the URLs to audit.</>}
          </EmptyState>
        ) : (
          <>
            <div className="grid grid-cols-[minmax(0,1fr)_repeat(4,3.5rem)] gap-x-3 border-b border-line px-4 py-2 text-right text-[11.5px] font-medium text-faint md:grid-cols-[minmax(0,1fr)_repeat(4,4.75rem)_6rem_5.5rem]">
              <span className="text-left">Page ({DEVICE_LABEL[shown].toLowerCase()})</span>
              {SCORES.map((x) => <span key={x.key}>{x.label}</span>)}
              <span className="hidden text-left md:block">30 days</span>
              <span className="hidden md:block">Audited</span>
            </div>
            {o.pages.map((p) => <PageRow key={p.id} p={p} ff={shown} onOpen={() => setOpenId(p.id)} />)}
          </>
        )}
      </Card>
      <p className="text-[11.5px] text-faint">
        Scores: <Dot tone="var(--good)" />90-100 good, <Dot tone="var(--warn)" />50-89 needs improvement, <Dot tone="var(--bad)" />0-49 poor.
        Lab runs use simulated throttling, so scores can differ a little from PageSpeed Insights. Audits are kept for 400 days.
        {s.exclude.length > 0 && <> Leaving out {s.exclude.length} pattern{s.exclude.length === 1 ? '' : 's'}.</>}
      </p>

      <PageDrawer page={open} ff={shown} settings={s} onClose={() => setOpenId(null)} />
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} data={o} />
    </div>
  );
}
