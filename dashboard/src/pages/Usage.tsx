import { Check, CreditCard, X } from 'lucide-react';
import type { Workspace, WorkspaceFeature } from '../api/contract';
import { WORKSPACE_FEATURES } from '../api/contract';
import { getConfig } from '../api/config';
import { useFeatures } from '../api/hooks';
import { useBillingLink, useProjectWorkspace } from '../api/workspaces';
import { cn, fmtNum } from '../lib/format';
import { Button, Card, EmptyState, useToast } from '../ui/kit';

/*
 * Workspaces mode: what the open project's workspace uses this month and what its plan includes. The menu shows it
 * to everyone in that mode (the Costs page, the install's AWS bill, is for the platform's admins).
 */

export const FEATURE_LABEL: Record<WorkspaceFeature, string> = {
  fixAgent: 'GitHub Agent', siteReview: 'Site reviews', aiSearch: 'AI search', googleAds: 'Google Ads', outreach: 'Outreach', recordings: 'Session recordings', mcp: 'AI assistants (MCP)',
};

/** What the monthly limit counts (backend lib/limits.ts signalsByProject). Same wording as wgo-saas's plans page. */
export const INGESTION_ITEM = 'One ingestion item is one pageview, click, scroll, error, failed request, Web Vitals report, identify call or '
  + 'custom event, one recorded session (however long), or one OpenTelemetry span, log record or metric point. '
  + 'Bot and development traffic count too.';

const billingUrl = () => { try { return getConfig().billingUrl; } catch { return undefined; } };
const UTC = { timeZone: 'UTC' } as const;

/** When the count reaches: "18:00", or "17 Dec, 18:00" before today. */
const countedTo = (iso: string) => {
  const d = new Date(iso);
  const t = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${t}`;
};

/** The first day of the month after `month` (YYYY-MM), when the monthly count starts again. */
const resetDate = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 1)).toLocaleDateString(undefined, { day: 'numeric', month: 'long', ...UTC });
};

function Bar({ share }: { share: number }) {
  return (
    <div className="h-2 overflow-hidden rounded-full bg-[var(--hl)]">
      <div className={cn('h-full rounded-full transition-[width] duration-500', share >= 1 ? 'bg-bad' : share >= 0.8 ? 'bg-warn' : 'grad-bg')} style={{ width: `${Math.max(share > 0 ? 1.5 : 0, share * 100)}%` }} />
    </div>
  );
}

/** One limit: how much is used of it, or that there's no limit. */
function Tile({ label, used, limit, unit }: { label: string; used?: number; limit: number | null; unit?: string }) {
  const share = limit && used !== undefined ? Math.min(1, used / limit) : 0;
  return (
    <Card className="space-y-2 px-4 py-3.5">
      <div className="text-[12px] text-muted">{label}</div>
      <div className="tnum text-[20px] font-semibold tracking-tight">
        {used !== undefined ? fmtNum(used) : limit === null ? 'No limit' : `${fmtNum(limit)}${unit ? ` ${unit}` : ''}`}
        {used !== undefined && <span className="ml-1.5 text-[13px] font-normal text-faint">{limit === null ? 'of unlimited' : `of ${fmtNum(limit)}`}</span>}
      </div>
      {used !== undefined && limit !== null && <Bar share={share} />}
    </Card>
  );
}

/** The plan, this month's signals against the limit, the other limits and the features. */
export function WorkspaceUsage({ w }: { w: Workspace }) {
  const link = useBillingLink(w.id);
  const toast = useToast();
  const install = useFeatures();
  const billing = billingUrl();
  const openBilling = () => link.mutate(undefined, {
    onSuccess: ({ url }) => { window.location.href = url; },
    onError: (er) => toast({ title: 'Couldn’t open billing', body: (er as Error).message, tone: 'bad' }),
  });
  // without a billing record, a workspace has the platform's default limits: the free plan, when there is billing
  const plan = w.billing?.plan ?? (billing ? 'Free' : null);
  const month = new Date(`${w.usage.month}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'long', ...UTC });
  const limit = w.limits.monthlySignals;
  const share = limit ? Math.min(1, w.usage.signals / limit) : 0;
  const installOn = (f: WorkspaceFeature) => f === 'outreach' || f === 'recordings' || install[f];

  return (
    <div className="space-y-4">
      <Card className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="min-w-0">
          <div className="text-[12px] text-muted">{w.name}</div>
          <div className="text-[22px] font-semibold tracking-tight">{plan ? `${plan} plan` : 'Usage'}</div>
          {w.billing?.status && <p className="mt-1 text-[12.5px] text-warn">{w.billing.status}</p>}
        </div>
        {billing && (w.role === 'owner'
          ? <Button variant="primary" disabled={link.isPending} onClick={openBilling}><CreditCard size={14} />{link.isPending ? 'Opening…' : 'Plan and billing'}</Button>
          : <span className="text-[12.5px] text-faint">Owners change the plan.</span>)}
      </Card>

      <Card className="space-y-3 px-5 py-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="text-[13px] font-semibold tracking-tight">Ingestion items in {month}</div>
          <div className="text-[12px] text-faint">Starts again on {resetDate(w.usage.month)}</div>
        </div>
        <div className="tnum flex flex-wrap items-baseline gap-x-2">
          <span className="text-[32px] font-semibold leading-none tracking-tight">{fmtNum(w.usage.signals)}</span>
          <span className="text-[14px] text-muted">{limit === null ? 'no limit' : `of ${fmtNum(limit)}`}</span>
          {limit !== null && <span className={cn('ml-auto text-[13px] font-medium', share >= 1 ? 'text-bad' : share >= 0.8 ? 'text-warn' : 'text-muted')}>{Math.floor(share * 100)}% used</span>}
        </div>
        {limit !== null && <Bar share={share} />}
        <p className="text-[12px] text-faint">
          From every project in the workspace.{limit !== null && ' Collection pauses at the limit until next month.'}
          {w.usage.countedUntil && ` Counted up to ${countedTo(w.usage.countedUntil)}. Each hour is added within about half an hour after it ends.`}
        </p>
        <p className="text-[12px] text-faint">{INGESTION_ITEM}</p>
      </Card>

      <div className="grid gap-4 sm:grid-cols-3">
        <Tile label="Projects" used={w.usage.projects} limit={w.limits.projects} />
        <Tile label="Seats" used={w.usage.seats} limit={w.limits.seats} />
        <Tile label="Raw data kept" limit={w.limits.retentionDays} unit="days" />
      </div>

      <Card className="px-5 py-4">
        <div className="mb-3 text-[13px] font-semibold tracking-tight">Included</div>
        <div className="grid gap-2 text-[13px] sm:grid-cols-2 lg:grid-cols-3">
          {WORKSPACE_FEATURES.map((f) => {
            const on = w.features[f];
            return (
              <div key={f} className={cn('flex items-center gap-2', on ? 'text-fg' : 'text-faint')}>
                {on ? <Check size={14} className="text-good" /> : <X size={14} />}{FEATURE_LABEL[f]}
                {!on && !installOn(f) && <span className="text-[11.5px]">(not on for this WGO)</span>}
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}

/** The menu's Usage page: the open project's workspace. */
export function UsagePage() {
  const w = useProjectWorkspace();
  if (!w) return <EmptyState title="No workspace">This project isn’t in a workspace, so it has no plan or limits.</EmptyState>;
  return <div className="mx-auto max-w-[880px]"><WorkspaceUsage w={w} /></div>;
}
