import { useEffect, useRef, useState } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { TOPOLOGY_GROUP_NODES, type TopologyGroupType } from '../api/contract';
import { useSetTopologyGroup, useTopologyGroups } from '../api/hooks';
import { cn, fmtNum, relTime } from '../lib/format';
import type { TimeRange } from '../lib/time';
import { Button, Drawer, ErrorState, SkeletonRows, useToast } from '../ui/kit';
import { ROLE_COLOR } from './layout';
import { KIND_ICON } from './TopologyMap';

const OTHER = '\u0000other';

/**
 * How the map splits databases, queues and RPC services into nodes: per kind of dependency (by the OpenTelemetry
 * conventions, db.system.name or db.system, messaging.system, or rpc.system with rpc.service), the span attribute whose values become
 * nodes. Saved for the whole project.
 */
export function GroupEditor({ pid, range, open, onClose, focus }: { pid: string; range: TimeRange; open: boolean; onClose: () => void; focus: string | null }) {
  const q = useTopologyGroups(pid, range, open);
  return (
    <Drawer open={open} onClose={onClose} title="Split dependencies into nodes" width={600}>
      <div className="space-y-4 p-5">
        <p className="text-[13px] leading-relaxed text-muted">
          Choose a span attribute to give a database, queue or service its own node per value, such as one node per S3 bucket
          (<code className="font-mono text-[12px] text-fg">aws.s3.bucket</code>) or per database server (<code className="font-mono text-[12px] text-fg">server.address</code>).
          Kinds follow the OpenTelemetry conventions: <code className="font-mono text-[12px]">db.system.name</code> (or <code className="font-mono text-[12px]">db.system</code> from older instrumentations), <code className="font-mono text-[12px]">messaging.system</code>, and
          RPC calls by <code className="font-mono text-[12px]">rpc.system</code> with <code className="font-mono text-[12px]">rpc.service</code>. The choice is saved for everyone in this project.
        </p>
        {q.isError ? <ErrorState error={q.error} retry={() => q.refetch()} />
          : !q.data ? <SkeletonRows n={4} h="h-24" />
          : !q.data.types.length ? (
            <p className="rounded-xl border border-dashed border-line p-5 text-center text-[13px] text-muted">
              No calls to databases, queues or RPC services in this time range. They show up here once your services' spans carry
              <code className="mx-1 font-mono text-[12px]">db.system.name</code>, <code className="mx-1 font-mono text-[12px]">messaging.system</code> or <code className="mx-1 font-mono text-[12px]">rpc.system</code>.
            </p>
          ) : (
            <div className="space-y-3">
              {q.data.types.map((t) => <TypeRow key={t.type} pid={pid} range={range} t={t} focused={focus === t.type} />)}
            </div>
          )}
      </div>
    </Drawer>
  );
}

function TypeRow({ pid, range, t, focused }: { pid: string; range: TimeRange; t: TopologyGroupType; focused: boolean }) {
  const save = useSetTopologyGroup(pid, range);
  const toast = useToast();
  const ref = useRef<HTMLDivElement>(null);
  const known = t.attributes.some((a) => a.key === t.attribute);
  const [custom, setCustom] = useState<string | null>(t.attribute && !known ? t.attribute : null);
  useEffect(() => { if (focused) ref.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, [focused]);
  const Icon = KIND_ICON[t.kind];
  const color = ROLE_COLOR.data;

  const apply = (attribute: string | null) => {
    if (attribute === (t.attribute ?? null)) return;
    save.mutate({ type: t.type, attribute }, {
      onSuccess: () => toast({ title: attribute ? `${t.label} split by ${attribute}` : `${t.label} back to ${t.defaultAttribute ? `its default (${t.defaultAttribute})` : 'one node'}`, tone: 'good' }),
      onError: (e) => toast({ title: 'Could not save', body: e instanceof Error ? e.message : String(e), tone: 'bad' }),
    });
  };
  const share = (n: number) => (t.spans ? Math.round((n / t.spans) * 100) : 0);
  const selectValue = custom != null ? OTHER : t.attribute ?? '';

  return (
    <div ref={ref} className={cn('rounded-xl border bg-[var(--surface)] p-4 transition-shadow', focused ? 'border-accent/60 shadow-[0_0_0_3px_color-mix(in_srgb,var(--accent)_18%,transparent)]' : 'border-line')}>
      <div className="flex items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px]" style={{ background: `${color}22`, color }}><Icon size={17} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="truncate text-[14px] font-semibold">{t.label}</span>
            {t.sub && <span className="truncate text-[12px] text-muted">{t.sub}</span>}
            <span className="ml-auto shrink-0 text-[12px] tnum text-muted">{fmtNum(t.spans)} calls</span>
          </div>
          <div className="mt-0.5 truncate font-mono text-[11px] text-faint" title="The kind of dependency, from the spans' attributes">{t.type}</div>
        </div>
      </div>

      <label className="mt-3 block">
        <span className="mb-1 block text-[12px] text-muted">One node per value of</span>
        <div className="flex items-center gap-2">
          <select className="field flex-1 text-[13px]" value={selectValue} disabled={save.isPending} aria-label={`How to split ${t.label}`}
            onChange={(e) => {
              const v = e.target.value;
              if (v === OTHER) { setCustom(t.attribute && !known ? t.attribute : ''); return; }
              setCustom(null);
              apply(v || null);
            }}>
            <option value="">{t.defaultAttribute ? `Default: ${t.defaultAttribute}` : `Nothing: one node for all ${t.label} calls`}</option>
            {t.attributes.map((a) => (
              <option key={a.key} value={a.key}>
                {a.key} · {a.values === 1 ? '1 value' : `${fmtNum(a.values)} values`}{share(a.spans) < 100 ? ` · on ${share(a.spans)}% of calls` : ''}{a.values > TOPOLOGY_GROUP_NODES ? ` (top ${TOPOLOGY_GROUP_NODES} shown)` : ''}
              </option>
            ))}
            <option value={OTHER}>A different attribute…</option>
          </select>
          <span className="grid w-5 shrink-0 place-items-center text-muted">
            {save.isPending ? <Loader2 size={15} className="animate-spin" /> : save.isSuccess ? <Check size={15} className="text-good" /> : null}
          </span>
        </div>
      </label>

      {custom != null && (
        <form className="mt-2 flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (custom.trim()) apply(custom.trim()); }}>
          <input className="field flex-1 font-mono text-[12.5px]" placeholder="e.g. aws.s3.bucket" value={custom} autoFocus
            onChange={(e) => setCustom(e.target.value)} aria-label="Attribute name" maxLength={200} />
          <Button type="submit" size="sm" variant="primary" disabled={!custom.trim() || custom.trim() === t.attribute || save.isPending}>Save</Button>
        </form>
      )}

      {t.attribute && (
        <p className="mt-2 text-[11.5px] text-faint">
          Split by <span className="font-mono">{t.attribute}</span>{t.updatedBy && <> · changed by {t.updatedBy}{t.updatedAt && <> {relTime(t.updatedAt)}</>}</>}.
          Calls without it share a node. {t.attributes.length > 0 && !known && 'No calls in this range carry it.'}
        </p>
      )}
    </div>
  );
}
