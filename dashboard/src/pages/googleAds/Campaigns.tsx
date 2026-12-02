import { useMemo, type ReactNode } from 'react';
import { AlertTriangle, Megaphone } from 'lucide-react';
import type { AdsCampaign, AdsReport } from '../../api/contract';
import { useAdsReport } from '../../api/hooks';
import { TimeChart } from '../../charts/TimeChart';
import { cn, fmtNum } from '../../lib/format';
import { useProject } from '../../lib/project';
import { useSetParams } from '../../lib/router';
import { useTime } from '../../lib/time';
import { InfoTip } from '../../ui/InfoTip';
import { Card, CardHeader, EmptyState, ErrorState, Skeleton } from '../../ui/kit';
import { fmtRate } from '../Goals';
import { isShortRange } from '../Search';
import { RowsSkeleton, TableHead, useSort } from '../common';
import { ADS_DAYS, adsRange, fmtDay, fmtRoas, fmtShare, money, VERDICT } from './shared';

const DAY = 86400e3;

function Kpi({ label, value, sub, tip }: { label: string; value: ReactNode; sub?: ReactNode; tip?: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="flex items-center gap-1 text-[12px] font-medium text-muted">{label}{tip && <InfoTip label={`About ${label.toLowerCase()}`}>{tip}</InfoTip>}</div>
      <div className="mt-1.5 text-[22px] font-semibold tracking-tight tnum">{value}</div>
      {sub && <div className="mt-0.5 text-[12px] text-faint">{sub}</div>}
    </Card>
  );
}

function MonthCard({ data }: { data: AdsReport }) {
  const m = data.month;
  const set = useSetParams();
  const cur = data.currency;
  const pct = m.budget ? Math.min(1, m.spent / m.budget) : 0;
  const projPct = m.budget ? Math.min(1, m.projected / m.budget) : 0;
  const over = m.budget != null && m.projected > m.budget;
  return (
    <Card className="p-4">
      <div className="text-[12px] font-medium text-muted">This month</div>
      <div className="mt-1.5 text-[22px] font-semibold tracking-tight tnum">
        {money(m.spent, cur)}{m.budget != null && <span className="text-[13px] font-normal text-faint"> of {money(m.budget, cur)}</span>}
      </div>
      {m.budget != null && (
        <div className="relative mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--hl)]" role="meter" aria-valuemin={0} aria-valuemax={m.budget} aria-valuenow={m.spent} aria-label="Spent of the monthly budget">
          <div className={cn('absolute inset-y-0 left-0 rounded-full opacity-35', over ? 'bg-bad' : 'bg-accent')} style={{ width: `${projPct * 100}%` }} />
          <div className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${pct * 100}%` }} />
        </div>
      )}
      <div className="mt-1.5 text-[12px] text-faint">
        {m.budget == null
          ? <>No monthly budget yet. <button className="cursor-pointer text-accent hover:underline" onClick={() => set({ tab: 'setup' })}>Set one</button></>
          : <>Projected month end <span className={cn('tnum', over ? 'font-medium text-bad' : 'text-muted')}>{money(m.projected, cur)}</span>, {m.daysLeft} day{m.daysLeft === 1 ? '' : 's'} left</>}
      </div>
      {over && <p className="mt-1 text-[12px] text-bad">At today’s daily budgets ({money(m.daily, cur)} a day) the month ends {money(m.projected - (m.budget ?? 0), cur)} over the budget.</p>}
    </Card>
  );
}

function Kpis({ data }: { data: AdsReport }) {
  const t = data.totals, cur = data.currency;
  const wgo = data.judgedBy === 'wgo';
  const conv = wgo ? t.goalConversions : t.conversions;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      <Kpi label="Spend" value={money(t.cost, cur)} sub={`${fmtNum(t.impressions)} impressions`} />
      <Kpi label="Clicks" value={fmtNum(t.clicks)} sub={t.clicks ? `${money(t.cost / t.clicks, cur, true)} per click` : undefined} />
      <Kpi label="Conversions" value={fmtNum(Math.round(conv * 10) / 10)} sub={wgo ? 'WGO goal conversions' : 'counted by Google Ads'}
        tip={wgo ? <>Sessions that landed from a campaign and then reached one of the goals, matched by utm_campaign.</> : <>Google Ads’ own conversion count: too few visits could be matched to a campaign to use WGO’s goals.</>} />
      <Kpi label="Cost per conversion" value={money(t.costPerConversion, cur)} sub={wgo ? 'by WGO goals' : 'by Google Ads'} />
      <MonthCard data={data} />
    </div>
  );
}

function Charts({ data }: { data: AdsReport }) {
  const cur = data.currency;
  const times = data.series.map((d) => new Date(`${d.day}T00:00:00`).getTime());
  const spend = [{ key: 'cost', label: 'Spend', color: 'var(--s1)', values: data.series.map((d) => d.cost) }];
  const conv = [
    { key: 'google', label: 'Google Ads conversions', color: 'var(--s1)', values: data.series.map((d) => d.conversions) },
    { key: 'wgo', label: 'WGO goal conversions', color: 'var(--s5)', values: data.series.map((d) => d.goalConversions) },
  ];
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <Card>
        <CardHeader title="Spend per day" />
        <div className="px-4 pb-4"><TimeChart times={times} series={spend} mode="bars" height={210} bucketMs={DAY} zoom={false} legend={false} format={(n) => money(n, cur)} axisFormat={(n) => money(n, cur)} /></div>
      </Card>
      <Card>
        <CardHeader title="Conversions per day" sub={data.visitsFrom ? `WGO’s count starts ${fmtDay(data.visitsFrom)}, the first day with raw events.` : undefined} />
        <div className="px-4 pb-4"><TimeChart times={times} series={conv} mode="line" height={210} bucketMs={DAY} zoom={false} /></div>
      </Card>
    </div>
  );
}

const COLS = 'grid-cols-[minmax(200px,2fr)_minmax(220px,2fr)_repeat(9,minmax(80px,1fr))]';
type Key = 'name' | 'verdict' | 'cost' | 'clicks' | 'conv' | 'visits' | 'goal' | 'cpc' | 'roas' | 'lost' | 'budget';
const SORT: Record<Key, (c: AdsCampaign) => string | number | null> = {
  name: (c) => c.name, verdict: (c) => VERDICT[c.verdict].order, cost: (c) => c.cost, clicks: (c) => c.clicks, conv: (c) => c.conversions, visits: (c) => c.visits,
  goal: (c) => c.goalConversions, cpc: (c) => c.costPerConversion, roas: (c) => c.roas, lost: (c) => c.lostToBudget, budget: (c) => c.budget?.daily ?? null,
};

function CampaignsTable({ data }: { data: AdsReport }) {
  const cur = data.currency;
  const { sorted, sort, onSort } = useSort(data.campaigns, SORT, { key: 'cost', dir: 'desc' });
  const paused = (c: AdsCampaign) => c.status !== 'ENABLED';
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="Campaigns" sub="Google Ads’ numbers next to the visits and goal conversions WGO attributes to each campaign." />
      <div className="min-w-[1360px]">
        <TableHead className={COLS} sort={sort} onSort={(k) => onSort(k as Key)} cols={[
          ['Campaign', '', 'name'], ['Verdict', '', 'verdict'], ['Spend', 'text-right', 'cost'], ['Clicks', 'text-right', 'clicks'], ['Google conv.', 'text-right', 'conv'],
          ['WGO visits', 'text-right', 'visits'], ['WGO conv.', 'text-right', 'goal'], ['Cost / conv.', 'text-right', 'cpc'], ['ROAS', 'text-right', 'roas'],
          ['Lost: budget / rank', 'text-right', 'lost'], ['Daily budget', 'text-right', 'budget'],
        ]} />
        {!sorted?.length ? <EmptyState pinned icon={<Megaphone size={20} />} title="No campaigns">The account has no campaigns with activity in this range.</EmptyState>
          : sorted.map((c) => {
            const v = VERDICT[c.verdict];
            return (
              <div key={c.id} className={`grid ${COLS} items-start gap-4 border-b border-line/60 px-4 py-2.5 text-[13px]`}>
                <div className={cn('min-w-0', paused(c) && 'text-muted')}>
                  <div className="truncate font-medium" title={c.name}>{c.name}</div>
                  <div className="text-[11.5px] text-faint">{paused(c) ? 'Paused' : 'Enabled'} · {c.channel.replace(/_/g, ' ').toLowerCase()}</div>
                </div>
                <div className="min-w-0" title={c.reason}>
                  <span className="flex items-center gap-1.5 text-[12.5px] font-medium"><i className={`h-2 w-2 shrink-0 rounded-full ${v.dot}`} />{v.label}</span>
                  <span className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-faint">{c.reason}</span>
                </div>
                <span className="text-right tnum">{money(c.cost, cur)}</span>
                <span className="text-right tnum text-muted">{fmtNum(c.clicks)}</span>
                <span className="text-right tnum text-muted">{fmtNum(Math.round(c.conversions * 10) / 10)}</span>
                <span className="text-right tnum text-muted">{fmtNum(c.visits)}</span>
                <span className="text-right tnum">
                  {fmtNum(c.goalConversions)}
                  {c.rate != null && (
                    <span className="block text-[11.5px] text-faint">{fmtRate(c.rate)}
                      <InfoTip className="ml-1" label="About this rate" align="end">
                        {fmtNum(c.goalConversions)} of {fmtNum(c.visits)} visits reached a goal: {fmtRate(c.rate)}, with a 95% interval of {fmtRate(c.rateLow)} to {fmtRate(c.rateHigh)}. A wide interval means too few visits to be sure.
                      </InfoTip>
                    </span>)}
                </span>
                <span className="text-right tnum">{money(c.costPerConversion, cur)}</span>
                <span className="text-right tnum text-muted">{fmtRoas(c.roas)}</span>
                <span className="text-right tnum text-muted">
                  <span className={cn(c.lostToBudget != null && c.lostToBudget >= 0.1 && 'text-warn')}>{fmtShare(c.lostToBudget)}</span> / {fmtShare(c.lostToRank)}
                </span>
                <span className="text-right tnum text-muted">
                  {c.budget ? money(c.budget.daily, cur, true) : '–'}
                  {c.budget?.shared && <span className="block text-[11.5px] text-faint" title={`Shared by ${c.budget.campaigns} campaigns`}>shared by {c.budget.campaigns}</span>}
                </span>
              </div>
            );
          })}
      </div>
    </Card>
  );
}

export function Campaigns() {
  const { project } = useProject();
  const { range } = useTime();
  const set = useSetParams();
  const short = isShortRange(range);
  const r = useMemo(() => (short ? adsRange(range.to) : { from: range.from, to: range.to }), [range, short]);
  const report = useAdsReport(project.id, r, true);
  const data = report.data;
  const cover = data && data.attribution.adVisits ? data.attribution.matched / data.attribution.adVisits : null;
  return (
    <div className="space-y-4">
      {short && <p className="text-[12.5px] text-muted">Showing the last {ADS_DAYS} days: Google Ads counts whole days and its numbers are cached for a few minutes.{' '}
        <button className="cursor-pointer text-accent hover:underline" onClick={() => set({ range: '30d', from: null, to: null })}>Use 30 days for every page</button></p>}
      {report.isError ? <ErrorState error={report.error} retry={() => report.refetch()} /> : !data ? <><Skeleton className="h-24" /><Skeleton className="h-60" /><RowsSkeleton n={5} /></> : (<>
        <Kpis data={data} />
        <Charts data={data} />
        <CampaignsTable data={data} />
        <p className="flex items-start gap-1.5 text-[12px] text-muted">
          {cover != null && cover < 0.8 && <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn" />}
          <span>
            {data.attribution.adVisits
              ? <>{fmtNum(data.attribution.matched)} of {fmtNum(data.attribution.adVisits)} Google Ads visits could be matched to a campaign ({fmtRate(cover)}).</>
              : 'No Google Ads visits were recorded in this range.'}
            {cover != null && cover < 0.8 && <> Unmatched visits count for no campaign. <button className="cursor-pointer text-accent hover:underline" onClick={() => set({ tab: 'setup' })}>Check the campaign tagging</button></>}
            {data.judgedBy === 'google' && ' Too few visits are matched, so Google Ads’ own conversions decide the verdicts.'}
          </span>
        </p>
      </>)}
    </div>
  );
}
