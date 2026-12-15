import { useContext, useEffect, useState } from 'react';
import { ArrowUpRight, CircleAlert, CircleCheck, Globe, Loader, Monitor, MonitorPlay, Share2, Smartphone, TriangleAlert } from 'lucide-react';
import type { DemoFinding, DemoPublicReport, DemoReport, DemoVitals } from '../api/contract';
import { useDemoReport, usePublishDemoReport } from '../api/hooks';
import { DemoCtx } from '../lib/demo';
import { demoTrack } from '../lib/demoTrack';
import { cn, fmtMs } from '../lib/format';
import { useProject } from '../lib/project';
import { pageHref, useRoute } from '../lib/router';
import { Badge, Button, Card, CardHeader, CopyButton, Dialog, ErrorState, Skeleton } from '../ui/kit';

/**
 * The demo's Website Experience Report (GET /kiosk/v1/demo/report; backend lib/demo/report.ts). What the browsers
 * measured on the site (observed) and what the simulated visitors chose (simulated) are separate sections, and only
 * the observed part can be published, after a preview of exactly what goes public.
 */

type Metric = 'lcp' | 'fcp' | 'cls' | 'inp' | 'ttfb';
const LIMITS: Record<Metric, [number, number]> = { lcp: [2500, 4000], fcp: [1800, 3000], cls: [0.1, 0.25], inp: [200, 500], ttfb: [800, 1800] };
const NAMES: Record<Metric, string> = { lcp: 'Largest Contentful Paint', fcp: 'First Contentful Paint', cls: 'Cumulative Layout Shift', inp: 'Interaction to Next Paint', ttfb: 'Time to First Byte' };
const rate = (m: Metric, v: number | null) => (v === null ? null : v <= LIMITS[m][0] ? 'good' : v <= LIMITS[m][1] ? 'warn' : 'bad');
const RATE_TEXT = { good: 'Good', warn: 'Needs improvement', bad: 'Poor' } as const;
const value = (m: Metric, v: number | null) => (v === null ? '–' : m === 'cls' ? v.toFixed(2) : fmtMs(v));
const plural = (n: number, one: string) => `${n} ${n === 1 ? one : one + 's'}`;

function Section({ kicker, title, note, children }: { kicker: string; title: string; note: string; children: React.ReactNode }) {
  return (
    <section className="mt-8">
      <div className="text-[11.5px] font-semibold uppercase tracking-wider text-faint">{kicker}</div>
      <h2 className="mt-1 text-[18px] font-semibold tracking-tight">{title}</h2>
      <p className="mt-1 max-w-[760px] text-[13px] text-muted">{note}</p>
      <div className="mt-4 space-y-4">{children}</div>
    </section>
  );
}

function Findings({ items }: { items: DemoFinding[] }) {
  if (!items.length) return <Card className="px-4 py-3 text-[13px] text-muted">Not enough data for findings yet.</Card>;
  return (
    <Card className="divide-y divide-line">
      {items.map((f) => {
        const Icon = f.severity === 'good' ? CircleCheck : f.severity === 'bad' ? CircleAlert : TriangleAlert;
        return (
          <div key={f.id} className="flex gap-3 px-4 py-3">
            <Icon size={16} className={cn('mt-0.5 shrink-0', f.severity === 'good' ? 'text-good' : f.severity === 'bad' ? 'text-bad' : 'text-warn')} />
            <div className="min-w-0"><div className="text-[13.5px] font-medium">{f.title}</div><div className="text-[12.5px] text-muted">{f.detail}</div></div>
          </div>
        );
      })}
    </Card>
  );
}

function VitalsTable({ v }: { v: DemoPublicReport['vitals'] }) {
  const cols: Array<[string, DemoVitals]> = [['All', v.all], ...(v.desktop.samples ? [['Desktop', v.desktop] as [string, DemoVitals]] : []), ...(v.mobile.samples ? [['Phone', v.mobile] as [string, DemoVitals]] : [])];
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="Web Vitals" sub={`75th percentile of ${plural(v.all.samples, 'page load')}. The phone is an emulated screen on the same network.`} />
      <table className="w-full text-[13px]">
        <thead><tr className="text-left text-[12px] text-faint"><th className="px-4 py-2 font-medium">Metric</th>{cols.map(([n]) => <th key={n} className="px-4 py-2 font-medium">{n}</th>)}</tr></thead>
        <tbody className="divide-y divide-line border-t border-line">
          {(Object.keys(NAMES) as Metric[]).map((m) => (
            <tr key={m}>
              <td className="px-4 py-2 text-muted">{NAMES[m]}</td>
              {cols.map(([n, x]) => {
                const r = rate(m, x[m]);
                return <td key={n} className="px-4 py-2 tnum">{value(m, x[m])} {r && <Badge tone={r} className="ml-1">{RATE_TEXT[r]}</Badge>}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function Rows({ title, sub, rows, empty }: { title: string; sub?: string; rows: Array<[React.ReactNode, React.ReactNode]>; empty: string }) {
  return (
    <Card>
      <CardHeader title={title} sub={sub} />
      {rows.length ? (
        <ul className="divide-y divide-line border-t border-line text-[13px]">
          {rows.map(([a, b], i) => <li key={i} className="flex items-center justify-between gap-4 px-4 py-2"><span className="min-w-0 truncate">{a}</span><span className="shrink-0 tnum text-muted">{b}</span></li>)}
        </ul>
      ) : <p className="border-t border-line px-4 py-3 text-[13px] text-muted">{empty}</p>}
    </Card>
  );
}

/** What publishing shows, and what it never shows, before anything is published. */
function PublishDialog({ open, onClose, report }: { open: boolean; onClose: () => void; report: DemoReport }) {
  const publish = usePublishDemoReport();
  const o = report.observed;
  return (
    <Dialog open={open} onClose={onClose} title="Publish a public report" width={560}
      footer={<>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={publish.isPending} onClick={() => publish.mutate(true, { onSuccess: () => { demoTrack('demo_report_published'); onClose(); } })}>
          {publish.isPending ? <><Loader size={14} className="animate-spin" />Publishing…</> : 'Publish'}
        </Button>
      </>}>
      <div className="space-y-4 text-[13px]">
        <p className="text-muted">Anyone with the link can see it, for 30 days. You can unpublish it while this demo lasts.</p>
        <div>
          <div className="font-medium">Included</div>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-muted">
            <li>{o.host}, and the date it was measured</li>
            <li>Counts: {plural(o.sessions, 'visit')}, {plural(o.pageviews, 'pageview')}, {plural(o.errors, 'JavaScript error')}, {plural(o.failedRequests.total, 'failed request')}</li>
            <li>Web Vitals and {plural(o.findings.length, 'finding')}</li>
            {o.slowestPages.length + o.brokenLinks.length > 0 && <li>Page paths, without query strings and with ids masked: {[...o.slowestPages, ...o.brokenLinks].map((p) => p.path).filter((p, i, a) => a.indexOf(p) === i).slice(0, 4).join(', ')}</li>}
            <li>The five visitors’ page counts</li>
          </ul>
        </div>
        <div>
          <div className="font-medium">Never included</div>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-muted">
            <li>Session recordings</li>
            <li>Error messages and the addresses of failed requests</li>
            <li>Full URLs and query strings</li>
            <li>The link to this dashboard</li>
          </ul>
        </div>
        {publish.isError && <ErrorState error={publish.error} />}
      </div>
    </Dialog>
  );
}

function Share({ report }: { report: DemoReport }) {
  const [open, setOpen] = useState(false);
  const unpublish = usePublishDemoReport();
  const p = report.published;
  if (!report.ready) {
    return (
      <Card className="flex items-center gap-3 px-4 py-3 text-[13px] text-muted">
        <Loader size={14} className="shrink-0 animate-spin text-accent" />The report fills in while the visitors browse. It can be shared shortly after they’re done.
      </Card>
    );
  }
  if (!p) {
    return (
      <Card className="flex flex-wrap items-center gap-3 px-4 py-3">
        <Share2 size={16} className="shrink-0 text-accent" />
        <span className="min-w-0 flex-1 text-[13px]"><span className="font-medium">Private.</span> <span className="text-muted">Only people with this demo’s link can see this report.</span></span>
        <Button variant="primary" size="sm" onClick={() => setOpen(true)}>Share a public version</Button>
        <PublishDialog open={open} onClose={() => setOpen(false)} report={report} />
      </Card>
    );
  }
  const text = encodeURIComponent(`Website Experience Report for ${report.host}`);
  const url = encodeURIComponent(p.url);
  const nets: Array<[string, string]> = [
    ['LinkedIn', `https://www.linkedin.com/sharing/share-offsite/?url=${url}`],
    ['X', `https://x.com/intent/post?url=${url}&text=${text}`],
    ['Bluesky', `https://bsky.app/intent/compose?text=${text}%20${url}`],
  ];
  return (
    <Card className="overflow-hidden">
      <div className="grid gap-4 p-4 md:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-[13px] font-medium"><Globe size={15} className="text-good" />Published</div>
          <p className="mt-1 text-[12.5px] text-muted">Anyone with the link can see it until {new Date(p.expiresAt).toLocaleDateString()}.</p>
          <div className="mt-3 flex items-center gap-2">
            <a href={p.url} target="_blank" rel="noopener noreferrer" className="min-w-0 truncate rounded-md border border-line bg-[var(--hl)] px-2.5 py-1.5 font-mono text-[12px] hover:text-accent">{p.url}</a>
            <span onClick={() => demoTrack('demo_report_link_copied')}><CopyButton text={p.url} /></span>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {nets.map(([n, href]) => (
              <a key={n} href={href} target="_blank" rel="noopener noreferrer" onClick={() => demoTrack('demo_report_shared', { network: n })}
                className="inline-flex items-center gap-1 rounded-lg border border-line bg-[var(--hl)] px-2.5 py-1 text-[12.5px] hover:border-[var(--line-strong)]">{n}<ArrowUpRight size={12} /></a>
            ))}
            <Button size="sm" variant="ghost" disabled={unpublish.isPending} onClick={() => unpublish.mutate(false)}>Unpublish</Button>
          </div>
        </div>
        <a href={p.url} target="_blank" rel="noopener noreferrer" className="block overflow-hidden rounded-lg border border-line">
          <img src={p.imageUrl} alt={`Share card for ${report.host}`} width={1200} height={630} className="h-auto w-full" />
        </a>
      </div>
    </Card>
  );
}

export function DemoReportPage() {
  const report = useDemoReport();
  const replay = !!useContext(DemoCtx)?.state?.replay;
  const { project } = useProject();
  const route = useRoute();
  useEffect(() => { demoTrack('demo_report_viewed'); }, []);
  if (report.isError) return <ErrorState error={report.error} retry={() => void report.refetch()} />;
  if (!report.data) return <div className="space-y-4"><Skeleton className="h-16" /><Skeleton className="h-64" /><Skeleton className="h-64" /></div>;
  const r = report.data;
  const o = r.observed;
  const recHref = (sid: string) => '#' + pageHref(project.id, `recordings/${encodeURIComponent(sid)}`, route.params);
  return (
    <div className="mx-auto max-w-[1080px]">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="text-[13px] text-muted">Website Experience Report</div>
          <h1 className="text-[26px] font-semibold tracking-tight">{r.host}</h1>
          <div className="text-[12.5px] text-faint">{plural(o.sessions, 'visit')} · {plural(o.pageviews, 'pageview')} · {plural(o.pagesExplored, 'page')} explored</div>
        </div>
      </div>
      {/* a shared replay is for watching: only the person who ran the demo publishes */}
      {!replay && <div className="mt-4"><Share report={r} /></div>}

      <Section kicker="Observed" title="What the browsers measured" note="Technical measurements from real browser sessions on the site. They hold for anyone loading these pages under similar conditions.">
        <Findings items={o.findings} />
        <VitalsTable v={o.vitals} />
        <div className="grid gap-4 md:grid-cols-2">
          <Rows title="Slowest pages" sub="Largest Contentful Paint, p75" empty="No page loads measured yet."
            rows={o.slowestPages.map((p) => [<span key="p" className="font-mono text-[12px]">{p.path}</span>, `${fmtMs(p.lcp)} · ${p.device === 'mobile' ? 'phone' : 'desktop'}`])} />
          <Rows title="Broken links" sub="Pages that answered with an error status" empty="None found."
            rows={o.brokenLinks.map((b) => [<span key="p" className="font-mono text-[12px]">{b.path}</span>, b.status])} />
          <Rows title="JavaScript errors" sub="Only in this private report" empty="None."
            rows={r.errors.map((e) => [<span key="m" title={e.message}>{e.message}</span>, `${e.count}×`])} />
          <Rows title="Failed requests" sub="Only in this private report" empty="None."
            rows={r.failedRequests.map((f) => [<span key="r" className="font-mono text-[12px]">{f.method} {f.route}</span>, `${f.status || 'no answer'} · ${f.count}×`])} />
        </div>
        <Card>
          <CardHeader title="Recordings worth watching" sub="Never part of a published report" />
          {r.recordings.length ? (
            <ul className="divide-y divide-line border-t border-line text-[13px]">
              {r.recordings.map((x) => (
                <li key={x.sessionId}>
                  <a href={recHref(x.sessionId)} onClick={() => demoTrack('demo_recording_opened', { from: 'report' })} className="flex items-center gap-3 px-4 py-2.5 hover:bg-[var(--hl)]">
                    <MonitorPlay size={15} className="shrink-0 text-accent" />
                    <span className="min-w-0 flex-1 font-medium">{x.why}</span>
                    <span className="shrink-0 tnum text-muted">{plural(x.pages, 'page')} · {fmtMs(x.durationMs)} · {x.device}</span>
                  </a>
                </li>
              ))}
            </ul>
          ) : <p className="border-t border-line px-4 py-3 text-[13px] text-muted">No recordings yet.</p>}
        </Card>
      </Section>

      <Section kicker="Simulated" title="What the simulated visitors did" note="Automated visitors with set habits chose these paths. This shows how the site behaves when it’s browsed, not what real visitors prefer or how they would convert.">
        <Card className="divide-y divide-line">
          {r.simulated.map((v) => {
            const Icon = v.device === 'mobile' ? Smartphone : Monitor;
            return (
              <div key={v.id} className="px-4 py-3">
                <div className="flex items-center gap-2 text-[13px]"><Icon size={15} className="text-faint" /><span className="font-medium">{v.label}</span>
                  <span className="text-muted">· {plural(v.pages.length, 'page')} · {plural(v.interactions, 'interaction')} · {v.left}</span></div>
                {v.pages.length > 0 && <div className="mt-1.5 truncate font-mono text-[11.5px] text-faint" title={v.pages.join(' → ')}>{v.pages.join(' → ')}</div>}
              </div>
            );
          })}
        </Card>
      </Section>
    </div>
  );
}
