import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { X } from 'lucide-react';
import type { CompetitorDetail, CompetitorItem, CompetitorItemKind, CompetitorWatchState } from '../../api/contract';
import { api } from '../../api/client';
import { useCompetitorDetail } from '../../api/competitors';
import { useProject } from '../../lib/project';
import { Card, CardHeader, Drawer, ErrorState, Skeleton, SkeletonRows } from '../../ui/kit';
import { ChangeRow, day, hostOf, ItemList, KIND_LABEL, PageLink, pathOf, SOURCE } from './shared';
import { GapMatrix, OverlapCard, RivalMap, standingRows, useAiEntities, type StandingFilter } from './StandingCharts';

/** One competitor (?competitor=id): who they are, what their site says now, and what changed check by check. */
export function ProfileDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { project } = useProject();
  const q = useCompetitorDetail(project.id, id);
  const d = q.data;
  return (
    <Drawer open={!!id} onClose={onClose} width={720} title={d ? d.competitor.name : 'Competitor'}>
      {q.isError ? <div className="p-5"><ErrorState error={q.error} retry={() => void q.refetch()} /></div> : !d ? <div className="p-5"><SkeletonRows n={8} /></div> : (
        <div>
          <div className="space-y-1 border-b border-line px-5 py-4">
            <div className="flex flex-wrap items-baseline gap-x-3 text-[12px] text-faint">
              <a className="hover:text-accent" href={d.competitor.origin} target="_blank" rel="noreferrer noopener">{hostOf(d.competitor.origin)}</a>
              <span>{SOURCE[d.competitor.source]}</span>
              {d.competitor.lastCheck && <span>last checked {day(d.competitor.lastCheck.at)}</span>}
            </div>
            {d.competitor.summary && <p className="text-[13.5px] leading-relaxed">{d.competitor.summary}</p>}
            {d.competitor.focus && <p className="text-[12px] text-muted">Watching most: {d.competitor.focus}</p>}
          </div>
          <div className="px-5 pb-1 pt-4 text-[13px] font-semibold">What their site says now</div>
          <ItemList items={d.items} showDates />
          <div className="mt-2 border-t border-line px-5 pb-1 pt-4 text-[13px] font-semibold">History</div>
          {!d.history.length && <p className="px-5 py-3 text-[12.5px] text-faint">Not checked yet.</p>}
          {d.history.map((h) => (
            <div key={h.checkId} className="border-b border-line/60 last:border-b-0">
              <div className="px-5 pt-3 text-[12px] font-medium text-muted">
                {new Date(h.at).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}
                <span className="ml-2 font-normal text-faint">{h.baseline ? 'first look' : h.changes.length ? `${h.changes.length} change${h.changes.length === 1 ? '' : 's'}` : 'nothing changed'}</span>
              </div>
              {h.changes.map((c) => <ChangeRow key={`${c.type}:${c.key}`} c={c} />)}
              {h.prices.map((p) => (
                <p key={p.url} className="px-5 py-1 text-[12px] text-muted">Prices on <PageLink url={p.url} />: <span className="line-through text-faint">{p.before.join(', ')}</span> {p.after.join(', ')}</p>
              ))}
              {h.newPages.length > 0 && <p className="px-5 py-1 text-[12px] text-muted">New pages: {h.newPages.slice(0, 6).map((p) => pathOf(p.url)).join(', ')}{h.newPages.length > 6 ? ` and ${h.newPages.length - 6} more` : ''}</p>}
              <div className="h-2" />
            </div>
          ))}
        </div>
      )}
    </Drawer>
  );
}

/**
 * Where you stand: how much each competitor overlaps with you, where the gaps are and who the close rivals are
 * (StandingCharts.tsx), then what competitors' sites say that the model judged you don't offer (gaps), next to what
 * you share, by kind. From each competitor's ledger. A cell of the gap matrix narrows the lists.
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
  const [filter, setFilter] = useState<StandingFilter | null>(null);
  if (!qs.length) {
    return <Card className="px-4 py-6 text-center text-[13px] text-muted">Once competitors were checked, this compares what their sites offer and claim with yours.</Card>;
  }
  if (qs.some((q) => q.isLoading)) return <Skeleton className="h-72" />;
  const details = qs.map((q) => q.data).filter((d): d is CompetitorDetail => !!d);
  const all = details.flatMap((d) => d.items.map((i) => ({ ...i, competitor: d.competitor })));
  const kinds: CompetitorItemKind[] = (Object.keys(KIND_LABEL) as CompetitorItemKind[]).filter((k) => k !== 'news' && k !== 'positioning');
  const rows = standingRows(details, kinds, ai);
  const keep = (i: (typeof all)[number]) => kinds.includes(i.kind) && (!filter?.kind || i.kind === filter.kind) && (!filter?.competitorId || i.competitor.id === filter.competitorId);
  const gaps = all.filter((i) => i.you === 'lack' && keep(i));
  const shared = all.filter((i) => i.you === 'have' && keep(i));
  const filterLabel = filter && [filter.competitorId && details.find((d) => d.competitor.id === filter.competitorId)?.competitor.name, filter.kind && KIND_LABEL[filter.kind]].filter(Boolean).join(' · ');
  const Group = ({ items }: { items: typeof all }) => (
    <div className="divide-y divide-line/60 border-t border-line">
      {kinds.filter((k) => items.some((i) => i.kind === k)).map((k) => (
        <div key={k} className="grid gap-x-6 gap-y-1.5 px-4 py-3 sm:grid-cols-[170px_1fr]">
          <div className="text-[12px] font-medium text-muted">{KIND_LABEL[k]}</div>
          <ul className="space-y-1.5">
            {items.filter((i) => i.kind === k).map((i: CompetitorItem & { competitor: CompetitorDetail['competitor'] }) => (
              <li key={`${i.competitor.id}:${i.key}`} className="text-[13px] leading-snug">
                {i.text}
                <span className="ml-2 text-[11.5px] text-faint">
                  <button className="hover:text-accent hover:underline cursor-pointer" onClick={() => onCompetitor(i.competitor.id)}>{i.competitor.name}</button>
                  {' · '}<PageLink url={i.url} />
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
  return (
    <div className="space-y-4">
      {rows.some((x) => x.share != null) && (
        <>
          <OverlapCard rows={rows} onCompetitor={onCompetitor} />
          <GapMatrix rows={rows} kinds={kinds} filter={filter} onFilter={setFilter} />
          <RivalMap rows={rows} brand={ai?.find((e) => e.brand) ?? null} onCompetitor={onCompetitor} />
        </>
      )}
      {filterLabel && (
        <div className="flex items-center gap-2 px-1 text-[12.5px] text-muted">
          <span>Showing <span className="text-fg">{filterLabel}</span></span>
          <button className="inline-flex cursor-pointer items-center gap-1 text-accent hover:underline" onClick={() => setFilter(null)}><X size={12} />Show everything</button>
        </div>
      )}
      <Card>
        <CardHeader title="What competitors offer that you don’t" sub={gaps.length ? `${gaps.length} things on their sites the model found no sign of on yours or in your company context.` : 'Nothing on their sites that the model found missing from yours.'} />
        {gaps.length > 0 && <Group items={gaps} />}
      </Card>
      {shared.length > 0 && (
        <Card>
          <CardHeader title="What you both offer" sub="Where you compete head on: say it better, or say it first." />
          <Group items={shared} />
        </Card>
      )}
      <p className="px-1 text-[11.5px] text-faint">The agents’ model judged each item against your site’s pages and company context; “not offered” can also mean your site doesn’t say it.</p>
    </div>
  );
}
