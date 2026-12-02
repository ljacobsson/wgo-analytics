import { CircleAlert, CircleCheck, CircleSlash, Loader2, Megaphone } from 'lucide-react';
import type { AdsPlan, AdsSetup } from '../../api/contract';
import { useAdsPlans } from '../../api/hooks';
import { relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { useSetParams } from '../../lib/router';
import { Card, EmptyState, ErrorState, Skeleton } from '../../ui/kit';
import { MakePlanButton } from './Plan';
import { isLivePlan, PLAN_STATUS, usd } from './shared';

function StatusIcon({ s }: { s: AdsPlan['status'] }) {
  if (isLivePlan(s)) return <Loader2 size={14} className="animate-spin text-accent" aria-label={PLAN_STATUS[s]} />;
  if (s === 'done') return <CircleCheck size={14} className="text-good" aria-label="Done" />;
  if (s === 'failed') return <CircleAlert size={14} className="text-bad" aria-label="Failed" />;
  return <CircleSlash size={14} className="text-faint" aria-label="Cancelled" />;
}

export function History({ setup }: { setup: AdsSetup }) {
  const { project } = useProject();
  const plans = useAdsPlans(project.id);
  const set = useSetParams();
  if (plans.isError) return <ErrorState error={plans.error} retry={() => plans.refetch()} />;
  const list = plans.data ?? [];
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <span className="text-[12px] text-faint">The last 30 plans. Open one to see its changes.</span>
        <span className="ml-auto"><MakePlanButton setup={setup} /></span>
      </div>
      <Card className="overflow-hidden">
        {plans.isPending ? <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)}</div>
          : !list.length ? <EmptyState icon={<Megaphone size={22} />} title="No plans yet">Make one on the Plan tab.</EmptyState>
            : (
              <ul className="divide-y divide-line/60">
                {list.map((p) => {
                  const applied = p.changes.filter((c) => c.status === 'applied').length;
                  return (
                    <li key={p.id}>
                      <button className="flex w-full cursor-pointer flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left text-[13px] hover:bg-[var(--hl)]" onClick={() => set({ tab: 'plan', plan: p.id })}>
                        <span className="flex w-24 items-center gap-2 font-medium"><StatusIcon s={p.status} />{PLAN_STATUS[p.status]}</span>
                        <span className="min-w-[8rem] text-muted">{relTime(p.createdAt)}</span>
                        <span className="min-w-[10rem] text-[12px] text-faint">{p.trigger === 'mcp' ? 'From an AI assistant' : p.requestedBy}</span>
                        <span className="ml-auto flex flex-wrap gap-x-4 text-[12px] text-muted tnum">
                          <span><span className="text-fg">{p.changes.length}</span> proposed</span>
                          <span>{applied} applied</span>
                          <span className="w-14 text-right text-faint">{usd(p.costUsd)}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
      </Card>
    </div>
  );
}
