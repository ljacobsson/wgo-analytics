import { useState } from 'react';
import { Link2 } from 'lucide-react';
import { useCreateDashboardShare, useDashboardShare, useDeleteDashboardShare } from '../api/dashboardShare';
import { relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { shareUrl } from '../lib/share';
import { Button, CopyButton, Dialog, Skeleton, useToast } from '../ui/kit';

/** A dashboard's public link: anyone with it sees this one dashboard, signed out (share/SharedDashboardApp.tsx). */
export function ShareDialog({ id, name, savedRange, onClose }: { id: string; name: string; savedRange: string | undefined; onClose: () => void }) {
  const { project } = useProject();
  const toast = useToast();
  const share = useDashboardShare(project.id, id);
  const create = useCreateDashboardShare(project.id, id);
  const remove = useDeleteDashboardShare(project.id, id);
  const [confirm, setConfirm] = useState<'replace' | 'off' | null>(null);
  const fail = (title: string) => (e: unknown) => toast({ title, body: (e as Error).message, tone: 'bad' });
  const s = share.data;
  const url = s ? shareUrl(s.token) : '';
  const busy = create.isPending || remove.isPending;

  return (
    <Dialog open onClose={onClose} width={540} title={<span className="inline-flex items-center gap-2"><Link2 size={16} />Public link to “{name}”</span>}>
      <div className="space-y-3 text-[13px] text-muted">
        <p>
          Anyone with the link sees this dashboard without signing in: its tiles over its saved range ({`last ${savedRange ?? '24h'}`}) and filters.
          Nothing else in {project.name} opens with it. Viewers can’t pick another range or filter, and SQL tiles show their result, not their query.
        </p>
        <p className="text-[12px] text-faint">
          Changes to the dashboard show on the link within a minute. To show another range or other filters, set them here and save them as the dashboard’s default.
        </p>

        {share.isPending ? <Skeleton className="h-20" /> : !s ? (
          <div className="flex justify-end pt-1">
            <Button variant="primary" disabled={busy} onClick={() => create.mutate(undefined, { onError: fail('Could not create the link') })}><Link2 size={14} />Create public link</Button>
          </div>
        ) : (
          <div className="space-y-3 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              <input className="field flex-fill font-mono !text-[12px]" readOnly value={url} aria-label="Public link" onFocus={(e) => e.target.select()} />
              <CopyButton text={url} label="Copy link" />
            </div>
            <p className="text-[12px] text-faint">
              Created by {s.createdBy} {relTime(s.createdAt)}. {s.lastViewedAt ? `Last opened ${relTime(s.lastViewedAt)}.` : 'Not opened yet.'}
            </p>
            {confirm ? (
              <div className="rounded-xl border border-line p-3">
                <p className="text-[12.5px] text-fg">{confirm === 'replace' ? 'The current link stops working, and everyone you shared it with needs the new one.' : 'The link stops working right away. You can create a new one later.'}</p>
                <div className="mt-2 flex flex-wrap justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>Cancel</Button>
                  {confirm === 'replace'
                    ? <Button size="sm" variant="primary" disabled={busy} onClick={() => create.mutate(undefined, { onSuccess: () => setConfirm(null), onError: fail('Could not replace the link') })}>Replace link</Button>
                    : <Button size="sm" variant="danger" disabled={busy} onClick={() => remove.mutate(undefined, { onSuccess: () => setConfirm(null), onError: fail('Could not turn the link off') })}>Turn off</Button>}
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap justify-end gap-2">
                <Button size="sm" onClick={() => setConfirm('replace')}>Replace link</Button>
                <Button size="sm" variant="danger" onClick={() => setConfirm('off')}>Turn off link</Button>
              </div>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
