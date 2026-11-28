import { useEffect, useState } from 'react';
import { ArrowUpRight, Info, TriangleAlert, X } from 'lucide-react';
import { fetchConfig, getConfig } from '../api/config';
import type { InstallNotice as Notice } from '../api/contract';
import { cn } from '../lib/format';

/**
 * The install-wide notice from config.json (RuntimeConfig.notice), at the top of every page. Re-read every 30 minutes
 * and when the tab comes back into view, so a new or removed notice shows up without a reload. Dismissing hides it for
 * a day; a notice with another id shows right away.
 */
const POLL_MS = 30 * 60_000;
const DISMISS_MS = 86400_000;
const dismissKey = (id: string) => `wgo.notice.dismissed.${id}`;

async function current(): Promise<Notice | null> {
  let n: Notice | undefined;
  try { n = (await fetchConfig()).notice; } catch { n = getConfig().notice; }
  if (!n || typeof n.text !== 'string' || !n.id) return null;
  if (Date.now() < Number(localStorage.getItem(dismissKey(n.id)) ?? 0)) return null;
  return n;
}

export function InstallNotice({ admin }: { admin: boolean }) {
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    let alive = true;
    const run = () => { void current().then((n) => { if (alive) setNotice(n); }).catch(() => {}); };
    const onVisible = () => { if (document.visibilityState === 'visible') run(); };
    run();
    const every = setInterval(run, POLL_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => { alive = false; clearInterval(every); document.removeEventListener('visibilitychange', onVisible); };
  }, []);

  if (!notice || (notice.audience === 'admins' && !admin)) return null;
  const warning = notice.level === 'warning';
  const link = notice.link && /^https:\/\//.test(notice.link.href) ? notice.link : undefined;
  const dismiss = () => { localStorage.setItem(dismissKey(notice.id), String(Date.now() + DISMISS_MS)); setNotice(null); };
  const Icon = warning ? TriangleAlert : Info;

  return (
    <div role="status" className={cn('mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-4 py-2.5 text-[13px]',
      warning ? 'border-warn/30 bg-warn/10' : 'border-line bg-[var(--hl)]')}>
      <Icon size={16} className={cn('shrink-0', warning ? 'text-warn' : 'text-faint')} />
      <span className="min-w-0 flex-1">{notice.text}</span>
      {link && <a className="inline-flex items-center gap-1 font-medium text-accent hover:underline" href={link.href} target="_blank" rel="noreferrer">{link.label}<ArrowUpRight size={13} /></a>}
      <button onClick={dismiss} aria-label="Dismiss for a day" title="Dismiss for a day" className="-mr-1.5 grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-faint hover:bg-[var(--hl)] hover:text-fg"><X size={15} /></button>
    </div>
  );
}
