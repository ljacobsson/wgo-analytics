import { useCompetitorDetail } from '../../api/competitors';
import { useProject } from '../../lib/project';
import { Drawer, ErrorState, SkeletonRows } from '../../ui/kit';
import { ChangeRow, day, hostOf, ItemList, PageLink, pathOf, SOURCE } from './shared';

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
