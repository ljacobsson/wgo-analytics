import { useEffect, useState } from 'react';
import type { PlatformWorkspace, WorkspaceFeature, WorkspaceLimits } from '../api/contract';
import { WORKSPACE_FEATURES } from '../api/contract';
import { useMe } from '../api/hooks';
import { usePatchPlatformWorkspace, usePlatformWorkspaces, useSaveWorkspaceDefaults, useWorkspaceDefaults } from '../api/workspaces';
import { cn, fmtNum, relTime } from '../lib/format';
import { Button, Card, CardHeader, Drawer, EmptyState, ErrorState, Field, Skeleton, useToast } from '../ui/kit';

/**
 * The platform's admins (ADMIN_EMAILS, Workspaces mode): every workspace with its usage, its own limits, and the
 * limits new workspaces get. A billing service sets the same through the platform API (docs/workspaces.md).
 */

const FEATURE_LABEL: Record<WorkspaceFeature, string> = {
  fixAgent: 'GitHub Agent', siteReview: 'Site reviews', aiSearch: 'AI search', googleAds: 'Google Ads', outreach: 'Outreach', recordings: 'Session recordings', mcp: 'AI assistants (MCP)',
};
const NUMBERS: Array<[keyof Omit<WorkspaceLimits, 'features'>, string]> = [
  ['monthlySignals', 'Ingestion items per month'], ['projects', 'Projects'], ['seats', 'Seats'], ['retentionDays', 'Longest retention (days)'],
];

interface Draft { nums: Record<string, string>; features: Record<WorkspaceFeature, boolean> }
const draftOf = (l: WorkspaceLimits): Draft => ({
  nums: Object.fromEntries(NUMBERS.map(([k]) => [k, l[k] === null ? '' : String(l[k])])),
  features: Object.fromEntries(WORKSPACE_FEATURES.map((f) => [f, l.features[f] !== false])) as Record<WorkspaceFeature, boolean>,
});
/** The limits, or what's wrong with the draft. Empty: no limit. */
function limitsOf(d: Draft): WorkspaceLimits | string {
  const out: Record<string, number | null> = {};
  for (const [k, label] of NUMBERS) {
    const v = d.nums[k].trim().replace(/[\s,_]/g, '');
    if (!v) { out[k] = null; continue; }
    const n = Number(v);
    if (!Number.isInteger(n) || n < (k === 'retentionDays' || k === 'seats' ? 1 : 0)) return `${label}: a whole number, or empty for no limit`;
    out[k] = n;
  }
  return { ...(out as Omit<WorkspaceLimits, 'features'>), features: { ...d.features } }; // every feature, so one allowed again isn't kept off by the merge
}

function LimitsForm({ value, onSave, saving, note }: { value: WorkspaceLimits; onSave: (l: WorkspaceLimits) => void; saving: boolean; note?: string }) {
  const [d, setD] = useState(() => draftOf(value));
  useEffect(() => setD(draftOf(value)), [value]);
  const out = limitsOf(d);
  const dirty = JSON.stringify(d) !== JSON.stringify(draftOf(value));
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        {NUMBERS.map(([k, label]) => (
          <Field key={k} label={label}>
            <input className="field tnum" inputMode="numeric" placeholder="No limit" value={d.nums[k]} onChange={(e) => setD({ ...d, nums: { ...d.nums, [k]: e.target.value } })} />
          </Field>
        ))}
      </div>
      <div className="space-y-1.5">
        <div className="text-[11.5px] font-medium text-muted">Features</div>
        <div className="grid gap-1.5 sm:grid-cols-2">
          {WORKSPACE_FEATURES.map((f) => (
            <label key={f} className="flex items-center gap-2 text-[13px]">
              <input type="checkbox" checked={d.features[f]} onChange={(e) => setD({ ...d, features: { ...d.features, [f]: e.target.checked } })} />{FEATURE_LABEL[f]}
            </label>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <span className={cn('text-[12px]', typeof out === 'string' && dirty ? 'text-warn' : 'text-faint')}>{typeof out === 'string' && dirty ? out : note}</span>
        <Button className="ml-auto" variant="primary" disabled={!dirty || typeof out === 'string' || saving} onClick={() => typeof out !== 'string' && onSave(out)}>Save</Button>
      </div>
    </div>
  );
}

const pct = (used: number, limit: number | null) => (limit ? ` (${Math.round((used / limit) * 100)}%)` : '');

export function PlatformWorkspacesPage() {
  const me = useMe();
  const admin = !!me.data?.admin;
  const list = usePlatformWorkspaces(admin);
  const defaults = useWorkspaceDefaults(admin);
  const saveDefaults = useSaveWorkspaceDefaults();
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  if (!admin) return <EmptyState title="Only the platform’s admins see this" />;
  const editing = list.data?.find((w) => w.id === open) ?? null;
  return (
    <div className="mx-auto max-w-[1100px] space-y-4">
      <Card>
        <CardHeader title="Default limits" sub="What workspaces without their own limits get, new ones included. A billing service usually sets these to its free plan." />
        <div className="px-4 pb-4">
          {defaults.isError ? <ErrorState error={defaults.error} retry={() => defaults.refetch()} />
            : !defaults.data ? <Skeleton className="h-40" />
              : <LimitsForm value={defaults.data} saving={saveDefaults.isPending} note="Empty fields: no limit."
                onSave={(l) => saveDefaults.mutate(l, { onSuccess: () => toast({ title: 'Default limits saved', tone: 'good' }), onError: (er) => toast({ title: 'Couldn’t save', body: (er as Error).message, tone: 'bad' }) })} />}
        </div>
      </Card>

      <Card>
        <CardHeader title="Workspaces" sub={list.data ? `${list.data.length} workspace${list.data.length === 1 ? '' : 's'}` : undefined} />
        {list.isError ? <div className="p-4"><ErrorState error={list.error} retry={() => list.refetch()} /></div>
          : !list.data ? <div className="space-y-2 p-4"><Skeleton className="h-9" /><Skeleton className="h-9" /></div> : (
            <div className="overflow-x-auto border-t border-line">
              <table className="w-full text-[13px]">
                <thead className="text-left text-[11.5px] text-faint">
                  <tr className="border-b border-line">
                    <th className="px-4 py-2 font-medium">Workspace</th><th className="px-3 py-2 font-medium">Owners</th><th className="px-3 py-2 text-right font-medium">Signals this month</th>
                    <th className="px-3 py-2 text-right font-medium">Projects</th><th className="px-3 py-2 text-right font-medium">Seats</th><th className="px-3 py-2 font-medium">Plan</th><th className="px-4 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/60">
                  {list.data.map((w) => {
                    const l = w.effectiveLimits;
                    return (
                      <tr key={w.id} className="align-top">
                        <td className="px-4 py-2.5"><div className="font-medium">{w.name}</div><div className="text-[11.5px] text-faint">Created {relTime(w.createdAt)}{w.limits ? ', own limits' : ''}</div>
                          {w.pausedReason && <div className="text-[11.5px] text-bad">Collection paused ({w.pausedReason})</div>}</td>
                        <td className="max-w-[220px] truncate px-3 py-2.5 text-muted" title={w.owners.join(', ')}>{w.owners.join(', ') || '–'}</td>
                        <td className="px-3 py-2.5 text-right tnum">{fmtNum(w.usage.signals)}<span className="text-faint">{l.monthlySignals !== null ? ` / ${fmtNum(l.monthlySignals)}${pct(w.usage.signals, l.monthlySignals)}` : ''}</span></td>
                        <td className="px-3 py-2.5 text-right tnum">{w.usage.projects}<span className="text-faint">{l.projects !== null ? ` / ${l.projects}` : ''}</span></td>
                        <td className="px-3 py-2.5 text-right tnum">{w.usage.seats}<span className="text-faint">{l.seats !== null ? ` / ${l.seats}` : ''}</span></td>
                        <td className="px-3 py-2.5 text-muted">{w.billing?.plan ?? '–'}{w.billing?.status && <div className="text-[11.5px] text-warn">{w.billing.status}</div>}</td>
                        <td className="px-4 py-2.5 text-right"><Button size="sm" variant="ghost" onClick={() => setOpen(w.id)}>Limits</Button></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
      </Card>
      <Drawer open={!!editing} onClose={() => setOpen(null)} title={editing ? `Limits of ${editing.name}` : ''} width={560}>
        {editing && <WorkspaceLimitsEditor w={editing} />}
      </Drawer>
    </div>
  );
}

function WorkspaceLimitsEditor({ w }: { w: PlatformWorkspace }) {
  const patch = usePatchPlatformWorkspace();
  const toast = useToast();
  const fail = (title: string) => (er: unknown) => toast({ title, body: (er as Error).message, tone: 'bad' });
  const manualPause = w.pausedReason && w.pausedReason !== 'limit';
  return (
    <div className="space-y-6 p-4">
      <section className="space-y-3">
        <p className="text-[12.5px] text-muted">{w.limits ? 'It has its own limits.' : 'It has the default limits. Saving here gives it its own.'}</p>
        <LimitsForm value={w.effectiveLimits} saving={patch.isPending} note="Empty fields: no limit."
          onSave={(l) => patch.mutate({ wid: w.id, patch: { limits: l } }, { onSuccess: () => toast({ title: `Limits of ${w.name} saved`, tone: 'good' }), onError: fail('Couldn’t save') })} />
        {w.limits && <Button size="sm" variant="ghost" disabled={patch.isPending} onClick={() => patch.mutate({ wid: w.id, patch: { limits: null } }, { onError: fail('Couldn’t reset') })}>Back to the default limits</Button>}
      </section>
      <section className="space-y-2 border-t border-line pt-4">
        <div className="text-[13px] font-medium">Collection</div>
        <p className="text-[12.5px] text-muted">
          {w.pausedReason === 'limit' ? 'Paused: it used this month’s ingestion items. It resumes next month or when its limit is raised.'
            : manualPause ? `Paused by the platform (${w.pausedReason}).` : 'Collecting.'}
        </p>
        {manualPause
          ? <Button size="sm" disabled={patch.isPending} onClick={() => patch.mutate({ wid: w.id, patch: { pausedReason: null } }, { onError: fail('Couldn’t resume') })}>Resume collection</Button>
          : !w.pausedReason && <Button size="sm" variant="danger" disabled={patch.isPending} onClick={() => patch.mutate({ wid: w.id, patch: { pausedReason: 'admin' } }, { onError: fail('Couldn’t pause') })}>Pause collection</Button>}
      </section>
    </div>
  );
}
