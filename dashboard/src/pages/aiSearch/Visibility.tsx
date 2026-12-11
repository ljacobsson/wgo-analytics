import { useState, type ReactNode } from 'react';
import { Info, MessageSquareText } from 'lucide-react';
import { AI_PROVIDERS, type AiVisibility, type AiVisibilityMetrics, type AiVisibilityPoint } from '../../api/contract';
import { useAiSearchSettings, useAiVisibility, useSaveAiSearchSettings, type AiReportFilters } from '../../api/hooks';
import { TimeChart } from '../../charts/TimeChart';
import { cn, fmtDateTime, fmtNum } from '../../lib/format';
import { useProject } from '../../lib/project';
import { useRoute, useSetParams } from '../../lib/router';
import { useTime } from '../../lib/time';
import { Button, Card, CardHeader, EmptyState, ErrorState, Segmented, Skeleton, Switch, useToast } from '../../ui/kit';
import { fmtRate } from '../Goals';
import { CompetitorsCard, SuggestedCompetitorsCard } from './Competitors';
import { changeMarkers, FilterSelect, IssueItem, languageName, marketName, ModelChanges, RateCell, RateTile, reportFilters, TONES } from './shared';

/**
 * How visible the brand is in AI answers over the time range: the share of answers that mention it, cite the
 * project's site or used its pages, its average place in numbered lists, per day (overall, per provider or model,
 * with the model changes marked) and per provider, model, topic, language, market and question. With classifying on,
 * also how often answers recommend it, their tone and what they may get wrong about it (the agents' model's reading).
 */

/** Owners: reading the answers is off, so turn it on here (what it costs and sends is in Setup). */
function ReadingOff({ setup }: { setup: () => void }) {
  const { project } = useProject();
  const save = useSaveAiSearchSettings(project.id);
  const toast = useToast();
  const turnOn = () => save.mutate({ classify: true }, {
    onSuccess: () => toast({ title: 'Reading the answers is on', body: 'Answers from the next run on are read. To read earlier ones, analyse them again in Setup.', tone: 'good' }),
    onError: (er) => toast({ title: 'Couldn’t turn reading the answers on', body: (er as Error).message, tone: 'bad' }),
  });
  return (
    <Card className="flex flex-wrap items-center gap-3 px-4 py-3 text-[12.5px] text-muted">
      <span className="mr-auto">
        Have the agents’ model read the answers to see whether they recommend you, their tone, and what they may get wrong about you.
        {' '}<button className="text-accent hover:underline cursor-pointer" onClick={setup}>Setup</button> says what it costs and what it sends.
      </span>
      <Switch checked={false} onChange={() => !save.isPending && turnOn()} label={<span className="text-[12.5px] text-fg">Reading off</span>} />
    </Card>
  );
}

const filtered = (f: AiReportFilters) => !!(f.provider || f.model || f.topic || f.language || f.market);

export function Visibility() {
  const { project } = useProject(); const { range } = useTime();
  const route = useRoute(); const set = useSetParams();
  const f = reportFilters(route.params);
  const settings = useAiSearchSettings(project.id);
  const vis = useAiVisibility(project.id, range, f);
  const data = vis.data;
  const short = range.ms < 2 * 86400e3;

  if (vis.isError) return <ErrorState error={vis.error} retry={() => vis.refetch()} />;
  if (!data || !settings.data) return <div className="space-y-4"><Skeleton className="h-24" /><Skeleton className="h-72" /><Skeleton className="h-56" /></div>;
  const s = settings.data;
  const none = data.responses === 0 && data.failed === 0 && !filtered(f);
  const markers = changeMarkers(data.modelChanges);
  const toggle = (k: keyof AiReportFilters, v: string | null) => (v ? () => set({ [k]: f[k] === v ? null : v }) : undefined);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="mr-auto text-[12.5px] text-muted">
          What AI assistants answered to {s.brand ? <>the questions about <span className="text-fg">{s.brand}</span></> : 'this project’s questions'}, asked through their APIs with web search.
        </p>
        <Filters data={data} f={f} set={set} />
      </div>
      {short && (
        <Card className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-[12.5px] text-muted">
          <Info size={14} className="text-faint" />
          <span className="mr-auto">Questions are asked once a run, daily or weekly: a longer range shows more answers and a trend.</span>
          <Button size="sm" onClick={() => set({ range: '7d', from: null, to: null })}>Last 7 days</Button>
          <Button size="sm" onClick={() => set({ range: '30d', from: null, to: null })}>Last 30 days</Button>
        </Card>
      )}
      {none ? (
        <Card>
          <EmptyState icon={<MessageSquareText size={22} />} title="No answers in this range"
            action={!s.enabled ? <Button onClick={() => set({ tab: 'setup' })}>Set up monitoring</Button> : <Button onClick={() => set({ tab: 'prompts' })}>Questions</Button>}>
            {!s.enabled ? 'Turn monitoring on in Setup: name the brand, pick the models to ask, then add questions.' : 'Add questions and run them now, or wait for the next scheduled run. Or try a longer range.'}
          </EmptyState>
        </Card>
      ) : (<>
        <Kpis data={data} />
        <TrendCard data={data} />
        <SuggestedCompetitorsCard />
        <CompetitorsCard f={f} markers={markers} />
        {data.classified > 0 ? <ReadingCard data={data} open={(promptId) => set({ tab: 'prompts', prompt: promptId })} /> : !s.classify && project.role === 'owner' && <ReadingOff setup={() => set({ tab: 'setup' })} />}
        {data.byProvider.length > 1 && (
          <Breakdown title="By provider" sub="Each provider’s models together." rows={data.byProvider.map((r) => ({ key: r.provider, label: providerLabel(r.provider), m: r, onClick: toggle('provider', r.provider) }))} />
        )}
        <Breakdown title="By model" sub="Each model, asked the same questions." rows={data.byModel.map((r) => ({ key: `${r.provider}:${r.model}`, label: <span className="font-mono text-[12px]">{r.model}</span>, m: r, onClick: toggle('model', r.model) }))} />
        {data.byTopic.some((t) => t.topic) && (
          <Breakdown title="By topic" sub="Questions grouped by the topic they were given." rows={data.byTopic.map((r) => ({ key: r.topic ?? '-', label: r.topic ?? <span className="text-faint">No topic</span>, m: r, onClick: toggle('topic', r.topic) }))} />
        )}
        {data.byLanguage.length > 1 && (
          <Breakdown title="By language" sub="The language each question was given." rows={data.byLanguage.map((r) => ({ key: r.language ?? '-', label: r.language ? languageName(r.language) : <span className="text-faint">Not set</span>, m: r, onClick: toggle('language', r.language) }))} />
        )}
        {data.byMarket.length > 1 && (
          <Breakdown title="By market" sub="The country each question was asked from." rows={data.byMarket.map((r) => ({ key: r.market ?? '-', label: r.market ? marketName(r.market) : <span className="text-faint">The project’s location</span>, m: r, onClick: toggle('market', r.market) }))} />
        )}
        <Breakdown title="By question" sub="Open one for its answers." rows={data.byPrompt.map((r) => ({ key: r.promptId, label: r.prompt, m: r, onClick: () => set({ tab: 'prompts', prompt: r.promptId }) }))} />
        <Limitations data={data} />
      </>)}
    </div>
  );
}

const providerLabel = (id: string) => AI_PROVIDERS.find((p) => p.id === id)?.label ?? id;
const set_ = <T,>(list: Array<T | null>) => [...new Set(list.filter((v): v is T => v != null))];

function Filters({ data, f, set }: { data: AiVisibility; f: AiReportFilters; set: (p: Record<string, string | null>) => void }) {
  const providers = set_(data.byProvider.map((p) => p.provider));
  return (
    <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
      {(providers.length > 1 || f.provider) && <FilterSelect label="Provider" value={f.provider} options={providers.map((p) => ({ value: p, label: providerLabel(p) }))} onChange={(v) => set({ provider: v })} />}
      <FilterSelect label="Model" value={f.model} options={set_(data.byModel.map((m) => m.model)).map((m) => ({ value: m, label: m }))} onChange={(v) => set({ model: v })} />
      <FilterSelect label="Topic" value={f.topic} options={set_(data.byTopic.map((t) => t.topic)).map((t) => ({ value: t, label: t }))} onChange={(v) => set({ topic: v })} />
      <FilterSelect label="Language" value={f.language} options={set_(data.byLanguage.map((l) => l.language)).map((l) => ({ value: l, label: languageName(l) }))} onChange={(v) => set({ language: v })} />
      <FilterSelect label="Market" value={f.market} options={set_(data.byMarket.map((m) => m.market)).map((m) => ({ value: m, label: marketName(m) }))} onChange={(v) => set({ market: v })} />
    </div>
  );
}

function Kpis({ data }: { data: AiVisibility }) {
  const classified = data.classified > 0;
  return (
    <div className={cn('grid grid-cols-2 gap-3 md:grid-cols-3', classified ? 'xl:grid-cols-6' : 'xl:grid-cols-5')}>
      <RateTile label="Mentioned" r={data.mentioned} tip="Answers with the brand’s name, another name of it or one of its domains in the text, outside links." />
      {classified && (
        <RateTile label="Recommended" r={data.recommended}
          tip="Of the answers the agents’ model read: the ones recommending the brand as a good choice. An answer that doesn’t mention the brand doesn’t recommend it." />
      )}
      <RateTile label="Your site cited" r={data.cited} tip="Answers that cite a page of your domains in their text." />
      <RateTile label="Your pages used" r={data.sourced} tip="Answers that cited or consulted at least one page of your domains while searching." />
      <Card className="p-4">
        <div className="text-[12px] font-medium text-muted">Average place in lists</div>
        <div className="mt-1.5 text-[22px] font-semibold tracking-tight tnum">{data.rank.average == null ? <span className="text-faint">–</span> : data.rank.average.toFixed(1)}</div>
        <div className="mt-0.5 text-[12px] text-faint">{data.rank.n ? `over ${fmtNum(data.rank.n)} answers that list the brand in a numbered list` : 'no numbered list has the brand'}</div>
      </Card>
      <Card className="p-4">
        <div className="text-[12px] font-medium text-muted">Answers</div>
        <div className="mt-1.5 text-[22px] font-semibold tracking-tight tnum">{fmtNum(data.responses)}</div>
        <div className="mt-0.5 text-[12px] text-faint">{data.failed ? `${fmtNum(data.failed)} more weren’t answered and aren’t counted` : 'every question was answered'}; {fmtRate(data.searched.rate)} searched the web</div>
      </Card>
    </div>
  );
}

/** The agents' model's reading of the answers: their tone about the brand, and what they may get wrong about it. */
function ReadingCard({ data, open }: { data: AiVisibility; open: (promptId: string) => void }) {
  const total = TONES.reduce((x, t) => x + data.sentiment[t.key], 0);
  return (
    <Card>
      <CardHeader title="How answers speak of you"
        sub={`The agents’ model’s reading of ${fmtNum(data.classified)} answers. Tone is over the ${fmtNum(total)} that mention you.`} />
      <div className="space-y-4 px-4 pb-4">
        {total > 0 && (
          <div>
            <div className="flex h-2 overflow-hidden rounded-full bg-[var(--hl)]">
              {TONES.map((t) => (data.sentiment[t.key] ? <span key={t.key} style={{ width: `${(data.sentiment[t.key] / total) * 100}%`, background: t.color }} /> : null))}
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted">
              {TONES.map((t) => (
                <span key={t.key} className="flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-sm" style={{ background: t.color }} />{t.label}<span className="tnum text-fg">{fmtNum(data.sentiment[t.key])}</span>
                </span>
              ))}
            </div>
          </div>
        )}
        <div>
          <div className="mb-1.5 text-[12px] font-medium text-muted">Possible inaccuracies{data.issues.length ? `, the latest ${data.issues.length}` : ''}</div>
          {data.issues.length === 0 ? <p className="text-[12.5px] text-faint">None found: no answer read so far contradicts or leaves out something in your description.</p> : (
            <div className="divide-y divide-line/60">
              {data.issues.map((i, k) => (
                <button key={`${i.responseId}-${k}`} className="block w-full py-2.5 text-left hover:bg-[var(--hl)] cursor-pointer" onClick={() => open(i.promptId)}>
                  <IssueItem i={i} />
                  <div className="mt-1 truncate text-[11.5px] text-faint">{i.prompt} · <span className="font-mono">{i.model}</span> · {fmtDateTime(i.at)}</div>
                </button>
              ))}
            </div>
          )}
          <p className="mt-2 text-[11.5px] text-faint">Checked against the description in Setup, each with quotes found word for word in the answer and the description. A model can misread an answer: check the quotes before acting on one.</p>
        </div>
      </div>
    </Card>
  );
}

const COLORS = ['var(--s1)', 'var(--s5)', 'var(--s3)', 'var(--s7)', 'var(--s2)', 'var(--s6)', 'var(--s4)', 'var(--s8)'];
const share = (n: number, d: number) => (d ? n / d : null);
type Split = 'all' | 'provider' | 'model';

/** Mentions and citations per day, overall or one line per provider or model, with the model changes marked. */
function TrendCard({ data }: { data: AiVisibility }) {
  const [split, setSplit] = useState<Split>('all');
  const [metric, setMetric] = useState<'mentioned' | 'cited'>('mentioned');
  const providers = set_(data.series.byModel.map((m) => m.provider));
  const options = [
    { value: 'all' as const, label: 'Overall' },
    ...(providers.length > 1 ? [{ value: 'provider' as const, label: 'By provider' }] : []),
    ...(data.series.byModel.length > 1 ? [{ value: 'model' as const, label: 'By model' }] : []),
  ];
  const by = options.some((o) => o.value === split) ? split : 'all';
  const pts = data.series.points;
  const times = pts.map((p) => Date.parse(p.t));
  // one line per provider or model, each a share of its own answers that day
  const lines: Array<{ key: string; label: string; points: AiVisibilityPoint[] }> = by === 'model'
    ? data.series.byModel.map((m) => ({ key: `${m.provider}:${m.model}`, label: m.model, points: m.points }))
    : providers.map((p) => ({ key: p, label: providerLabel(p), points: sumPoints(data.series.byModel.filter((m) => m.provider === p).flatMap((m) => m.points)) }));
  const at = (l: (typeof lines)[number]) => new Map(l.points.map((p) => [Date.parse(p.t), p]));
  return (
    <Card>
      <CardHeader title={by === 'all' ? 'Mentions and citations per day' : `${metric === 'mentioned' ? 'Mentions' : 'Citations'} per day, ${by === 'model' ? 'by model' : 'by provider'}`}
        sub={by === 'all' ? 'The share of each day’s answers that mention the brand, and that cite your site in the text.' : `The share of each one’s answers that day that ${metric === 'mentioned' ? 'mention the brand' : 'cite your site in the text'}.`}
        right={options.length > 1 && (
          <span className="flex flex-wrap gap-2">
            {by !== 'all' && <Segmented value={metric} onChange={setMetric} options={[{ value: 'mentioned', label: 'Mentioned' }, { value: 'cited', label: 'Cited' }]} />}
            <Segmented value={by} onChange={setSplit} options={options} />
          </span>
        )} />
      <div className="px-4 pb-4">
        {pts.length < 2 ? <p className="py-8 text-center text-[12.5px] text-faint">One day of answers so far: a trend shows from the second day.</p> : by === 'all' ? (
          <TimeChart mode="line" height={220} bucketMs={data.series.bucketSeconds * 1000} zoom={false} times={times} markers={changeMarkers(data.modelChanges)}
            series={[
              { key: 'mentioned', label: 'Mentioned', color: 'var(--s1)', values: pts.map((p) => share(p.mentioned, p.responses)) },
              { key: 'cited', label: 'Your site cited', color: 'var(--s5)', values: pts.map((p) => share(p.cited, p.responses)) },
            ]}
            format={(n) => fmtRate(n)} axisFormat={(n) => `${Math.round(n * 100)}%`}
            tipRows={(i) => [{ label: 'Answers', value: fmtNum(pts[i].responses) }, { label: 'Mentioned', value: `${pts[i].mentioned} of ${pts[i].responses}` }, { label: 'Cited', value: `${pts[i].cited} of ${pts[i].responses}` }]} />
        ) : (
          <TimeChart mode="line" height={220} bucketMs={data.series.bucketSeconds * 1000} zoom={false} times={times} markers={changeMarkers(data.modelChanges)}
            series={lines.map((l, k) => {
              const m = at(l);
              return { key: l.key, label: l.label, color: COLORS[k % COLORS.length], values: times.map((t) => { const p = m.get(t); return p ? share(p[metric], p.responses) : null; }) };
            })}
            format={(n) => fmtRate(n)} axisFormat={(n) => `${Math.round(n * 100)}%`}
            tipRows={(i) => lines.map((l) => { const p = at(l).get(times[i]); return { label: `${l.label} answers`, value: p ? `${p[metric]} of ${p.responses}` : '–' }; })} />
        )}
        <ModelChanges changes={data.modelChanges} className="mt-3" />
      </div>
    </Card>
  );
}

/** A provider's days: its models' points added up. */
function sumPoints(points: AiVisibilityPoint[]): AiVisibilityPoint[] {
  const m = new Map<string, AiVisibilityPoint>();
  for (const p of points) {
    const x = m.get(p.t) ?? { t: p.t, responses: 0, mentioned: 0, cited: 0 };
    m.set(p.t, { t: p.t, responses: x.responses + p.responses, mentioned: x.mentioned + p.mentioned, cited: x.cited + p.cited });
  }
  return [...m.values()].sort((a, b) => a.t.localeCompare(b.t));
}

const COLS = 'grid-cols-[minmax(220px,2.4fr)_repeat(5,minmax(78px,0.7fr))]';

function Breakdown({ title, sub, rows }: { title: string; sub: string; rows: Array<{ key: string; label: ReactNode; m: AiVisibilityMetrics; onClick?: () => void }> }) {
  return (
    <Card className="overflow-x-auto">
      <CardHeader title={title} sub={sub} />
      <div className="min-w-[720px]">
        <div className={`grid ${COLS} gap-4 border-b border-line px-4 py-2 text-[11.5px] font-medium text-faint`}>
          <span />{['Answers', 'Mentioned', 'Cited', 'Pages used', 'Avg. place'].map((h) => <span key={h} className="text-right">{h}</span>)}
        </div>
        {rows.map((r) => (
          <div key={r.key} onClick={r.onClick} className={cn(`grid ${COLS} items-center gap-4 border-b border-line/60 px-4 py-2.5 text-[13px] last:border-b-0`, r.onClick && 'cursor-pointer hover:bg-[var(--hl)]')}>
            <span className="min-w-0 truncate">{r.label}</span>
            <span className="text-right tnum text-muted">{fmtNum(r.m.responses)}</span>
            <RateCell r={r.m.mentioned} />
            <RateCell r={r.m.cited} />
            <RateCell r={r.m.sourced} className="text-muted" />
            <span className="text-right tnum text-muted" title={r.m.rank.n ? `over ${r.m.rank.n} numbered lists` : undefined}>{r.m.rank.average == null ? '–' : r.m.rank.average.toFixed(1)}</span>
          </div>
        ))}
      </div>
      <p className="px-4 py-2.5 text-[11.5px] text-faint">Under 5 answers, a share isn’t given: the counts show instead.</p>
    </Card>
  );
}

function Limitations({ data }: { data: AiVisibility }) {
  return (
    <Card className="p-4">
      <h3 className="flex items-center gap-1.5 text-[13px] font-semibold tracking-tight"><Info size={14} className="text-faint" />What these numbers can’t show</h3>
      <ul className="mt-2 space-y-1.5 text-[12.5px] text-muted">
        {data.limitations.map((l) => <li key={l} className="flex gap-2"><span className="text-faint">–</span><span>{l}</span></li>)}
      </ul>
    </Card>
  );
}
