import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Laptop, Loader2, Sparkles } from 'lucide-react';
import { useMcpAuthorize, useMcpConsent } from '../api/mcp';
import type { McpAuthorizeInfo } from '../api/contract';
import { signOut } from '../auth/cognito';
import { Backdrop, BrandMark } from '../auth/Backdrop';
import { cn } from '../lib/format';
import { Button } from '../ui/kit';

/**
 * The consent page for AI assistants (#/connect?<OAuth query>). /mcp/authorize sends the browser here; nothing reaches
 * the assistant until the person approves it: then the browser goes back to the assistant with its authorization code.
 * Deny sends the assistant access_denied.
 */

const OPAQUE = { background: 'linear-gradient(var(--surface), var(--surface)), var(--bg)' };

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative isolate flex h-full flex-col overflow-y-auto overflow-x-hidden">
      <Backdrop />
      <main className="flex flex-1 flex-col items-center justify-center px-4 pb-[8vh] pt-10 sm:px-6">
        <BrandMark size={44} />
        <div className="anim-pop glass mt-6 w-full max-w-[460px] p-6 shadow-[var(--shadow)] sm:p-7" style={OPAQUE}>{children}</div>
      </main>
    </div>
  );
}

/** Leaves the dashboard, back to the assistant. */
const go = (url: string) => window.location.assign(url);

export function ConnectPage({ query, email }: { query: string; email: string }) {
  const info = useMcpAuthorize(query);
  const consent = useMcpConsent();
  const [leaving, setLeaving] = useState(false);
  const auto = useRef(false);

  const answer = (allow: boolean, workspaceIds?: string[]) => consent.mutate({ query, allow, workspaceIds }, {
    onSuccess: ({ redirect }) => { setLeaving(true); go(redirect); },
  });

  // a web assistant approved before (and it still reaches something): straight back to it
  const d = info.data;
  useEffect(() => {
    if (!d?.approved || auto.current) return;
    auto.current = true;
    answer(true, d.workspaces?.filter((w) => w.granted && w.available).map((w) => w.id));
  }, [d]); // eslint-disable-line react-hooks/exhaustive-deps

  if (info.isLoading || (d?.approved && !consent.isError) || leaving) {
    return (
      <Frame>
        <div className="flex items-center gap-3 text-[13.5px] text-muted"><Loader2 size={16} className="animate-spin text-accent" />{leaving || d?.approved ? `Returning to ${d?.clientName ?? 'your assistant'}…` : 'Checking the request…'}</div>
      </Frame>
    );
  }
  if (info.isError || !d) {
    return (
      <Frame>
        <div className="flex items-start gap-3">
          <AlertTriangle size={18} className="mt-0.5 shrink-0 text-bad" />
          <div className="space-y-2">
            <h1 className="text-[17px] font-semibold tracking-tight">This connection request doesn’t work</h1>
            <p className="text-[13px] leading-relaxed text-muted">{(info.error as Error)?.message ?? 'Something went wrong.'}</p>
            <p className="text-[12.5px] leading-relaxed text-faint">Start connecting again from your AI assistant. You can close this tab.</p>
          </div>
        </div>
      </Frame>
    );
  }
  return <Consent info={d} email={email} busy={consent.isPending} error={consent.error as Error | null} onAnswer={answer} />;
}

function Consent({ info, email, busy, error, onAnswer }: {
  info: McpAuthorizeInfo; email: string; busy: boolean; error: Error | null; onAnswer: (allow: boolean, workspaceIds?: string[]) => void;
}) {
  const ws = info.workspaces;
  const usable = ws?.filter((w) => w.available) ?? [];
  const [picked, setPicked] = useState<Set<string>>(() => new Set(ws ? (ws.some((w) => w.granted) ? ws.filter((w) => w.granted && w.available).map((w) => w.id) : usable.length === 1 ? [usable[0].id] : []) : []));
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const nothing = !!ws && !usable.length;

  return (
    <Frame>
      <div className="flex items-start gap-3">
        <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-line bg-[var(--raised)] text-accent"><Sparkles size={18} /></div>
        <div className="min-w-0">
          <h1 className="text-[18px] font-semibold leading-snug tracking-tight">Connect {info.clientName} to WGO?</h1>
          <p className="mt-1 text-[12.5px] text-muted">Signed in as <span className="text-fg">{email}</span>. <button type="button" className="text-accent hover:underline cursor-pointer" onClick={() => void signOut()}>Not you?</button></p>
        </div>
      </div>

      <div className={cn('mt-5 flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-[12.5px] leading-relaxed', info.local ? 'border-line bg-[var(--hl)] text-muted' : 'border-warn/40 bg-warn/5 text-fg')}>
        {info.local ? <Laptop size={15} className="mt-0.5 shrink-0 text-accent" /> : <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warn" />}
        <p className="min-w-0 break-words">
          {info.local
            ? <>It runs on this computer: the sign-in goes back to <b className="font-semibold text-fg">localhost</b>.</>
            : <>The sign-in goes to <b className="font-semibold">{info.redirectHost}</b>. Only continue if that’s the assistant you’re connecting.</>}
        </p>
      </div>

      <p className="mt-4 text-[12.5px] leading-relaxed text-muted">
        Only approve if you started connecting this assistant yourself, just now. It can do what you can do in {ws ? 'the projects of the workspaces you pick' : 'your projects'}: read
        their data and change settings such as goals, dashboards and flags. It can also read and add to your private Scratchpad.
      </p>

      {ws && (
        <fieldset className="mt-4 space-y-1.5">
          <legend className="mb-2 text-[12.5px] font-medium text-fg">Workspaces it may use</legend>
          {ws.map((w) => (
            <label key={w.id} className={cn('flex items-start gap-2.5 rounded-lg border border-line px-3 py-2 text-[13px]', w.available ? 'cursor-pointer hover:border-[var(--line-strong)]' : 'opacity-60')}>
              <input type="checkbox" className="mt-0.5 size-3.5 shrink-0 cursor-pointer accent-accent disabled:cursor-not-allowed" disabled={!w.available || busy} checked={picked.has(w.id)} onChange={() => toggle(w.id)} />
              <span className="min-w-0">
                <span className="block break-words text-fg">{w.name}</span>
                {!w.available && <span className="block text-[11.5px] text-muted">AI assistants are turned off for this workspace</span>}
              </span>
            </label>
          ))}
          {nothing && <p className="pt-1 text-[12px] text-muted">None of your workspaces allows AI assistants. A workspace owner or admin can turn them on on its AI assistants page.</p>}
        </fieldset>
      )}

      {error && <p className="mt-4 text-[12.5px] text-bad">{error.message}</p>}

      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <Button type="button" disabled={busy} onClick={() => onAnswer(false)}>Deny</Button>
        <Button type="button" variant="primary" disabled={busy || (!!ws && !picked.size)} onClick={() => onAnswer(true, ws ? [...picked] : undefined)}>
          {busy ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}Approve
        </Button>
      </div>
      <p className="mt-4 text-[11.5px] leading-relaxed text-faint">You can disconnect it any time under Connected apps on the AI assistants page.</p>
    </Frame>
  );
}
