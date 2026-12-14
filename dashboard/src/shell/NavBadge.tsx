import { cn } from '../lib/format';

/**
 * A menu item's indicator: a dot and the count, right-aligned (just the dot, on the icon, in the collapsed menu).
 * 'new' for things that arrived since the page was last opened, 'bad' for something wrong now (an uptime check down).
 */
export function NavBadge({ n, label, collapsed, tone = 'new' }: { n: number; label: string; collapsed: boolean; tone?: 'new' | 'bad' }) {
  if (!n) return null;
  const dot = tone === 'bad' ? 'bg-bad' : 'bg-accent';
  if (collapsed) return <i className={cn('absolute right-1.5 top-1.5 h-2 w-2 rounded-full', dot)} aria-label={label} title={label} />;
  return (
    <span className={cn('ml-auto flex items-center gap-1.5 text-[11.5px] font-semibold tnum', tone === 'bad' ? 'text-bad' : 'text-accent')} title={label} aria-label={label}>
      <i className={cn('h-1.5 w-1.5 rounded-full', dot)} />{n > 99 ? '99+' : n}
    </span>
  );
}
