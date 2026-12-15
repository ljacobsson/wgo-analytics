import { ArrowRight, ExternalLink, Minus, Plus } from 'lucide-react';
import type { CompetitorChange, CompetitorItem, CompetitorItemKind } from '../../api/contract';
import { cn } from '../../lib/format';

/** Words and small pieces the Competitors page's parts share. */

export const KIND_LABEL: Record<CompetitorItemKind, string> = {
  positioning: 'Positioning', product: 'Products and features', pricing: 'Pricing', offer: 'Offers and terms', claim: 'Claims',
  integration: 'Integrations and partners', customer: 'Customers', news: 'News',
};
export const KIND_ONE: Record<CompetitorItemKind, string> = {
  positioning: 'Positioning', product: 'Product', pricing: 'Pricing', offer: 'Offer', claim: 'Claim', integration: 'Integration', customer: 'Customer', news: 'News',
};
export const YOU: Record<CompetitorChange['you'], string> = { have: 'You offer this too', lack: 'You don’t offer this', unknown: '' };
export const IMPORTANCE: Record<CompetitorChange['importance'], string> = { high: 'Important', medium: '', low: 'Minor' };

export const usd = (n: number | null | undefined) => (n == null ? '–' : n === 0 ? '$0' : n < 0.01 ? '< $0.01' : `$${n.toFixed(2)}`);
export const day = (iso: string) => new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' });
export const dayTime = (iso: string) => new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export const hostOf = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };
export const pathOf = (url: string) => { try { const u = new URL(url); return (u.pathname + u.search) || '/'; } catch { return url; } };

export function PageLink({ url, className }: { url: string; className?: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer noopener" className={cn('inline-flex min-w-0 items-center gap-1 font-mono text-[11.5px] text-faint hover:text-accent', className)} title={url}>
      <span className="truncate">{pathOf(url)}</span><ExternalLink size={10} className="shrink-0" />
    </a>
  );
}

const MARK = {
  added: { icon: Plus, cls: 'text-good', label: 'Added' },
  changed: { icon: ArrowRight, cls: 'text-accent', label: 'Changed' },
  removed: { icon: Minus, cls: 'text-bad', label: 'Removed' },
} as const;

/** One change: what it is now (or was), the quote it rests on, and what it means for you. */
export function ChangeRow({ c }: { c: CompetitorChange }) {
  const m = MARK[c.type];
  const Icon = m.icon;
  const meta = [m.label, KIND_ONE[c.kind], IMPORTANCE[c.importance], YOU[c.you]].filter(Boolean).join(' · ');
  return (
    <div className="flex gap-3 px-4 py-3">
      <span className={cn('mt-[3px] flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border border-current/30', m.cls)} title={m.label}><Icon size={11} strokeWidth={2.5} /></span>
      <div className="min-w-0 flex-1 space-y-1">
        <p className={cn('text-[13.5px] leading-snug', c.importance === 'high' && 'font-medium', c.type === 'removed' && 'text-muted line-through decoration-faint')}>
          {c.type === 'removed' ? c.before : c.after}
        </p>
        {c.type === 'changed' && c.before && <p className="text-[12px] text-faint">Was: {c.before}</p>}
        {c.quote && <p className="text-[12px] italic text-muted">“{c.quote}”</p>}
        {c.why && <p className="text-[12.5px] text-muted">{c.why}</p>}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-faint">
          <span>{meta}</span>
          <PageLink url={c.url} />
        </div>
      </div>
    </div>
  );
}

/** Ledger items, grouped by kind in the contract's order. */
export function ItemList({ items, showDates }: { items: CompetitorItem[]; showDates?: boolean }) {
  const kinds = (Object.keys(KIND_LABEL) as CompetitorItemKind[]).filter((k) => items.some((i) => i.kind === k));
  if (!items.length) return <p className="px-4 py-3 text-[12.5px] text-faint">Nothing kept yet.</p>;
  return (
    <div className="divide-y divide-line/60">
      {kinds.map((k) => (
        <div key={k} className="grid gap-x-6 gap-y-1.5 px-4 py-3 sm:grid-cols-[170px_1fr]">
          <div className="text-[12px] font-medium text-muted">{KIND_LABEL[k]}</div>
          <ul className="space-y-1.5">
            {items.filter((i) => i.kind === k).map((i) => (
              <li key={i.key} className="text-[13px] leading-snug">
                <span>{i.text}</span>
                <span className="ml-2 inline-flex flex-wrap items-center gap-x-2 text-[11.5px] text-faint">
                  {i.you === 'lack' && <span className="text-warn">you don’t</span>}
                  {i.you === 'have' && <span>you too</span>}
                  {showDates && <span title={`First seen ${new Date(i.firstSeen).toLocaleString()}`}>since {day(i.firstSeen)}</span>}
                  <PageLink url={i.url} />
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

export const SOURCE: Record<'ai_search' | 'suggested' | 'manual', string> = { ai_search: 'From AI search', suggested: 'Suggested', manual: 'Added by hand' };
