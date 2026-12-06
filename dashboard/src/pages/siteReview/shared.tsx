import { Fragment, type ReactNode } from 'react';
import type { SiteFindingCategory, SiteFindingSeverity, SiteReviewStatus } from '../../api/contract';

export const CATEGORY_LABEL: Record<SiteFindingCategory, string> = {
  language: 'Language',
  seo_geo: 'SEO & AI answers',
  content: 'Content',
  conversion: 'Conversion',
  accessibility: 'Accessibility',
  performance: 'Performance',
  broken: 'Broken',
  ai_visibility: 'AI visibility',
};
export const CATEGORY_HINT: Record<SiteFindingCategory, string> = {
  language: 'Typos and grammar',
  seo_geo: 'Search and AI-answer visibility',
  content: 'Missing or thin content',
  conversion: 'Where visitors drop off',
  accessibility: 'Barriers for people using assistive tech',
  performance: 'Slow pages',
  broken: 'Broken pages and links',
  ai_visibility: 'What AI assistants answer about the brand (with AI search set up) and what their visitors do',
};
export const SEVERITY: Record<SiteFindingSeverity, { dot: string; label: string }> = {
  high: { dot: 'bg-bad', label: 'High' },
  medium: { dot: 'bg-warn', label: 'Medium' },
  low: { dot: 'bg-faint', label: 'Low' },
};
export const REVIEW_STATUS: Record<SiteReviewStatus, string> = { queued: 'Starting', running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' };
export const TRIGGER: Record<'manual' | 'scheduled' | 'mcp', string> = { manual: 'manual', scheduled: 'scheduled', mcp: 'from an AI assistant' };
export const isLive = (s: SiteReviewStatus) => s === 'queued' || s === 'running';
export const usd = (n: number | null) => (n === null ? '–' : n < 0.01 ? '< $0.01' : `$${n.toFixed(2)}`);

/** **bold**, *italic*, `code` and [text](url) inside one line. */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    const k = i++;
    if (t.startsWith('**')) out.push(<strong key={k} className="font-semibold text-fg">{t.slice(2, -2)}</strong>);
    else if (t.startsWith('`')) out.push(<code key={k} className="rounded bg-[var(--hl)] px-1 font-mono text-[11.5px]">{t.slice(1, -1)}</code>);
    else if (t.startsWith('[')) {
      const [, label, url] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(t)!;
      out.push(<a key={k} href={url} target="_blank" rel="noreferrer" className="text-accent hover:underline">{label}</a>);
    } else out.push(<em key={k}>{t.slice(1, -1)}</em>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** The small subset of Markdown the agent writes: paragraphs, bullet lists, bold, italic, code and links. */
export function Markdown({ text, className = '' }: { text: string; className?: string }) {
  const blocks: Array<{ list: boolean; lines: string[] }> = [];
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trimEnd();
    const last = blocks[blocks.length - 1];
    if (!line.trim()) { blocks.push({ list: false, lines: [] }); continue; }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      if (last?.list) last.lines.push(bullet[1]);
      else blocks.push({ list: true, lines: [bullet[1]] });
    } else if (last && !last.list) last.lines.push(line.trim());
    else blocks.push({ list: false, lines: [line.trim()] });
  }
  return (
    <div className={`space-y-2 text-[12.5px] leading-relaxed text-muted ${className}`}>
      {blocks.filter((b) => b.lines.length).map((b, i) => b.list
        ? <ul key={i} className="list-disc space-y-1 pl-5">{b.lines.map((l, j) => <li key={j}>{inline(l)}</li>)}</ul>
        : <p key={i}>{b.lines.map((l, j) => <Fragment key={j}>{j > 0 && ' '}{inline(l)}</Fragment>)}</p>)}
    </div>
  );
}
