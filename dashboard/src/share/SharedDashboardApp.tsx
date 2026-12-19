import { useEffect } from 'react';
import { LinkIcon } from 'lucide-react';
import type { DashboardTile, SharedDashboard } from '../api/contract';
import { ApiError } from '../api/client';
import { useSharedDashboard, useSharedTile } from '../api/dashboardShare';
import { Grid } from '../dashboards/Grid';
import type { TileData } from '../dashboards/Tile';
import { TileFrame } from '../dashboards/TileFrame';
import { describeFilter } from '../lib/filters';
import { PRESETS, type Preset, type TimeRange } from '../lib/time';
import { LogoMark } from '../ui/Logo';
import { Card, EmptyState, ErrorState, Skeleton } from '../ui/kit';

/**
 * A dashboard shared with a public link, at #/share/<token>. Nobody signs in: the token authenticates the two
 * requests this page makes (api/client.ts), the dashboard and each tile's data. The range and filters are the
 * dashboard's saved ones; the server applies them, so there is nothing to pick here.
 */
export function SharedDashboardApp() {
  const dash = useSharedDashboard();

  useEffect(() => {
    const light = window.matchMedia?.('(prefers-color-scheme: light)');
    const apply = () => { document.documentElement.dataset.theme = light?.matches ? 'light' : 'dark'; };
    apply();
    light?.addEventListener?.('change', apply);
    return () => light?.removeEventListener?.('change', apply);
  }, []);
  useEffect(() => { if (dash.data) document.title = dash.data.name; }, [dash.data?.name]); // eslint-disable-line react-hooks/exhaustive-deps

  const gone = dash.error instanceof ApiError && dash.error.status === 401;
  return (
    <div className="flex min-h-dvh flex-col">
      <main className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-6 sm:px-6 sm:py-8">
        {gone ? (
          <Card className="mx-auto mt-16 max-w-[460px] p-6">
            <EmptyState icon={<LinkIcon size={22} />} title="This link doesn’t work anymore">
              Whoever shared this dashboard turned the link off or replaced it with a new one.
            </EmptyState>
          </Card>
        ) : dash.isError && !dash.data ? (
          <ErrorState error={dash.error} retry={() => void dash.refetch()} />
        ) : !dash.data ? (
          <div className="space-y-4"><Skeleton className="h-9 w-72" /><Skeleton className="h-[320px]" /></div>
        ) : (
          <Dashboard d={dash.data} />
        )}
      </main>
      <footer className="flex items-center justify-center gap-2 px-4 pb-6 pt-2 text-[12px] text-faint">
        <LogoMark size={16} />
        <span>Powered by <a href="https://wgo-analytics.com" target="_blank" rel="noopener" className="text-muted underline-offset-2 hover:text-fg hover:underline">wgo-analytics.com</a></span>
      </footer>
    </div>
  );
}

const rangeName = (r: string) => `Last ${r}`;

function Dashboard({ d }: { d: SharedDashboard }) {
  const filters = (d.filters ?? []).map(describeFilter);
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-[20px] font-semibold tracking-tight">{d.name}</h1>
        <p className="mt-0.5 text-[12.5px] text-muted">
          {rangeName(d.range)}{filters.length > 0 && <> · {filters.join(', ')}</>}
        </p>
      </div>
      {!d.tiles.length ? (
        <Card className="p-6"><EmptyState icon={<LinkIcon size={22} />} title="Nothing here yet">This dashboard has no tiles.</EmptyState></Card>
      ) : (
        <Grid tiles={d.tiles} editing={false} onChange={() => {}}
          render={(t, h) => <SharedTile tile={t} height={h} dashboardRange={d.range} version={d.updatedAt} filtered={filters.length > 0} />} />
      )}
    </div>
  );
}

function SharedTile({ tile, height, dashboardRange, version, filtered }: { tile: DashboardTile; height: number; dashboardRange: string; version: string; filtered: boolean }) {
  const q = useSharedTile(tile.id, version, tile.viz !== 'text');
  const preset = (tile.range ?? dashboardRange) as Preset;
  const range: TimeRange = q.data
    ? { from: q.data.from, to: q.data.to, preset: (PRESETS as readonly string[]).includes(preset) ? preset : '24h', label: rangeName(preset), ms: Date.parse(q.data.to) - Date.parse(q.data.from) }
    : { from: '', to: '', preset: '24h', label: rangeName(preset), ms: 0 };
  // a tile's own range shows in its header, as on the dashboard; the dashboard's is in the page header
  const data: TileData = {
    tile, range, result: q.data?.result, sql: q.data?.sql, pending: q.isPending && tile.viz !== 'text', error: q.error, retry: () => void q.refetch(),
  };
  return <TileFrame data={data} height={height} readOnly filtered={filtered} />;
}
