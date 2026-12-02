import { useState } from 'react';
import { Eye, EyeOff, KeyRound, RotateCw, ShieldCheck } from 'lucide-react';
import { useCreateErasure, useErasures, useRotateServerKey, useServerKey } from '../api/hooks';
import type { ErasureCounts, ErasureMode, ErasureRequest } from '../api/contract';
import { Button, Card, CardHeader, CopyButton, Dialog, Segmented, Skeleton, useToast } from '../ui/kit';
import { relTime } from '../lib/format';

const MODES: Array<{ mode: ErasureMode; label: string; note: string }> = [
  { mode: 'delete', label: 'Delete', note: 'Removes their events, visitor days and identity. Totals for the days they visited drop a little.' },
  { mode: 'deidentify', label: 'De-identify', note: 'Keeps their events under a pseudonym, without location or identify() traits, so totals stay the same. This is pseudonymised data: it can still count as personal data.' },
];

const plural = (n: number, one: string, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
function summary(c: ErasureCounts, mode: ErasureMode): string {
  const parts = [
    plural(c.events, 'event') + (mode === 'delete' ? ' deleted' : ' de-identified'),
    c.replayChunks || c.recordings ? plural(c.recordings, 'recording') + ' deleted' : '',
    c.surveyResponses ? plural(c.surveyResponses, 'survey response') + ' deleted' : '',
  ];
  return parts.filter(Boolean).join(', ');
}

/** GDPR requests: delete or de-identify one person's data, from here or from the project's own backend (server key). */
export function PersonalDataCard({ pid }: { pid: string }) {
  const toast = useToast();
  const list = useErasures(pid, true);
  const create = useCreateErasure(pid);
  const [kind, setKind] = useState<'user' | 'anon'>('user');
  const [subject, setSubject] = useState('');
  const [mode, setMode] = useState<ErasureMode | null>(null);
  const [confirm, setConfirm] = useState(false);
  const id = subject.trim();
  const chosen = MODES.find((m) => m.mode === mode);

  const submit = () => {
    if (!id || !mode) return;
    create.mutate(kind === 'user' ? { userId: id, mode } : { anonId: id, mode }, {
      onSuccess: () => {
        setConfirm(false);
        setSubject('');
        setMode(null);
        toast({ title: 'Request filed', body: 'It is carried out within about 15 minutes.', tone: 'good' });
      },
      onError: (er) => { setConfirm(false); toast({ title: 'Could not file the request', body: (er as Error).message, tone: 'bad' }); },
    });
  };

  return (
    <Card>
      <CardHeader title="Personal data" sub="Delete or de-identify one person's data, for example to answer a GDPR request" />
      <div className="space-y-3 px-4 pb-4">
        <div className="flex flex-wrap items-center gap-3">
          <Segmented value={kind} onChange={setKind} options={[{ value: 'user', label: 'User id' }, { value: 'anon', label: 'Anonymous id' }]} />
          <input className="field min-w-[220px] flex-1 font-mono text-[12.5px]" value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={256}
            placeholder={kind === 'user' ? 'The id you passed to WGO.identify()' : 'A visitor who never logged in'} aria-label={kind === 'user' ? 'User id' : 'Anonymous id'} spellCheck={false} />
        </div>
        <p className="text-[12px] leading-relaxed text-faint">
          {kind === 'user'
            ? 'Covers everything the user did while identified, and what their browsers did before they logged in.'
            : 'For a visitor who never identified. If they logged in, use their user id instead: it covers this id too.'}
        </p>
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="What to do">
          {MODES.map((m) => (
            <label key={m.mode} className="flex cursor-pointer items-start gap-3 rounded-lg border border-line px-3 py-2.5 hover:bg-[var(--hl)]">
              <input type="radio" name="erasure-mode" className="mt-1" checked={mode === m.mode} onChange={() => setMode(m.mode)} />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium">{m.label}</span>
                <span className="block text-[12px] leading-relaxed text-muted">{m.note}</span>
              </span>
            </label>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="danger" disabled={!id || !mode || create.isPending} onClick={() => setConfirm(true)}>{chosen ? `${chosen.label} this person's data` : 'Choose what to do'}</Button>
          <p className="min-w-[240px] flex-1 text-[12px] leading-relaxed text-faint">Session recordings and survey answers are deleted either way. Logs, traces and data already sent to webhooks or Slack aren't covered.</p>
        </div>
      </div>

      <Requests list={list.data} loading={list.isPending} />
      <ServerKey pid={pid} />

      <Dialog open={confirm} onClose={() => setConfirm(false)} title={`${chosen?.label ?? ''} this person's data?`}
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button><Button variant="danger" disabled={create.isPending} onClick={submit}>{chosen?.label}</Button></>}>
        <div className="space-y-2.5 text-[13px] leading-relaxed text-muted">
          <p>{kind === 'user' ? 'User' : 'Anonymous visitor'} <span className="break-all font-mono text-[12px] text-fg">{id}</span></p>
          <p>{chosen?.note}</p>
          <p>Their session recordings and survey answers are deleted too. This can't be undone{mode === 'deidentify' ? ', and a de-identified person can no longer be deleted: their events no longer carry the id' : ''}.</p>
        </div>
      </Dialog>
    </Card>
  );
}

const STATUS: Record<ErasureRequest['status'], { label: string; className: string }> = {
  pending: { label: 'In progress', className: 'text-muted' },
  done: { label: 'Done', className: 'text-good' },
  failed: { label: 'Failed', className: 'text-bad' },
};

function Requests({ list, loading }: { list?: ErasureRequest[]; loading: boolean }) {
  if (loading) return <div className="border-t border-line p-4"><Skeleton className="h-8" /></div>;
  if (!list?.length) return null;
  return (
    <div className="divide-y divide-line/60 border-t border-line">
      {list.map((r) => {
        const s = STATUS[r.status];
        const subject = r.userId ?? r.anonId;
        return (
          <div key={r.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-4 py-2.5 text-[12.5px]">
            <span className="min-w-[180px] flex-1 truncate">
              {subject
                ? <span className="font-mono text-[12px] text-fg">{subject}</span>
                : <span className="text-muted" title={`Keyed hash of the subject: ${r.subjectHash}`}>Subject removed <span className="font-mono text-[11px] text-faint">{r.subjectHash.slice(0, 10)}</span></span>}
            </span>
            <span className="w-24 text-muted">{r.mode === 'delete' ? 'Delete' : 'De-identify'}</span>
            <span className={`w-24 font-medium ${s.className}`}>{s.label}</span>
            <span className="w-28 text-faint" title={new Date(r.completedAt ?? r.createdAt).toLocaleString()}>{relTime(r.completedAt ?? r.createdAt)}</span>
            <span className="w-44 truncate text-faint" title={r.requestedBy}>{r.requestedBy === 'server key' ? 'Server key' : r.requestedBy}</span>
            {(r.counts && r.status === 'done') || r.error ? (
              <span className={`basis-full text-[12px] ${r.error ? 'text-bad' : 'text-faint'}`}>
                {r.error ? `${r.error} File the request again to retry.` : summary(r.counts!, r.mode)}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function ServerKey({ pid }: { pid: string }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const sk = useServerKey(pid, open);
  const rotate = useRotateServerKey(pid);
  const [reveal, setReveal] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const key = sk.data?.serverKey;
  const cmd = `curl -X POST ${location.origin}/privacy/erasures -H 'x-wgo-server-key: ${key ?? 'sk_…'}' -H 'content-type: application/json' -d '{"userId": "user-123", "mode": "delete"}'`;
  return (
    <div className="border-t border-line px-4 py-3">
      {!open ? (
        <button className="flex items-center gap-2 text-[12.5px] text-muted hover:text-fg cursor-pointer" onClick={() => setOpen(true)}>
          <ShieldCheck size={14} className="text-accent" />File requests from your own backend
        </button>
      ) : (
        <div className="space-y-3 text-[12.5px] leading-relaxed text-muted">
          <p>Your backend can file the same requests with the server key, for example when a user deletes their account. The key is a secret: keep it on your server, never in client code. <span className="font-mono text-[11.5px]">GET /privacy/erasures/&#123;id&#125;</span> returns a request's status.</p>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex min-w-[220px] flex-1 items-center gap-2 rounded-lg border border-line bg-[var(--hl)] px-3 py-2"><KeyRound size={14} className="text-faint" />
              {key ? <code className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{reveal ? key : key.slice(0, 6) + '•'.repeat(Math.max(8, key.length - 10)) + key.slice(-4)}</code> : <Skeleton className="h-4 flex-1" />}
              <button onClick={() => setReveal(!reveal)} className="text-faint hover:text-fg cursor-pointer" aria-label={reveal ? 'Hide key' : 'Show key'}>{reveal ? <EyeOff size={15} /> : <Eye size={15} />}</button></div>
            {key && <CopyButton text={key} className="!py-2" />}
            <Button variant="danger" onClick={() => setConfirm(true)}><RotateCw size={14} />Rotate key</Button>
          </div>
          <div className="flex items-center gap-2 rounded-lg border border-line bg-[var(--hl)] px-3 py-2"><code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11.5px]">{cmd}</code><CopyButton text={cmd} /></div>
        </div>
      )}
      <Dialog open={confirm} onClose={() => setConfirm(false)} title="Rotate server key?"
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button><Button variant="danger" disabled={rotate.isPending} onClick={() => rotate.mutate(undefined, { onSuccess: () => { setConfirm(false); toast({ title: 'Server key rotated', body: 'Update the key on your server.', tone: 'good' }); } })}>Rotate key</Button></>}>
        <p className="text-[13px] text-muted">The current key stops working immediately. Update it on your server before it files the next request.</p>
      </Dialog>
    </div>
  );
}
