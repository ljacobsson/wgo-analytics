import { useMemo, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { AlertTriangle, ArrowDown, ArrowUp, Plus, Sparkles, X } from 'lucide-react';
import type { CompetitorDetail, CompetitorItem, CompetitorTopicInput, CompetitorWatchState } from '../../api/contract';
import { api } from '../../api/client';
import { useCompareCompetitors, useSaveCompetitorTopics } from '../../api/competitors';
import { MAX_COMPETITOR_TOPICS } from '../../api/contract';
import { relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { Button, Card, CardHeader, Skeleton, useToast } from '../../ui/kit';
import { usd } from './shared';
import { OverlapCard, RivalMap, standingRows, useAiEntities } from './StandingCharts';
import { TopicMatrix, TopicQuadrant, TopicSpider, topicViews, VennAll, VennThree } from './TopicCharts';

/**
 * Where you stand: the brand and its competitors compared on topics specific to their market (contract: "Topics"),
 * from the latest comparison. The topics come from the agents' model and the owners, who edit them here; saving
 * compares again. Then the pictures: you against all of them, you and two of them, a quadrant on two topics, the
 * topic matrix with the evidence, the overlap and the rival map.
 */
export function Standing({ state, onCompetitor }: { state: CompetitorWatchState; onCompetitor: (id: string) => void }) {
  const { project } = useProject();
  const qs = useQueries({
    queries: state.competitors.filter((c) => c.items > 0).map((c) => ({
      queryKey: ['competitor-detail', project.id, c.id] as const,
      queryFn: ({ signal }: { signal: AbortSignal }) => api<CompetitorDetail>(`/api/projects/${project.id}/competitors/${c.id}`, { signal }),
      staleTime: 30_000,
    })),
  });
  const ai = useAiEntities(state.competitors);
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const details = qs.map((q) => q.data).filter((d): d is CompetitorDetail => !!d);
  const items = useMemo(() => new Map(details.map((d) => [d.competitor.id, new Map(d.items.map((i) => [i.key, i] as [string, CompetitorItem]))])), [details]);

  if (!qs.length) {
    return <Card className="px-4 py-6 text-center text-[13px] text-muted">Once competitors were checked, this compares what they offer with what you do, on the topics that matter in your market.</Card>;
  }
  const cmp = state.standing;
  const running = state.comparison?.status === 'queued' || state.comparison?.status === 'running';
  if (!cmp) {
    return (
      <div className="space-y-4">
        <Start state={state} running={running} />
        {state.topics.length > 0 && <TopicEditor state={state} onDone={() => undefined} />}
      </div>
    );
  }
  if (qs.some((q) => q.isLoading)) return <Skeleton className="h-72" />;
  const competitors = state.competitors.filter((c) => cmp.competitorIds.includes(c.id));
  const views = topicViews(state.topics, cmp);
  const rows = standingRows(cmp, state.topics, competitors, details, ai);
  const closest = [...rows].sort((a, b) => (b.share ?? -1) - (a.share ?? -1)).map((r) => r.c.id);
  const showTopic = (id: string) => {
    setOpen(id);
    requestAnimationFrame(() => document.getElementById(`topic-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  };
  return (
    <div className="space-y-4">
      <Status state={state} running={running} editing={editing} onEdit={() => setEditing(!editing)} />
      {editing && <TopicEditor state={state} onDone={() => setEditing(false)} />}
      {views.some((v) => v.s) ? (
        <>
          <VennAll views={views} competitors={competitors} onTopic={showTopic} />
          {competitors.length >= 2 && <VennThree views={views} competitors={competitors} closest={closest} onTopic={showTopic} />}
          <TopicSpider views={views} competitors={competitors} closest={closest} onTopic={showTopic} onCompetitor={onCompetitor} />
          <TopicQuadrant views={views} competitors={competitors} onCompetitor={onCompetitor} />
          <TopicMatrix views={views} competitors={competitors} items={items} open={open} onOpen={setOpen} onCompetitor={onCompetitor} />
          {rows.some((x) => x.share != null) && <OverlapCard rows={rows} onCompetitor={onCompetitor} />}
          {rows.some((x) => x.share != null) && <RivalMap rows={rows} brand={ai?.find((e) => e.brand) ?? null} onCompetitor={onCompetitor} />}
          <p className="px-1 text-[11.5px] text-faint">
            The agents’ model judged you from your site’s pages and company context, and each competitor from what WGO keeps of its site. A competitor counts as covering a topic only with something on its site behind it; “doesn’t” can also mean a site doesn’t say it.
          </p>
        </>
      ) : <Card className="px-4 py-6 text-center text-[13px] text-muted">None of these topics has been compared yet.</Card>}
    </div>
  );
}

/** Before the first comparison: what it does, and the button. */
function Start({ state, running }: { state: CompetitorWatchState; running: boolean }) {
  const { project } = useProject();
  const compare = useCompareCompetitors(project.id);
  const toast = useToast();
  const failed = state.comparison?.status === 'failed' ? state.comparison.error : null;
  const go = () => compare.mutate({ suggest: !state.topics.length }, { onError: (e) => toast({ title: 'Couldn’t compare', body: (e as Error).message, tone: 'bad' }) });
  return (
    <Card className="px-5 py-5">
      <div className="text-[15px] font-semibold">Compare on what your buyers choose on</div>
      <p className="mt-1.5 max-w-[640px] text-[13px] text-muted">
        WGO finds the topics that matter in your market, from your site, your company context and what your competitors say, then judges you and each of them on every one.
        You can rename, remove and add topics afterwards.
      </p>
      {running ? (
        <div className="mt-4 space-y-2">
          <p className="text-[12.5px] text-muted">{state.comparison?.suggested ? 'Finding topics and comparing…' : 'Comparing…'} This takes a minute or two.</p>
          <Skeleton className="h-2 w-64" />
        </div>
      ) : state.canManage ? (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button variant="primary" disabled={compare.isPending || !!state.ready} title={state.ready ?? undefined} onClick={go}>
            <Sparkles size={14} />{state.topics.length ? 'Compare on these topics' : 'Find topics and compare'}
          </Button>
          {state.estimate.compareUsd != null && <span className="text-[12px] text-faint">Up to about {usd(state.estimate.compareUsd)} on {state.model}. No site is read again.</span>}
        </div>
      ) : <p className="mt-4 text-[12.5px] text-faint">A project owner starts the comparison.</p>}
      {failed && !running && <p className="mt-3 flex items-center gap-1.5 text-[12.5px] text-bad"><AlertTriangle size={13} />The last comparison failed: {failed}</p>}
    </Card>
  );
}

/** When the standing is from, whether it's out of date, and the owners' buttons. */
function Status({ state, running, editing, onEdit }: { state: CompetitorWatchState; running: boolean; editing: boolean; onEdit: () => void }) {
  const { project } = useProject();
  const compare = useCompareCompetitors(project.id);
  const toast = useToast();
  const cmp = state.standing!;
  const failed = state.comparison?.status === 'failed' && state.comparison.id !== cmp.id ? state.comparison.error : null;
  const go = (suggest: boolean) => compare.mutate({ suggest }, {
    onError: (e) => toast({ title: 'Couldn’t compare', body: (e as Error).message, tone: 'bad' }),
  });
  return (
    <Card className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
      <div className="min-w-0 flex-1 text-[12.5px] text-muted">
        <span className="text-fg">Compared on {state.topics.length} topic{state.topics.length === 1 ? '' : 's'}</span>, {relTime(cmp.finishedAt ?? cmp.createdAt)}.
        {running && <span> Comparing again…</span>}
        {!running && cmp.stale && <span className="text-warn"> The topics or what competitors say changed since.</span>}
        {!running && failed && <span className="text-bad"> The last comparison failed: {failed}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant={editing ? 'secondary' : 'ghost'} onClick={onEdit}>{state.canManage ? 'Edit topics' : 'Topics'}</Button>
        {state.canManage && (
          <Button size="sm" variant={cmp.stale ? 'primary' : 'secondary'} disabled={running || compare.isPending || !!state.ready}
            title={state.estimate.compareUsd != null ? `Up to about ${usd(state.estimate.compareUsd)}` : undefined} onClick={() => go(false)}>
            {running ? 'Comparing…' : 'Compare again'}
          </Button>
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- the topics

interface Draft extends CompetitorTopicInput { key: string; source?: 'suggested' | 'manual' }

function TopicEditor({ state, onDone }: { state: CompetitorWatchState; onDone: () => void }) {
  const { project } = useProject();
  const save = useSaveCompetitorTopics(project.id);
  const compare = useCompareCompetitors(project.id);
  const toast = useToast();
  const initial = (): Draft[] => state.topics.map((t) => ({ key: t.id, id: t.id, name: t.name, description: t.description, source: t.source }));
  const [draft, setDraft] = useState<Draft[]>(initial);
  const running = state.comparison?.status === 'queued' || state.comparison?.status === 'running';
  const dirty = JSON.stringify(draft.map(({ id, name, description }) => [id, name.trim(), (description ?? '').trim()]))
    !== JSON.stringify(state.topics.map((t) => [t.id, t.name, t.description ?? '']));
  const set = (i: number, p: Partial<Draft>) => setDraft(draft.map((d, j) => (j === i ? { ...d, ...p } : d)));
  const move = (i: number, by: number) => {
    const next = [...draft];
    const [x] = next.splice(i, 1);
    next.splice(i + by, 0, x);
    setDraft(next);
  };
  const submit = () => save.mutate(draft.filter((d) => d.name.trim()).map(({ id, name, description }) => ({ id, name: name.trim(), description: description?.trim() || null })), {
    onSuccess: () => { toast({ title: 'Topics saved', body: 'Comparing on them now.', tone: 'good' }); onDone(); },
    onError: (e) => toast({ title: 'Couldn’t save the topics', body: (e as Error).message, tone: 'bad' }),
  });
  const suggest = () => compare.mutate({ suggest: true }, {
    onSuccess: () => toast({ title: 'Finding more topics', body: 'They join the list when the comparison is done.', tone: 'good' }),
    onError: (e) => toast({ title: 'Couldn’t suggest topics', body: (e as Error).message, tone: 'bad' }),
  });
  if (!state.canManage) {
    return (
      <Card>
        <CardHeader title="Topics" sub="What you’re compared with your competitors on. Project owners change them." />
        <ul className="divide-y divide-line/60 border-t border-line">
          {state.topics.map((t) => <li key={t.id} className="px-4 py-2 text-[13px]">{t.name}{t.description && <span className="block text-[11.5px] text-faint">{t.description}</span>}</li>)}
        </ul>
      </Card>
    );
  }
  return (
    <Card>
      <CardHeader title="Topics" sub="The capabilities your buyers choose on. The description says what counts: the model judges by it. Saving compares again." />
      <div className="divide-y divide-line/60 border-t border-line">
        {draft.map((d, i) => (
          <div key={d.key} className="grid items-center gap-2 px-4 py-2 sm:grid-cols-[minmax(0,0.9fr)_minmax(0,1.6fr)_auto]">
            <input className="field" value={d.name} maxLength={80} placeholder="e.g. Supplier data collection" aria-label="Topic" onChange={(e) => set(i, { name: e.target.value })} />
            <input className="field" value={d.description ?? ''} maxLength={300} placeholder="What counts, in a sentence (optional)" aria-label="What counts" onChange={(e) => set(i, { description: e.target.value })} />
            <div className="flex items-center gap-0.5">
              <Button size="sm" variant="ghost" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up"><ArrowUp size={13} /></Button>
              <Button size="sm" variant="ghost" disabled={i === draft.length - 1} onClick={() => move(i, 1)} aria-label="Move down"><ArrowDown size={13} /></Button>
              <Button size="sm" variant="ghost" onClick={() => setDraft(draft.filter((_, j) => j !== i))} aria-label={`Remove ${d.name}`}><X size={13} /></Button>
            </div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3">
        <Button size="sm" variant="ghost" disabled={draft.length >= MAX_COMPETITOR_TOPICS} onClick={() => setDraft([...draft, { key: `new-${Date.now()}`, name: '', description: '' }])}><Plus size={13} />Add a topic</Button>
        <Button size="sm" variant="ghost" disabled={dirty || running || compare.isPending || draft.length >= MAX_COMPETITOR_TOPICS || !!state.ready}
          title={dirty ? 'Save your changes first' : undefined} onClick={suggest}><Sparkles size={13} />Suggest more</Button>
        <span className="ml-auto text-[11.5px] text-faint">{draft.length} of {MAX_COMPETITOR_TOPICS}</span>
        {dirty && <Button size="sm" variant="ghost" onClick={() => setDraft(initial())}>Undo changes</Button>}
        <Button size="sm" variant="primary" disabled={!dirty || save.isPending || draft.some((d) => d.name.trim().length > 0 && d.name.trim().length < 2)} onClick={submit}>
          {save.isPending ? 'Saving…' : 'Save and compare'}
        </Button>
      </div>
    </Card>
  );
}
