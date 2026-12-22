import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AlertTriangle, ArrowRight, Bug, ExternalLink, KeyRound, Link2, LogIn, MousePointerClick, RefreshCw, Search, Settings2, TrendingDown, TrendingUp, Upload } from 'lucide-react';
import type { SearchConnection, SearchPageRow, SearchQueryRow, SearchReferrerSite, SearchReport, SearchSetup } from '../api/contract';
import {
  searchInstallUrl, useConnectServiceAccount, useDeleteGoogleApp, useDisconnectSearch, useGoals, useGoogleApp, usePickSearchSite, useSaveGoogleApp,
  useSearchPageQueries, useSearchReferrers, useSearchReport, useSearchSetup, useSearchSites, useSyncSearch,
} from '../api/hooks';
import { TimeChart } from '../charts/TimeChart';
import { cn, fmtNum, relTime } from '../lib/format';
import { FILTER_PARAM } from '../lib/filters';
import { isKiosk } from '../lib/kiosk';
import { useProject } from '../lib/project';
import { navigate, pageHref, useRoute, useSetParams } from '../lib/router';
import { useTime, type TimeRange } from '../lib/time';
import { InfoTip } from '../ui/InfoTip';
import { Button, Card, CardHeader, CopyButton, Delta, Dialog, Drawer, EmptyState, ErrorState, Field, Skeleton, useToast } from '../ui/kit';
import { fmtRate } from './Goals';
import { RowsSkeleton, TableHead, useSort } from './common';

const DAY = 86400e3;
/** Search Console counts whole days and is a day or two behind: shorter ranges show this many days instead. */
export const MIN_DAYS = 7, SHORT_RANGE_DAYS = 28;

/** The days a report shows for the picked range (also the Overview's Google Search card, so both share one request). */
export const isShortRange = (range: TimeRange) => range.ms < MIN_DAYS * DAY;
export const searchRange = (range: TimeRange): Pick<TimeRange, 'from' | 'to'> =>
  isShortRange(range) ? { from: new Date(Date.parse(range.to) - SHORT_RANGE_DAYS * DAY).toISOString(), to: range.to } : range;

export const fmtPos = (p: number | null) => (p == null ? '–' : p.toFixed(1));
export const fmtDay = (day: string, year = false) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}) });
const ratio = (a: number, b: number) => (b ? a / b : null);

/** Search Console's totals over the days of the range it has data for. */
export function searchTotals(data: SearchReport) {
  const days = data.series.filter((d) => d.hasSearch);
  const clicks = days.reduce((a, d) => a + d.clicks, 0), impressions = days.reduce((a, d) => a + d.impressions, 0);
  const position = impressions ? days.reduce((a, d) => a + (d.position ?? 0) * d.impressions, 0) / impressions : null;
  return { clicks, impressions, ctr: ratio(clicks, impressions), position };
}

// ---------------------------------------------------------------- page

export function SearchPage() {
  const { project } = useProject();
  const setup = useSearchSetup(project.id);
  const route = useRoute(); const set = useSetParams();
  const toast = useToast();

  // back from "Sign in with Google": ?google=connected|cancelled|scopes|error
  const result = route.params.get('google');
  useEffect(() => {
    if (!result) return;
    if (result === 'connected') toast({ title: 'Google account connected', body: 'Now pick the Search Console property', tone: 'good' });
    else if (result === 'scopes') toast({ title: 'Search Console access wasn’t granted', body: 'Tick the Search Console box on Google’s consent screen', tone: 'bad' });
    else if (result === 'error') toast({ title: 'Connecting Google failed', body: 'Try again, or connect with a service account', tone: 'bad' });
    set({ google: null });
    void setup.refetch();
  }, [result]); // eslint-disable-line react-hooks/exhaustive-deps

  if (setup.isError) return <ErrorState error={setup.error} retry={() => setup.refetch()} />;
  if (!setup.data) return <div className="space-y-4"><Skeleton className="h-24" /><Skeleton className="h-72" /></div>;
  const s = setup.data;
  if (!s.connection) return <ConnectCard setup={s} />;
  if (!s.connection.siteUrl) return <PropertyPicker setup={s} />;
  return <SearchReportView setup={s} connection={s.connection} />;
}

// ---------------------------------------------------------------- connecting

function ConnectCard({ setup, again }: { setup: SearchSetup; again?: boolean }) {
  const { project } = useProject();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const signIn = async () => {
    setBusy(true); setError('');
    try {
      const { url } = await searchInstallUrl(project.id);
      window.location.assign(url);
    } catch (e) {
      setError((e as Error).message); setBusy(false);
    }
  };
  return (
    <div className="mx-auto max-w-[860px] space-y-4">
      {!again && (
        <Card className="p-6">
          <div className="flex items-start gap-4">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent/12 text-accent"><Search size={19} /></span>
            <div className="space-y-2">
              <h2 className="text-[16px] font-semibold">Connect Google Search Console</h2>
              <p className="text-[13px] text-muted">
                See which searches bring people to {project.name}, and what they do once they arrive. Search Console’s clicks, impressions and
                position sit next to the visits WGO recorded from Google Search: per day, per landing page and per query, with bounces, conversions
                and JavaScript errors. WGO only reads Search Console, and copies the numbers once every few hours.
              </p>
            </div>
          </div>
        </Card>
      )}
      {!setup.canManage ? (
        <Card className="p-5 text-[13px] text-muted">Ask an owner of this project to connect Search Console.</Card>
      ) : (<>
        <Card className="p-5">
          <h3 className="text-[14px] font-semibold">Sign in with Google</h3>
          {setup.googleApp ? (<>
            <p className="mt-1 text-[12.5px] text-muted">Use the Google account that can see the site in Search Console. WGO asks for read-only access.</p>
            <Button variant="primary" className="mt-3" disabled={busy} onClick={signIn}><LogIn size={15} />Sign in with Google</Button>
            {error && <p className="mt-2 text-[12.5px] text-bad">{error}</p>}
          </>) : setup.admin ? (
            <GoogleAppSetup />
          ) : (
            <p className="mt-1 text-[12.5px] text-muted">This WGO has no Google app for signing in yet. An admin can add one here; until then, connect with a service account.</p>
          )}
        </Card>
        <ServiceAccountForm />
      </>)}
    </div>
  );
}

/** Admins: the install's Google OAuth client, so every project can "Sign in with Google". */
/**
 * Adding the install's Google app (OAuth client), for admins. The same app signs in to Search Console and Google Ads;
 * `api` is the Google Cloud API the page needs turned on.
 */
export function GoogleAppSetup({ api = 'search' }: { api?: 'search' | 'ads' }) {
  const app = useGoogleApp(true);
  const save = useSaveGoogleApp();
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const redirect = app.data?.redirectUrl ?? '';
  const submit = async () => {
    setError('');
    try { await save.mutateAsync({ clientId: clientId.trim(), clientSecret: secret.trim() || undefined }); } catch (e) { setError((e as Error).message); }
  };
  return (
    <div className="mt-1 space-y-3 text-[12.5px] text-muted">
      <p>This WGO has no Google app for signing in yet. As an admin you can add one; it then works in every project.</p>
      <ol className="list-decimal space-y-1 pl-5">
        <li>In <a className="text-accent hover:underline" href={`https://console.cloud.google.com/apis/library/${api === 'ads' ? 'googleads' : 'searchconsole'}.googleapis.com`} target="_blank" rel="noreferrer">Google Cloud</a>, turn on the <b className="text-fg">{api === 'ads' ? 'Google Ads API' : 'Google Search Console API'}</b>.</li>
        <li>Set up the OAuth consent screen and publish it (<i>In production</i>): sign-ins of an app left in testing expire after 7 days.</li>
        <li>Create an OAuth client ID of type <b className="text-fg">Web application</b> with this authorized redirect URI:
          <span className="mt-1 flex items-center gap-2"><code className="min-w-0 truncate rounded bg-[var(--hl)] px-1.5 py-0.5 text-fg">{redirect || '…'}</code>{redirect && <CopyButton text={redirect} />}</span>
        </li>
        <li>Paste its client ID and secret:</li>
      </ol>
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label="Client ID"><input className="field" name="google-client-id" autoComplete="off" spellCheck={false} data-1p-ignore data-lpignore="true" data-bwignore value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="1234…-abc.apps.googleusercontent.com" /></Field>
        <Field label="Client secret"><input className="field" type="password" name="google-client-secret" autoComplete="new-password" spellCheck={false} data-1p-ignore data-lpignore="true" data-bwignore value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="GOCSPX-…" /></Field>
      </div>
      {error && <p className="rounded-lg bg-bad/10 px-3 py-2 text-bad">{error}</p>}
      <Button variant="primary" disabled={!clientId.trim() || save.isPending} onClick={submit}>Save Google app</Button>
    </div>
  );
}

function ServiceAccountForm({ onDone }: { onDone?: () => void }) {
  const { project } = useProject();
  const connect = useConnectServiceAccount(project.id);
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const readFile = (f: File | undefined) => { if (f) void f.text().then(setKey); };
  const submit = async () => {
    setError('');
    try { await connect.mutateAsync(key); onDone?.(); } catch (e) { setError((e as Error).message); }
  };
  return (
    <Card className="p-5">
      <h3 className="flex items-center gap-2 text-[14px] font-semibold"><KeyRound size={15} className="text-faint" />Or use a service account</h3>
      <p className="mt-1 text-[12.5px] text-muted">No sign-in that can expire, and no Google app needed.</p>
      <ol className="mt-3 list-decimal space-y-1 pl-5 text-[12.5px] text-muted">
        <li>In a Google Cloud project, turn on the <a className="text-accent hover:underline" href="https://console.cloud.google.com/apis/library/searchconsole.googleapis.com" target="_blank" rel="noreferrer">Google Search Console API</a>.</li>
        <li>Create a <a className="text-accent hover:underline" href="https://console.cloud.google.com/iam-admin/serviceaccounts" target="_blank" rel="noreferrer">service account</a> (it needs no roles), then Keys → Add key → JSON.</li>
        <li>In Search Console, open the property’s Settings → Users and permissions and add the service account’s email. <i>Restricted</i> is enough.</li>
        <li>Paste the key file here, or choose it:</li>
      </ol>
      <textarea className="field mt-3 h-28 font-mono text-[11.5px]" value={key} onChange={(e) => setKey(e.target.value)} placeholder='{ "type": "service_account", "client_email": "…", "private_key": "…" }' spellCheck={false} />
      {error && <p className="mt-2 rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">{error}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={!key.trim() || connect.isPending} onClick={submit}>Connect</Button>
        <label className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-line px-3 text-[12.5px] text-muted hover:text-fg">
          <Upload size={14} />Choose key file<input type="file" accept=".json,application/json" className="hidden" onChange={(e) => readFile(e.target.files?.[0])} />
        </label>
        <span className="text-[11.5px] text-faint">The key is kept on the server and never shown again.</span>
      </div>
    </Card>
  );
}

function PropertyPicker({ setup, onDone }: { setup: SearchSetup; onDone?: () => void }) {
  const { project } = useProject();
  const conn = setup.connection!;
  const sites = useSearchSites(project.id, setup.canManage);
  const pick = usePickSearchSite(project.id);
  const [chosen, setChosen] = useState<string | null>(conn.siteUrl);
  const [error, setError] = useState('');
  useEffect(() => { if (!chosen && sites.data?.length) setChosen(sites.data[0].siteUrl); }, [sites.data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!setup.canManage) return <Card className="mx-auto max-w-[860px] p-5 text-[13px] text-muted">Search Console is connected as {conn.account}. A project owner still has to pick the property.</Card>;
  const submit = async () => {
    if (!chosen) return;
    setError('');
    try { await pick.mutateAsync(chosen); onDone?.(); } catch (e) { setError((e as Error).message); }
  };
  return (
    <Card className={cn('p-5', !onDone && 'mx-auto max-w-[860px]')}>
      <h3 className="text-[14px] font-semibold">Which Search Console property is {project.name}?</h3>
      <p className="mt-1 text-[12.5px] text-muted">Properties {conn.account} can read.</p>
      {sites.isError ? <p className="mt-3 rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">{(sites.error as Error).message}</p>
        : !sites.data ? <div className="mt-3 space-y-2"><Skeleton className="h-9" /><Skeleton className="h-9" /></div>
        : sites.data.length === 0 ? (
          <p className="mt-3 text-[12.5px] text-muted">
            {conn.auth === 'service_account'
              ? <>The service account can’t see any property yet. In Search Console, open the property’s Settings → Users and permissions, add <code className="text-fg">{conn.account}</code>, then reload this page.</>
              : <>This Google account can’t see any property in Search Console. Connect with an account that can.</>}
          </p>)
        : (
          <div className="mt-3 divide-y divide-line/60 rounded-lg border border-line">
            {sites.data.map((x) => (
              <label key={x.siteUrl} className="flex cursor-pointer items-center gap-3 px-3 py-2.5 text-[13px] hover:bg-[var(--hl)]">
                <input type="radio" name="gsc-site" checked={chosen === x.siteUrl} onChange={() => setChosen(x.siteUrl)} />
                <span className="min-w-0 flex-1 truncate font-medium">{x.siteUrl.replace(/^sc-domain:/, '')}</span>
                <span className="shrink-0 text-[11.5px] text-faint">{x.siteUrl.startsWith('sc-domain:') ? 'Domain property' : 'URL prefix'}{x.matches ? ' · this project’s site' : ''}</span>
              </label>
            ))}
          </div>)}
      {error && <p className="mt-2 rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">{error}</p>}
      <div className="mt-3 flex items-center gap-2">
        <Button variant="primary" disabled={!chosen || pick.isPending || chosen === conn.siteUrl} onClick={submit}>{pick.isPending ? 'Fetching the last days…' : 'Use this property'}</Button>
        {conn.siteUrl && chosen !== conn.siteUrl && <span className="text-[11.5px] text-faint">Switching deletes the numbers stored for {conn.siteUrl.replace(/^sc-domain:/, '')}.</span>}
      </div>
    </Card>
  );
}

/** Owners: change the property, connect again or disconnect. */
function ManageDialog({ open, onClose, setup }: { open: boolean; onClose: () => void; setup: SearchSetup }) {
  const { project } = useProject();
  const disconnect = useDisconnectSearch(project.id);
  const deleteApp = useDeleteGoogleApp();
  const [mode, setMode] = useState<'menu' | 'reconnect'>('menu');
  useEffect(() => { if (open) setMode('menu'); }, [open]);
  const conn = setup.connection!;
  return (
    <Dialog open={open} onClose={onClose} width={640} title="Search Console connection">
      {mode === 'reconnect' ? <ConnectCard setup={setup} again /> : (
        <div className="space-y-4">
          <p className="text-[12.5px] text-muted">
            Connected as <b className="text-fg">{conn.account}</b> ({conn.auth === 'oauth' ? 'Google account' : 'service account'}) by {conn.connectedBy}, {relTime(conn.connectedAt)}.
            {conn.storedFrom && <> Stored: {fmtDay(conn.storedFrom, true)} to {conn.searchThrough ? fmtDay(conn.searchThrough, true) : 'now'}.</>}
          </p>
          <PropertyPicker setup={setup} onDone={onClose} />
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setMode('reconnect')}><KeyRound size={14} />Connect again</Button>
            <Button variant="danger" disabled={disconnect.isPending} onClick={() => {
              if (confirm('Disconnect Search Console? The numbers stored for this project are deleted.')) disconnect.mutate(undefined, { onSuccess: onClose });
            }}>Disconnect</Button>
            {setup.admin && setup.googleApp && (
              <Button variant="ghost" className="ml-auto" onClick={() => { if (confirm('Remove the Google app from this WGO? “Sign in with Google” stops working in every project, and connections made with it stop syncing.')) deleteApp.mutate(); }}>Remove Google app</Button>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------- report

function ConnectionBar({ setup, connection }: { setup: SearchSetup; connection: SearchConnection }) {
  const { project } = useProject();
  const sync = useSyncSearch(project.id);
  const [manage, setManage] = useState(false);
  const toast = useToast();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[12.5px] text-muted">
      <span className="font-medium text-fg">{connection.siteUrl!.replace(/^sc-domain:/, '')}</span>
      <span>
        {connection.searchThrough ? <>Search Console data through {fmtDay(connection.searchThrough)}</> : 'Fetching the first days from Search Console…'}
        {connection.lastSyncAt && <> · checked {relTime(connection.lastSyncAt)}</>}
      </span>
      <span className="ml-auto flex items-center gap-1.5">
        {!isKiosk() && <Button size="sm" variant="ghost" disabled={sync.isPending} title="Fetch the latest days from Search Console now"
          onClick={() => sync.mutate(undefined, { onError: (e) => toast({ title: 'Sync failed', body: (e as Error).message, tone: 'bad' }) })}>
          <RefreshCw size={13} className={cn(sync.isPending && 'animate-spin')} />Sync now
        </Button>}
        {setup.canManage && !isKiosk() && <Button size="sm" variant="ghost" onClick={() => setManage(true)}><Settings2 size={13} />Manage</Button>}
      </span>
      {setup.canManage && <ManageDialog open={manage} onClose={() => setManage(false)} setup={setup} />}
    </div>
  );
}

function SearchReportView({ setup, connection }: { setup: SearchSetup; connection: SearchConnection }) {
  const { project } = useProject(); const { range } = useTime();
  const set = useSetParams(); const route = useRoute();
  const goals = useGoals(project.id);
  const goal = route.params.get('goal') ?? undefined;
  // short ranges: the last 28 days (Search Console has whole days only, a day or two late)
  const short = isShortRange(range);
  const r = useMemo(() => searchRange(range), [range]);
  const report = useSearchReport(project.id, r, goal, true);
  const [page, setPage] = useState<string | null>(null);

  const data = report.data;
  return (
    <div className="space-y-4">
      <ConnectionBar setup={setup} connection={connection} />
      {connection.error && (
        <div className="flex items-start gap-2.5 rounded-lg border border-bad/30 bg-bad/8 px-3 py-2.5 text-[12.5px]">
          <AlertTriangle size={15} className="mt-0.5 shrink-0 text-bad" />
          <p><span className="font-medium text-fg">The last sync failed:</span> {connection.error}{setup.canManage ? ' Use Manage to connect again or pick another property.' : ' A project owner can connect it again.'}</p>
        </div>
      )}
      {short && (
        <p className="text-[12.5px] text-muted">
          Showing the last {SHORT_RANGE_DAYS} days: Search Console counts whole days and is a day or two behind.{' '}
          <button className="text-accent hover:underline cursor-pointer" onClick={() => set({ range: '30d', from: null, to: null })}>Use 30 days for every page</button>
        </p>
      )}
      {report.isError ? <ErrorState error={report.error} retry={() => report.refetch()} /> : !data ? <><Skeleton className="h-24" /><Skeleton className="h-72" /></> : (<>
        <Kpis data={data} />
        <Card>
          <CardHeader title="Clicks from Google, and the visits they became"
            sub={<>Search Console’s clicks per day next to the sessions WGO recorded landing from Google Search.{data.searchThrough && data.searchThrough < data.to ? ` Search Console has no numbers after ${fmtDay(data.searchThrough)} yet.` : ''}</>} />
          <div className="px-4 pb-4"><DayChart data={data} /></div>
        </Card>
        <Insights data={data} onPage={setPage} />
        <PagesCard data={data} goals={goals.data ?? []} goal={goal} setGoal={(g) => set({ goal: g ?? null })} onPage={setPage} />
        <QueriesCard data={data} />
        <ReferrersCard range={r} goal={goal} />
        <PageDrawer path={page} onClose={() => setPage(null)} range={r} data={data} />
      </>)}
    </div>
  );
}

/** A value's trend against the same number of days before; nothing when there's nothing to compare (or both are 0). */
function trend(cur: number | null | undefined, prev: number | null | undefined, invert?: boolean): ReactNode {
  if (cur == null || prev == null || (cur === 0 && prev === 0)) return null;
  return <Delta cur={cur} prev={prev} invert={invert} />;
}
/** A table cell: the value, with its trend on a line under it (kept, empty, when the table shows trends at all). */
function Cell({ children, t, lines, className }: { children: ReactNode; t?: ReactNode; lines: boolean; className?: string }) {
  return (
    <span className={cn('flex flex-col items-end text-right tnum', className)}>
      <span>{children}</span>
      {lines && <span className="h-4 leading-4">{t}</span>}
    </span>
  );
}
const rateOf = (n: number | null | undefined, of: number | null | undefined) => (n == null || !of ? null : n / of);

export function Kpi({ label, value, sub, tip }: { label: string; value: ReactNode; sub?: ReactNode; tip?: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="flex items-center gap-1 text-[12px] font-medium text-muted">{label}{tip && <InfoTip label={`About ${label.toLowerCase()}`}>{tip}</InfoTip>}</div>
      <div className="mt-1.5 text-[22px] font-semibold tracking-tight tnum">{value}</div>
      {sub && <div className="mt-0.5 text-[12px] text-faint">{sub}</div>}
    </Card>
  );
}

function Kpis({ data }: { data: SearchReport }) {
  // Search Console over the whole range; visits and conversions over the days both have
  const { clicks, impressions, ctr, position: pos } = searchTotals(data);
  const p = data.previous;
  const t = data.totals;
  const pv = data.previousVisits;
  const reach = ratio(t.visits, t.clicks);
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      <Kpi label="Clicks" value={fmtNum(clicks)} sub={p ? <Delta cur={clicks} prev={p.clicks} /> : 'in Google Search'} />
      <Kpi label="Impressions" value={fmtNum(impressions)} sub={p ? <Delta cur={impressions} prev={p.impressions} /> : 'in Google Search'} />
      <Kpi label="CTR" value={fmtRate(ctr)} sub={p?.ctr != null && ctr != null ? <Delta cur={ctr} prev={p.ctr} /> : 'clicks ÷ impressions'} />
      <Kpi label="Average position" value={fmtPos(pos)} sub={p?.position != null && pos != null ? <Delta cur={pos} prev={p.position} invert /> : 'lower is better'} />
      <Kpi label="Visits from Google" value={fmtNum(t.visits)}
        sub={<>{pv && <Delta cur={t.visits} prev={pv.visits} />}<span className={cn(pv && 'ml-1.5')}>{reach != null ? `${fmtRate(reach)} of clicks` : 'no days to compare'}</span></>}
        tip={<>Sessions whose first page came from a google.* referrer, without an ad click, over the days Search Console and WGO’s raw events both cover
          {data.compareFrom && data.compareTo ? ` (${fmtDay(data.compareFrom)} to ${fmtDay(data.compareTo)})` : ''}. Fewer visits than clicks is normal: visitors who
          block scripts or leave before the page loads aren’t recorded, and Search Console counts some clicks twice.</>} />
      <Kpi label={data.goal ? `Converted: ${data.goal.name}` : 'Conversions'} value={t.conversions == null ? '–' : fmtNum(t.conversions)}
        sub={t.conversions == null ? 'no goal' : <>{pv?.conversions != null && <Delta cur={t.conversions} prev={pv.conversions} />}<span className={cn(pv?.conversions != null && 'ml-1.5')}>{fmtRate(ratio(t.conversions, t.visits))} of visits from Google</span></>} />
    </div>
  );
}

function DayChart({ data }: { data: SearchReport }) {
  const times = data.series.map((d) => new Date(`${d.day}T00:00:00`).getTime());
  const series = [
    { key: 'clicks', label: 'Clicks (Search Console)', color: 'var(--s1)', values: data.series.map((d) => (d.hasSearch ? d.clicks : null)) },
    { key: 'visits', label: 'Visits from Google (WGO)', color: 'var(--s5)', values: data.series.map((d) => d.visits) },
  ];
  const tipRows = (i: number) => {
    const d = data.series[i];
    return d?.hasSearch ? [{ label: 'Impressions', value: fmtNum(d.impressions) }, { label: 'Position', value: fmtPos(d.position) }] : [];
  };
  return <TimeChart times={times} series={series} mode="line" height={240} bucketMs={DAY} zoom={false} tipRows={tipRows} />;
}

// ---------------------------------------------------------------- what stands out

interface Insight { key: string; icon: ReactNode; text: ReactNode; path?: string }

function Insights({ data, onPage }: { data: SearchReport; onPage: (p: string) => void }) {
  const items = useMemo(() => insights(data), [data]);
  if (!items.length) return null;
  return (
    <Card>
      <CardHeader title="Worth a look" sub="Pages where search traffic and what visitors do don’t line up." />
      <ul className="divide-y divide-line/60 border-t border-line/60">
        {items.map((x) => (
          <li key={x.key} className="flex items-start gap-3 px-4 py-3 text-[13px]">
            <span className="mt-0.5 shrink-0 text-faint">{x.icon}</span>
            <p className="min-w-0 flex-1 text-muted">{x.text}</p>
            {x.path && <button onClick={() => onPage(x.path!)} className="shrink-0 text-[12px] text-accent hover:underline cursor-pointer">Queries<ArrowRight size={12} className="ml-0.5 inline" /></button>}
          </li>
        ))}
      </ul>
    </Card>
  );
}

const P = ({ children }: { children: ReactNode }) => <code className="text-fg">{children}</code>;

/** Simple, explainable rules over the pages table; at most one finding per rule, the strongest. */
export function insights(data: SearchReport): Insight[] {
  const pages = data.pages.filter((p) => p.impressions > 0 || p.visits > 0);
  const impressions = pages.reduce((a, p) => a + p.impressions, 0);
  const clicks = pages.reduce((a, p) => a + p.clicks, 0);
  const siteCtr = ratio(clicks, impressions) ?? 0;
  const out: Insight[] = [];
  // close to page one: positions 8-20 with a real share of impressions
  const near = pages.filter((p) => p.position != null && p.position >= 8 && p.position <= 20 && p.impressions >= impressions * 0.03).sort((a, b) => b.impressions - a.impressions)[0];
  if (near) out.push({ key: 'near', path: near.path, icon: <TrendingUp size={15} />, text: <><P>{near.path}</P> shows up {fmtNum(near.impressions)} times at an average position of {fmtPos(near.position)}, around the bottom of page one or on page two. Moving it up a few places is where the most new visitors are.</> });
  // ranks well, rarely clicked: top-5 position, CTR under half the site's
  const unclicked = pages.filter((p) => p.position != null && p.position <= 5 && p.impressions >= impressions * 0.03 && (p.ctr ?? 0) < siteCtr * 0.5).sort((a, b) => b.impressions - a.impressions)[0];
  if (unclicked) out.push({ key: 'ctr', path: unclicked.path, icon: <MousePointerClick size={15} />, text: <><P>{unclicked.path}</P> ranks at {fmtPos(unclicked.position)} but only {fmtRate(unclicked.ctr)} of searchers click it ({fmtRate(siteCtr)} across the site). Its title and description in the results may not match what people search for.</> });
  // search visitors hit errors
  const errors = pages.filter((p) => p.visits >= 10 && p.errorSessions >= 3 && p.errorSessions / p.visits >= 0.05).sort((a, b) => b.errorSessions - a.errorSessions)[0];
  if (errors) out.push({ key: 'err', path: errors.path, icon: <Bug size={15} />, text: <>{fmtRate(errors.errorSessions / errors.visits)} of visitors Google sends to <P>{errors.path}</P> hit a JavaScript error ({fmtNum(errors.errorSessions)} of {fmtNum(errors.visits)}).</> });
  // traffic that doesn't stay: bounce rate well above the rest
  const visits = pages.reduce((a, p) => a + p.visits, 0), bounces = pages.reduce((a, p) => a + p.bounces, 0);
  const siteBounce = ratio(bounces, visits) ?? 0;
  const leaves = pages.filter((p) => p.visits >= 20 && p.bounces / p.visits >= Math.max(0.6, siteBounce * 1.4)).sort((a, b) => b.visits - a.visits)[0];
  if (leaves) out.push({ key: 'bounce', path: leaves.path, icon: <TrendingDown size={15} />, text: <>{fmtRate(leaves.bounces / leaves.visits)} of visitors from Google leave <P>{leaves.path}</P> without a second page or a click ({fmtRate(siteBounce)} across search landing pages). Check that it answers the queries that bring them.</> });
  // converts well but gets little search traffic
  if (data.goal) {
    const conv = data.totals.conversions ?? 0;
    const rate = ratio(conv, data.totals.visits) ?? 0;
    const strong = pages.filter((p) => p.visits >= 10 && p.conversions != null && p.conversions / p.visits >= rate * 1.5 && p.position != null && p.position > 6).sort((a, b) => b.conversions! / b.visits - a.conversions! / a.visits)[0];
    if (strong && rate > 0) out.push({ key: 'conv', path: strong.path, icon: <TrendingUp size={15} />, text: <>Visitors who land on <P>{strong.path}</P> from Google reach “{data.goal.name}” {fmtRate(strong.conversions! / strong.visits)} of the time ({fmtRate(rate)} on average), yet it ranks at {fmtPos(strong.position)}. Better rankings here would pay off most.</> });
  }
  // far fewer visits than clicks: the script may be missing or blocked
  const reach = ratio(data.totals.visits, data.totals.clicks);
  if (reach != null && data.totals.clicks >= 50 && reach < 0.5) out.push({ key: 'gap', icon: <AlertTriangle size={15} />, text: <>WGO recorded {fmtNum(data.totals.visits)} visits from Google against {fmtNum(data.totals.clicks)} clicks in Search Console ({fmtRate(reach)}). Pages without the WGO script, a consent banner that holds it back, or redirects that drop the referrer can explain the gap.</> });
  return out;
}

// ---------------------------------------------------------------- tables

const PAGE_COLS = 'grid-cols-[minmax(200px,2fr)_repeat(8,minmax(78px,1fr))]';
type PageKey = 'path' | 'impressions' | 'clicks' | 'ctr' | 'position' | 'visits' | 'bounce' | 'conv' | 'errors';
const PAGE_SORT: Record<PageKey, (p: SearchPageRow) => string | number | null> = {
  path: (p) => p.path, impressions: (p) => p.impressions, clicks: (p) => p.clicks, ctr: (p) => p.ctr, position: (p) => p.position,
  visits: (p) => p.visits, bounce: (p) => ratio(p.bounces, p.visits), conv: (p) => (p.conversions == null ? null : ratio(p.conversions, p.visits)), errors: (p) => p.errorSessions,
};

function PagesCard({ data, goals, goal, setGoal, onPage }: { data: SearchReport; goals: Array<{ id: string; name: string }>; goal: string | undefined; setGoal: (g: string | undefined) => void; onPage: (p: string) => void }) {
  const { sorted, sort, onSort } = useSort(data.pages, PAGE_SORT, { key: 'clicks', dir: 'desc' });
  const compared = data.compareFrom && data.compareTo ? `${fmtDay(data.compareFrom)} to ${fmtDay(data.compareTo)}` : null;
  const lines = data.pages.some((p) => p.previous || p.previousVisits);
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="Landing pages"
        sub={compared ? `Search Console and the visits Google sent, over the days both have (${compared}). Click a page for its queries.` : 'No days with both Search Console data and raw events yet, so there are no visits to compare.'}
        right={goals.length > 0 && (
          <label className="flex items-center gap-2 text-[12px] text-muted">Goal
            <select className="field !h-8 !w-auto !py-0 text-[12.5px]" value={goal ?? data.goal?.id ?? 'none'} onChange={(e) => setGoal(e.target.value === (goals[0]?.id ?? '') ? undefined : e.target.value)}>
              {goals.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
              <option value="none">No goal</option>
            </select>
          </label>)} />
      <div className="min-w-[980px]">
        <TableHead className={PAGE_COLS} sort={sort} onSort={(k) => onSort(k as PageKey)} cols={[
          ['Page', '', 'path'], ['Impressions', 'text-right', 'impressions'], ['Clicks', 'text-right', 'clicks'], ['CTR', 'text-right', 'ctr'], ['Position', 'text-right', 'position'],
          ['Visits', 'text-right', 'visits'], ['Bounced', 'text-right', 'bounce'], ['Converted', 'text-right', 'conv'], ['Errors', 'text-right', 'errors'],
        ]} />
        {!sorted?.length ? <EmptyState pinned icon={<Search size={20} />} title="No landing pages yet">Search Console has no pages with impressions in this range.</EmptyState>
          : sorted.slice(0, 200).map((p) => (
            <button key={p.path} onClick={() => onPage(p.path)} className={`grid w-full ${PAGE_COLS} items-center gap-4 border-b border-line/60 px-4 py-2.5 text-left text-[13px] transition-colors hover:bg-[var(--hl)] cursor-pointer`}>
              <span className="min-w-0 truncate font-medium" title={p.path}>{p.path}{lines && <span className="block h-4" />}</span>
              <Cell lines={lines} className="text-muted" t={trend(p.impressions, p.previous?.impressions)}>{fmtNum(p.impressions)}</Cell>
              <Cell lines={lines} t={trend(p.clicks, p.previous?.clicks)}>{fmtNum(p.clicks)}</Cell>
              <Cell lines={lines} className="text-muted" t={trend(p.ctr, p.previous?.ctr)}>{fmtRate(p.ctr)}</Cell>
              <Cell lines={lines} className="text-muted" t={trend(p.position, p.previous?.position, true)}>{fmtPos(p.position)}</Cell>
              <Cell lines={lines} t={trend(p.visits, p.previousVisits?.visits)}>{fmtNum(p.visits)}</Cell>
              <Cell lines={lines} className="text-muted" t={trend(rateOf(p.bounces, p.visits), rateOf(p.previousVisits?.bounces, p.previousVisits?.visits), true)}>{p.visits ? fmtRate(p.bounces / p.visits) : '–'}</Cell>
              <Cell lines={lines} t={trend(rateOf(p.conversions, p.visits), rateOf(p.previousVisits?.conversions, p.previousVisits?.visits))}>{p.conversions == null || !p.visits ? '–' : fmtRate(p.conversions / p.visits)}</Cell>
              <Cell lines={lines} className={p.errorSessions && p.visits && p.errorSessions / p.visits >= 0.05 ? 'text-bad' : 'text-muted'} t={trend(p.errorSessions, p.previousVisits?.errorSessions, true)}>{p.errorSessions ? fmtNum(p.errorSessions) : '–'}</Cell>
            </button>
          ))}
      </div>
      <p className="flex items-center gap-1 px-4 py-2.5 text-[11.5px] text-faint">
        Visits, bounces, conversions and errors count sessions that landed on the page from Google Search.
        {lines && !data.previousVisits && ' They have no trend: raw events don’t reach back to the days before.'}
        <InfoTip label="How are these counted?" align="end">
          <b className="text-fg">Visits</b>: sessions whose first page view came from a google.* referrer, leaving out ad clicks (a gclid or a paid utm_medium).
          {' '}<b className="text-fg">Bounced</b>: viewed only that page and clicked nothing. <b className="text-fg">Converted</b>: reached the goal in the same session.
          {' '}<b className="text-fg">Errors</b>: hit a JavaScript error. Search Console counts days in Pacific Time, so WGO counts the same days. Page URLs are matched
          by path, without query strings. The arrows compare each number with the same number of days just before; “new” means it was 0 then.
        </InfoTip>
      </p>
    </Card>
  );
}

const QUERY_COLS = 'grid-cols-[minmax(200px,2fr)_repeat(4,minmax(78px,0.8fr))_minmax(160px,1.4fr)_minmax(90px,0.8fr)]';
type QueryKey = 'query' | 'impressions' | 'clicks' | 'ctr' | 'position' | 'path' | 'est';
const QUERY_SORT: Record<QueryKey, (q: SearchQueryRow) => string | number | null> = {
  query: (q) => q.query, impressions: (q) => q.impressions, clicks: (q) => q.clicks, ctr: (q) => q.ctr, position: (q) => q.position, path: (q) => q.path, est: (q) => q.estConversions,
};

function QueryRows({ rows, showPage }: { rows: SearchQueryRow[]; showPage: boolean }) {
  const { sorted, sort, onSort } = useSort(rows, QUERY_SORT, { key: 'clicks', dir: 'desc' });
  const cols = showPage ? QUERY_COLS : 'grid-cols-[minmax(180px,2fr)_repeat(4,minmax(70px,0.8fr))]';
  const lines = rows.some((q) => q.previous);
  return (<>
    <TableHead className={cols} sort={sort} onSort={(k) => onSort(k as QueryKey)} cols={[
      ['Query', '', 'query'], ['Impressions', 'text-right', 'impressions'], ['Clicks', 'text-right', 'clicks'], ['CTR', 'text-right', 'ctr'], ['Position', 'text-right', 'position'],
      ...(showPage ? [['Lands on', '', 'path'], ['Est. conv.', 'text-right', 'est']] as Array<[string, string, string]> : []),
    ]} />
    {sorted?.map((q) => (
      <div key={q.query} className={`grid ${cols} items-center gap-4 border-b border-line/60 px-4 py-2.5 text-[13px]`}>
        <span className="min-w-0 truncate font-medium" title={q.query}>{q.query}{lines && <span className="block h-4" />}</span>
        <Cell lines={lines} className="text-muted" t={trend(q.impressions, q.previous?.impressions)}>{fmtNum(q.impressions)}</Cell>
        <Cell lines={lines} t={trend(q.clicks, q.previous?.clicks)}>{fmtNum(q.clicks)}</Cell>
        <Cell lines={lines} className="text-muted" t={trend(q.ctr, q.previous?.ctr)}>{fmtRate(q.ctr)}</Cell>
        <Cell lines={lines} className="text-muted" t={trend(q.position, q.previous?.position, true)}>{fmtPos(q.position)}</Cell>
        {showPage && <span className="min-w-0 truncate text-muted" title={q.path ?? ''}>{q.path ?? '–'}{q.paths > 1 && <span className="text-faint"> +{q.paths - 1}</span>}{lines && <span className="block h-4" />}</span>}
        {showPage && <Cell lines={lines} t={trend(q.estConversions, q.previous?.estConversions)}>{q.estConversions == null ? '–' : q.estConversions < 0.5 && q.estConversions > 0 ? '<1' : fmtNum(Math.round(q.estConversions))}</Cell>}
      </div>
    ))}
  </>);
}

function QueriesCard({ data }: { data: SearchReport }) {
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="Search queries" sub="What people searched for when the site showed up, over the whole range. Google leaves out rare queries for privacy." />
      <div className="min-w-[900px]">
        {data.queries.length ? <QueryRows rows={data.queries} showPage /> : <EmptyState pinned icon={<Search size={20} />} title="No queries yet">Search Console has no queries for this range.</EmptyState>}
      </div>
      {data.goal && (
        <p className="flex items-center gap-1 px-4 py-2.5 text-[11.5px] text-faint">
          Est. conv.: an estimate, as Google doesn’t pass the query to the site.
          <InfoTip label="How is this estimated?" align="end">
            For each page the query sends clicks to: its clicks × the share of visitors from Google who reached “{data.goal.name}” after landing on that page.
          </InfoTip>
        </p>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- sites linking here

const REF_COLS = 'grid-cols-[minmax(200px,2fr)_repeat(3,minmax(78px,0.7fr))_minmax(160px,1.4fr)_repeat(2,minmax(96px,0.8fr))]';
type RefKey = 'host' | 'visits' | 'bounce' | 'conv' | 'landing' | 'first' | 'last';
const REF_SORT: Record<RefKey, (s: SearchReferrerSite) => string | number | null> = {
  host: (s) => s.host, visits: (s) => s.visits, bounce: (s) => ratio(s.bounces, s.visits), conv: (s) => (s.conversions == null ? null : ratio(s.conversions, s.visits)),
  landing: (s) => s.landings[0]?.path ?? null, first: (s) => s.firstSeen, last: (s) => s.lastSeen,
};
const fmtDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/** The sites visitors followed a link from, from WGO's own visits: Search Console's API has no list of linking sites. */
function ReferrersCard({ range, goal }: { range: { from: string; to: string }; goal: string | undefined }) {
  const { project } = useProject();
  const res = useSearchReferrers(project.id, range, goal);
  const [open, setOpen] = useState<string | null>(null);
  const data = res.data;
  const { sorted, sort, onSort } = useSort(data?.sites, REF_SORT, { key: 'visits', dir: 'desc' });
  const site = data?.sites.find((x) => x.host === open) ?? null;
  const lines = !!data?.previousFrom;
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="Sites linking here"
        sub={<>Sites whose links visitors followed to get here{data?.rawFrom ? `, since ${fmtDate(data.rawFrom)} (raw events start there)` : ''}. Search engines, AI assistants and ad clicks are left out. Click a site for the pages that link.</>}
        right={<InfoTip label="Why not Google’s list of linking sites?" align="end">
          Search Console’s API doesn’t share its Links report, so WGO lists the links it sees visitors use. A link nobody clicked in this range doesn’t show up.
          Most browsers send only the linking site, not the page, so the linking page is known only for some sites.
        </InfoTip>} />
      <div className="min-w-[960px]">
        <TableHead className={REF_COLS} sort={sort} onSort={(k) => onSort(k as RefKey)} cols={[
          ['Site', '', 'host'], ['Visits', 'text-right', 'visits'], ['Bounced', 'text-right', 'bounce'], ['Converted', 'text-right', 'conv'],
          ['Lands on', '', 'landing'], ['First visit', 'text-right', 'first'], ['Latest visit', 'text-right', 'last'],
        ]} />
        {res.isError ? <ErrorState error={res.error} retry={() => res.refetch()} />
          : !sorted ? <RowsSkeleton n={4} />
          : !sorted.length ? <EmptyState pinned icon={<Link2 size={20} />} title="No visits from other sites yet">Visits that arrive by a link on another site show up here, with the site and the page they landed on.</EmptyState>
          : sorted.map((x) => (
            <button key={x.host} onClick={() => setOpen(x.host)} className={`grid w-full ${REF_COLS} items-center gap-4 border-b border-line/60 px-4 py-2.5 text-left text-[13px] transition-colors hover:bg-[var(--hl)] cursor-pointer`}>
              <span className="min-w-0 truncate font-medium" title={x.host}>{x.host}{x.links.length > 0 && <span className="font-normal text-faint"> · {x.links.length} {x.links.length === 1 ? 'page' : 'pages'}</span>}{lines && <span className="block h-4" />}</span>
              <Cell lines={lines} t={trend(x.visits, x.previous?.visits)}>{fmtNum(x.visits)}</Cell>
              <Cell lines={lines} className="text-muted" t={trend(rateOf(x.bounces, x.visits), rateOf(x.previous?.bounces, x.previous?.visits), true)}>{x.visits ? fmtRate(x.bounces / x.visits) : '–'}</Cell>
              <Cell lines={lines} t={trend(rateOf(x.conversions, x.visits), rateOf(x.previous?.conversions, x.previous?.visits))}>{x.conversions == null || !x.visits ? '–' : fmtRate(x.conversions / x.visits)}</Cell>
              <span className="min-w-0 truncate text-muted" title={x.landings[0]?.path ?? ''}>{x.landings[0]?.path ?? '–'}{x.landings.length > 1 && <span className="text-faint"> +{x.landings.length - 1}</span>}{lines && <span className="block h-4" />}</span>
              <Cell lines={lines} className="text-muted">{fmtDate(x.firstSeen)}</Cell>
              <Cell lines={lines} className="text-muted">{relTime(x.lastSeen)}</Cell>
            </button>
          ))}
      </div>
      {(!!data?.otherSites || (!!data?.sites.length && !data.previousFrom)) && (
        <p className="px-4 py-2.5 text-[11.5px] text-faint">
          {!!data.otherSites && `${fmtNum(data.otherSites)} more ${data.otherSites === 1 ? 'site' : 'sites'} with fewer visits. `}
          {!lines && !!data.sites.length && 'No trends: raw events don’t reach back as far before the range.'}
        </p>
      )}
      <SiteDrawer site={site} goal={data?.goal ?? null} onClose={() => setOpen(null)} />
    </Card>
  );
}

function SiteDrawer({ site, goal, onClose }: { site: SearchReferrerSite | null; goal: { name: string } | null; onClose: () => void }) {
  const { project } = useProject(); const route = useRoute();
  const eventsHref = site ? pageHref(project.id, 'events', route.params, { [FILTER_PARAM.events]: JSON.stringify([{ field: 'visitReferrer', op: 'contains', value: site.host }]) }) : '';
  const list = (rows: Array<{ key: string; visits: number; href?: string }>) => (
    <Card>
      {rows.map((x) => (
        <div key={x.key} className="flex items-center gap-3 border-b border-line/60 px-4 py-2.5 text-[13px] last:border-b-0">
          {x.href
            ? <a href={x.href} target="_blank" rel="noreferrer noopener" className="flex min-w-0 flex-1 items-center gap-1.5 text-accent hover:underline" title={x.key}><span className="truncate">{x.key}</span><ExternalLink size={12} className="shrink-0" /></a>
            : <span className="min-w-0 flex-1 truncate" title={x.key}>{x.key}</span>}
          <span className="shrink-0 tnum text-muted">{fmtNum(x.visits)} {x.visits === 1 ? 'visit' : 'visits'}</span>
        </div>
      ))}
    </Card>
  );
  return (
    <Drawer open={!!site} onClose={onClose} title={<span className="truncate">{site?.host}</span>} width={680}>
      {site && (
        <div className="p-5">
          <div className="grid grid-cols-3 gap-2 text-[12.5px]">
            {([['Visits', fmtNum(site.visits), trend(site.visits, site.previous?.visits)],
              ['Bounced', site.visits ? fmtRate(site.bounces / site.visits) : '–', trend(rateOf(site.bounces, site.visits), rateOf(site.previous?.bounces, site.previous?.visits), true)],
              [goal ? `Reached ${goal.name}` : 'Converted', site.conversions == null || !site.visits ? '–' : fmtRate(site.conversions / site.visits),
                trend(rateOf(site.conversions, site.visits), rateOf(site.previous?.conversions, site.previous?.visits))]] as const).map(([k, v, t]) => (
              <StatBox key={k} label={k} value={v} t={t} />
            ))}
          </div>
          <p className="mt-3 text-[12.5px] text-muted">First visit {fmtDate(site.firstSeen)}, latest {relTime(site.lastSeen)}.</p>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button size="sm" onClick={() => navigate(eventsHref)}>Events from {site.host}<ArrowRight size={13} /></Button>
          </div>
          <h3 className="mt-5 mb-2 text-[13px] font-semibold">Pages that link here</h3>
          {site.links.length ? list(site.links.map((x) => ({ key: x.url, visits: x.visits, href: /^https?:\/\//.test(x.url) ? x.url : undefined })))
            : <p className="text-[12.5px] text-muted">{site.host} sends only its name, not the page the link is on. Most sites do, as browsers leave out the page unless the site asks to send it.</p>}
          <h3 className="mt-5 mb-2 text-[13px] font-semibold">Where visitors land</h3>
          {list(site.landings.map((x) => ({ key: x.path, visits: x.visits })))}
        </div>
      )}
    </Drawer>
  );
}

/** A drawer's number, with its trend next to it. */
function StatBox({ label, value, t }: { label: string; value: ReactNode; t: ReactNode }) {
  return (
    <div className="rounded-lg border border-line px-3 py-2">
      <div className="truncate text-faint">{label}</div>
      <div className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5"><span className="text-[15px] font-semibold tnum">{value}</span>{t}</div>
    </div>
  );
}

function PageDrawer({ path, onClose, range, data }: { path: string | null; onClose: () => void; range: { from: string; to: string }; data: SearchReport }) {
  const { project } = useProject(); const route = useRoute();
  const queries = useSearchPageQueries(project.id, range, path);
  const row = data.pages.find((p) => p.path === path);
  const eventsHref = path ? pageHref(project.id, 'events', route.params, { [FILTER_PARAM.events]: JSON.stringify([{ field: 'path', op: 'eq', value: path }, { field: 'visitReferrer', op: 'contains', value: 'google' }]) }) : '';
  return (
    <Drawer open={!!path} onClose={onClose} title={<span className="truncate">{path}</span>} width={680}>
      <div className="p-5">
      {row && (
        <div className="grid grid-cols-3 gap-2 text-[12.5px]">
          {([['Clicks', fmtNum(row.clicks), trend(row.clicks, row.previous?.clicks)], ['Position', fmtPos(row.position), trend(row.position, row.previous?.position, true)],
            ['CTR', fmtRate(row.ctr), trend(row.ctr, row.previous?.ctr)], ['Visits from Google', fmtNum(row.visits), trend(row.visits, row.previousVisits?.visits)],
            ['Bounced', row.visits ? fmtRate(row.bounces / row.visits) : '–', trend(rateOf(row.bounces, row.visits), rateOf(row.previousVisits?.bounces, row.previousVisits?.visits), true)],
            ['Converted', row.conversions == null || !row.visits ? '–' : fmtRate(row.conversions / row.visits),
              trend(rateOf(row.conversions, row.visits), rateOf(row.previousVisits?.conversions, row.previousVisits?.visits))]] as const).map(([k, v, t]) => (
            <StatBox key={k} label={k} value={v} t={t} />
          ))}
        </div>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => navigate(eventsHref)}>Events from Google on this page<ArrowRight size={13} /></Button>
      </div>
      <h3 className="mt-5 mb-2 text-[13px] font-semibold">Queries that bring visitors here</h3>
      <Card className="overflow-x-auto">
        {queries.isError ? <ErrorState error={queries.error} retry={() => queries.refetch()} />
          : !queries.data ? <RowsSkeleton n={5} />
          : queries.data.length ? <QueryRows rows={queries.data} showPage={false} />
          : <p className="p-4 text-[12.5px] text-muted">No queries for this page. Google leaves out rare queries for privacy.</p>}
      </Card>
      </div>
    </Drawer>
  );
}
