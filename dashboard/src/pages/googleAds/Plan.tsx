import { useState } from 'react';
import { CircleAlert, Loader2, Megaphone, Square, Wand2 } from 'lucide-react';
import type { AdsChange, AdsPlan, AdsSetup } from '../../api/contract';
import {
  useAdsPlan, useAdsPlans, useApplyAdsChange, useCancelAdsPlan, useDismissAdsChange, useStartAdsPlan, useUndoAdsChange,
} from '../../api/hooks';
import { fmtNum, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { useRoute, useSetParams } from '../../lib/router';
import { Button, Card, CardHeader, EmptyState, ErrorState, Skeleton, useToast } from '../../ui/kit';
import { Markdown } from '../siteReview/shared';
import { changeSentence, isLivePlan, money, PLAN_STATUS, usd } from './shared';

/** "Make a plan": shared by the plan and the history. */
export function MakePlanButton({ setup, variant = 'primary' }: { setup: AdsSetup; variant?: 'primary' | 'secondary' }) {
  const { project } = useProject();
  const plans = useAdsPlans(project.id);
  const start = useStartAdsPlan(project.id);
  const set = useSetParams();
  const toast = useToast();
  const live = !!plans.data?.some((p) => isLivePlan(p.status));
  const noAccount = !setup.connection?.customerId;
  const noBudget = setup.settings.monthlyBudget == null;
  const blocked = noAccount || noBudget;
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Button variant={variant} size="sm" disabled={start.isPending || live || blocked} title={live ? 'A plan is already being made' : undefined}
        onClick={() => start.mutate(undefined, {
          onSuccess: (p) => set({ tab: 'plan', plan: p.id }),
          onError: (er) => toast({ title: 'Couldn’t start the plan', body: (er as Error).message, tone: 'bad' }),
        })}>
        {start.isPending || live ? <Loader2 size={13} className="animate-spin" /> : <Wand2 size={13} />}Make a plan
      </Button>
      {blocked && (
        <span className="text-[12px] text-faint">
          {noAccount ? 'Connect a Google Ads account' : 'Set a monthly budget'} on the <button className="cursor-pointer text-accent hover:underline" onClick={() => set({ tab: 'setup' })}>Setup tab</button> first.
        </span>)}
    </span>
  );
}

function LivePlan({ p }: { p: AdsPlan }) {
  const { project } = useProject();
  const cancel = useCancelAdsPlan(project.id);
  const steps = p.steps.slice(-6);
  return (
    <div className="space-y-2 px-4 pb-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex items-center gap-2 text-[13px] font-medium"><Loader2 size={14} className="animate-spin text-accent" />{p.status === 'queued' ? 'Starting…' : 'Looking at the campaigns and making a plan…'}</span>
        <Button size="sm" variant="ghost" className="ml-auto" disabled={cancel.isPending} onClick={() => cancel.mutate(p.id)}><Square size={12} />Cancel</Button>
      </div>
      {steps.length > 0 && (
        <ol className="space-y-1 font-mono text-[11.5px] text-muted">
          {steps.map((s, i) => <li key={i} className={s.error ? 'text-bad' : ''}><span className="text-faint">{s.tool}</span> {s.summary}</li>)}
        </ol>
      )}
    </div>
  );
}

function BudgetLine({ p }: { p: AdsPlan }) {
  const m = p.month, cur = p.currency;
  if (!m || p.monthlyBudget == null) return null;
  const budget = p.monthlyBudget;
  const now = m.spent + m.daily * m.daysLeft;
  const after = p.dailyAfter == null ? null : m.spent + p.dailyAfter * m.daysLeft;
  const over = (after ?? now) > budget;
  const w = (n: number) => `${Math.min(100, (n / budget) * 100)}%`;
  return (
    <div className="space-y-2 rounded-lg border border-line px-3 py-2.5 text-[12.5px] text-muted">
      <div className="relative h-1.5 overflow-hidden rounded-full bg-[var(--hl)]">
        {after != null && <div className={`absolute inset-y-0 left-0 rounded-full opacity-35 ${over ? 'bg-bad' : 'bg-accent'}`} style={{ width: w(after) }} />}
        <div className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: w(m.spent) }} />
      </div>
      <p className="tnum">
        Monthly budget <span className="text-fg">{money(budget, cur)}</span> · spent so far <span className="text-fg">{money(m.spent, cur)}</span> · {m.daysLeft} day{m.daysLeft === 1 ? '' : 's'} left
      </p>
      <p className="tnum">
        Daily budgets now <span className="text-fg">{money(m.daily, cur, true)}</span>
        {p.dailyAfter != null && <> → <span className="text-fg">{money(p.dailyAfter, cur, true)}</span> after the plan</>}
        {after != null && <>, so the month ends at <span className={over ? 'font-medium text-bad' : 'text-fg'}>{money(after, cur)}</span></>}
        {over && ' (over the budget)'}
      </p>
    </div>
  );
}

function statusLine(c: AdsChange): { dot: string; text: string } | null {
  if (c.status === 'proposed') return null;
  if (c.status === 'applied') return { dot: 'bg-good', text: `Applied by ${c.appliedBy ?? 'someone'}${c.appliedAt ? `, ${relTime(c.appliedAt)}` : ''}` };
  if (c.status === 'undone') return { dot: 'bg-faint', text: `Applied by ${c.appliedBy ?? 'someone'}, then undone${c.undoneAt ? ` ${relTime(c.undoneAt)}` : ''}` };
  if (c.status === 'dismissed') return { dot: 'bg-faint', text: 'Dismissed' };
  return { dot: 'bg-bad', text: `Failed${c.error ? `: ${c.error}` : ''}` };
}

function ChangeRow({ c, currency, owner, busy, onApply, onUndo, onDismiss }: {
  c: AdsChange; currency: string | null; owner: boolean; busy: boolean; onApply: () => void; onUndo: () => void; onDismiss: () => void;
}) {
  const st = statusLine(c);
  const dim = c.status === 'dismissed' || c.status === 'undone';
  return (
    <li className="space-y-1 px-4 py-3 text-[13px]">
      <div className={dim ? 'opacity-70' : ''}>
        <p className="font-medium leading-snug">{changeSentence(c, currency)}</p>
        <p className="mt-1 text-[12.5px] leading-relaxed text-muted">{c.reason}</p>
        {c.expected && <p className="text-[12.5px] leading-relaxed text-muted"><span className="text-faint">Expected:</span> {c.expected}</p>}
      </div>
      {st && <p className="flex items-center gap-1.5 text-[12px] text-faint"><i className={`h-2 w-2 shrink-0 rounded-full ${st.dot}`} />{st.text}</p>}
      {owner && (c.status === 'proposed' || c.status === 'failed') && (
        <div className="flex gap-1.5 pt-0.5">
          <Button size="sm" variant="secondary" disabled={busy} onClick={onApply}>{c.status === 'failed' ? 'Try again' : 'Apply'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onDismiss}>Dismiss</Button>
        </div>
      )}
      {owner && c.status === 'applied' && (
        <div className="pt-0.5"><Button size="sm" variant="ghost" disabled={busy} onClick={onUndo}>Undo</Button></div>
      )}
    </li>
  );
}

function PlanView({ p, setup }: { p: AdsPlan; setup: AdsSetup }) {
  const { project } = useProject();
  const toast = useToast();
  const apply = useApplyAdsChange(project.id);
  const undo = useUndoAdsChange(project.id);
  const dismiss = useDismissAdsChange(project.id);
  const [applyingAll, setApplyingAll] = useState(false);
  const busy = apply.isPending || undo.isPending || dismiss.isPending || applyingAll;
  const owner = setup.canManage;
  const fail = (what: string) => (er: unknown) => toast({ title: `Couldn’t ${what}`, body: (er as Error).message, tone: 'bad' });
  const remaining = p.changes.filter((c) => c.status === 'proposed');
  const applyAll = async () => {
    setApplyingAll(true);
    try {
      for (const c of remaining) {
        try { await apply.mutateAsync(c.id); } catch (er) { fail('apply the change')(er); break; }
      }
    } finally { setApplyingAll(false); }
  };
  const live = isLivePlan(p.status);
  const took = p.startedAt && p.finishedAt ? Math.max(1, Math.round((Date.parse(p.finishedAt) - Date.parse(p.startedAt)) / 1000)) : null;
  return (
    <Card>
      <CardHeader title={`Plan from ${new Date(p.createdAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}`}
        sub={<>{PLAN_STATUS[p.status]}, {relTime(p.finishedAt ?? p.createdAt)}, {p.trigger === 'mcp' ? 'from an AI assistant' : `requested by ${p.requestedBy}`}</>} />
      {live ? <LivePlan p={p} /> : (
        <div className="space-y-3 px-4 pb-4">
          {p.status === 'failed' && <p className="flex items-start gap-2 text-[12.5px] text-bad"><CircleAlert size={14} className="mt-0.5 shrink-0" />The plan failed{p.error ? `: ${p.error}` : '.'}</p>}
          {p.status === 'cancelled' && <p className="text-[12.5px] text-muted">This plan was cancelled{p.error ? `: ${p.error}` : '.'}</p>}
          {p.summary && <Markdown text={p.summary} />}
          {p.status === 'done' && <BudgetLine p={p} />}
        </div>
      )}
      {p.status === 'done' && (
        <div className="border-t border-line/60">
          <div className="flex items-center gap-3 px-4 py-2.5">
            <span className="text-[13px] font-medium">Changes</span>
            <span className="text-[12px] text-faint tnum">{p.changes.length ? `${remaining.length} of ${p.changes.length} still to decide` : ''}</span>
            {owner && remaining.length > 1 && <Button size="sm" variant="secondary" className="ml-auto" disabled={busy} onClick={applyAll}>{applyingAll ? 'Applying…' : `Apply all ${remaining.length}`}</Button>}
          </div>
          {!p.changes.length ? <p className="px-4 pb-4 text-[12.5px] text-muted">The agent found nothing to change.</p> : (
            <ul className="divide-y divide-line/60 border-t border-line/60">
              {p.changes.map((c) => (
                <ChangeRow key={c.id} c={c} currency={p.currency} owner={owner} busy={busy}
                  onApply={() => apply.mutate(c.id, { onError: fail('apply the change') })}
                  onUndo={() => undo.mutate(c.id, { onError: fail('undo the change') })}
                  onDismiss={() => dismiss.mutate(c.id, { onError: fail('dismiss the change') })} />
              ))}
            </ul>)}
          {!owner && p.changes.length > 0 && <p className="border-t border-line/60 px-4 py-2.5 text-[12px] text-faint">Only project owners apply changes.</p>}
        </div>
      )}
      <p className="border-t border-line/60 px-4 py-2.5 text-[11.5px] text-faint tnum">
        {p.modelId ? <>Model <span className="font-mono">{p.modelId}</span> · </> : null}{fmtNum(p.inputTokens + p.outputTokens)} tokens
        {p.costUsd !== null ? ` · about ${usd(p.costUsd)}` : ''}{took ? ` · took ${took} s` : ''}
      </p>
    </Card>
  );
}

export function Plan({ setup }: { setup: AdsSetup }) {
  const { project } = useProject();
  const route = useRoute();
  const plans = useAdsPlans(project.id);
  const wanted = route.params.get('plan');
  const id = wanted ?? plans.data?.[0]?.id ?? null;
  const full = useAdsPlan(project.id, id, !!id);
  if (plans.isError) return <ErrorState error={plans.error} retry={() => plans.refetch()} />;
  const plan = (full.data && full.data.id === id ? full.data : null) ?? plans.data?.find((x) => x.id === id) ?? null;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-[12px] text-faint">An agent looks at the campaigns and proposes budget changes within the monthly budget. Nothing changes in Google Ads until an owner applies it.</span>
        <span className="ml-auto"><MakePlanButton setup={setup} variant={plan ? 'secondary' : 'primary'} /></span>
      </div>
      {plans.isPending || (id && !plan && full.isPending) ? <Skeleton className="h-48" />
        : full.isError && !plan ? <ErrorState error={full.error} retry={() => full.refetch()} />
          : !plan ? <Card><EmptyState icon={<Megaphone size={22} />} title="No plans yet">Make a plan to see which campaigns deserve more or less budget.</EmptyState></Card>
            : <PlanView p={plan} setup={setup} />}
    </div>
  );
}
