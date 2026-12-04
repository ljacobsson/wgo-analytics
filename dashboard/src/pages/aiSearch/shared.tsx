import { Fragment, type ReactNode } from 'react';
import type { AiAnalysis, AiExecutionStatus, AiIssue, AiModelChange, AiPromptInput, AiRate, AiResponse, AiSearchRun, AiSentiment } from '../../api/contract';
import type { AiReportFilters } from '../../api/hooks';
import type { ChartMarker } from '../../charts/TimeChart';
import { cn, fmtNum } from '../../lib/format';
import { countryName } from '../../lib/geo';
import { Card, Field } from '../../ui/kit';
import { InfoTip } from '../../ui/InfoTip';
import { fmtRate } from '../Goals';

/** Pieces the AI search tabs share: rates with what they're a share of, run states, and an answer's text. */

export const MIN_ANSWERS = 5;

export const RUN_STATUS: Record<AiSearchRun['status'], string> = {
  queued: 'Waiting', running: 'Asking', done: 'Done', partial: 'Done, some failed', failed: 'Failed', cancelled: 'Cancelled',
};
export const EXEC_STATUS: Record<AiExecutionStatus, string> = {
  queued: 'Waiting', running: 'Asking', done: 'Answered', failed: 'Failed', skipped_budget: 'Skipped: over budget', cancelled: 'Cancelled',
};
export const RUN_TRIGGER: Record<AiSearchRun['trigger'], string> = { scheduled: 'scheduled', manual: 'Run now', mcp: 'from an AI assistant' };
export const isLiveRun = (s: AiSearchRun['status']) => s === 'queued' || s === 'running';
export const ANALYSIS_STATUS: Record<AiAnalysis['status'], string> = {
  queued: 'Waiting', running: 'Analysing', done: 'Done', partial: 'Stopped at the cap', failed: 'Failed',
};

export const usd = (n: number | null | undefined) => (n == null ? '–' : n === 0 ? '$0' : n < 0.01 ? '< $0.01' : `$${n.toFixed(2)}`);

/** "42%", or "–" when there are too few answers to say. */
export const rateText = (r: AiRate) => (r.rate == null ? '–' : fmtRate(r.rate));
/** "21 of 50 answers" */
export const ofText = (r: AiRate) => `${fmtNum(r.numerator)} of ${fmtNum(r.denominator)}`;

/** A share with its counts; under MIN_ANSWERS answers it shows the counts only. */
export function RateTile({ label, r, tip, sub }: { label: string; r: AiRate; tip?: ReactNode; sub?: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="flex items-center gap-1 text-[12px] font-medium text-muted">{label}{tip && <InfoTip label={`About ${label.toLowerCase()}`}>{tip}</InfoTip>}</div>
      <div className="mt-1.5 text-[22px] font-semibold tracking-tight tnum">{r.rate == null ? <span className="text-faint">–</span> : fmtRate(r.rate)}</div>
      <div className="mt-0.5 text-[12px] text-faint">
        {r.denominator === 0 ? 'no answers yet' : `${ofText(r)} answers`}{r.denominator > 0 && r.rate == null ? `, too few to give a share (${MIN_ANSWERS} needed)` : ''}
        {sub && <>{'; '}{sub}</>}
      </div>
    </Card>
  );
}

/** A rate in a table cell: the share, and the counts beside it in fainter text. */
export function RateCell({ r, className }: { r: AiRate; className?: string }) {
  return (
    <span className={cn('text-right tnum', className)} title={`${ofText(r)} answers`}>
      {r.rate == null ? <span className="text-faint">{r.denominator ? `${r.numerator}/${r.denominator}` : '–'}</span> : fmtRate(r.rate)}
    </span>
  );
}

// ---------------------------------------------------------------- answer text

/**
 * An answer's text. It's third-party content: shown as text with a little Markdown (paragraphs, numbered and bulleted
 * lists, headings, bold), links only to http(s) and marked nofollow, nothing else interpreted. The citation markers
 * providers put in the text ("([site](url))") become a small link to the site.
 */
export function AnswerText({ text, className }: { text: string; className?: string }) {
  const blocks: Array<{ kind: 'p' | 'ol' | 'ul' | 'h'; lines: string[]; start?: number }> = [];
  let gap = false;
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) { gap = true; continue; }
    const last = blocks[blocks.length - 1];
    const indented = /^\s{2,}/.test(line);
    const ol = /^\s{0,3}(?:#{1,6}\s+)?(\*\*)?(\d{1,3})[.)]\s+(.*)$/.exec(line);
    const ul = /^\s*[-*•]\s+(.*)$/.exec(line);
    const h = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
    if (ol) {
      const body = (ol[1] ?? '') + ol[3];
      if (last?.kind === 'ol') last.lines.push(body); // numbered items, even with blank lines between them
      else blocks.push({ kind: 'ol', lines: [body], start: Number(ol[2]) });
    } else if (ul && indented && last?.kind === 'ol') last.lines[last.lines.length - 1] += `\n• ${ul[1]}`;
    else if (ul) {
      if (last?.kind === 'ul' && !gap) last.lines.push(ul[1]);
      else blocks.push({ kind: 'ul', lines: [ul[1]] });
    } else if (h) blocks.push({ kind: 'h', lines: [h[1]] });
    else if (last?.kind === 'ol' && (!gap || indented)) last.lines[last.lines.length - 1] += ` ${line.trim()}`;
    else if (last?.kind === 'p' && !gap) last.lines.push(line.trim());
    else blocks.push({ kind: 'p', lines: [line.trim()] });
    gap = false;
  }
  return (
    <div className={cn('space-y-2 text-[13px] leading-relaxed', className)}>
      {blocks.map((b, i) => b.kind === 'ol'
        ? <ol key={i} start={b.start} className="list-decimal space-y-1.5 pl-6">{b.lines.map((l, j) => <li key={j}>{multiline(l)}</li>)}</ol>
        : b.kind === 'ul'
          ? <ul key={i} className="list-disc space-y-1 pl-5">{b.lines.map((l, j) => <li key={j}>{inline(l)}</li>)}</ul>
          : b.kind === 'h'
            ? <p key={i} className="font-semibold">{inline(b.lines[0])}</p>
            : <p key={i}>{b.lines.map((l, j) => <Fragment key={j}>{j > 0 && ' '}{inline(l)}</Fragment>)}</p>)}
    </div>
  );
}

/** An item with sub-bullets ("\n• …") under it. */
function multiline(l: string): ReactNode {
  const [head, ...subs] = l.split('\n• ');
  return subs.length
    ? <>{inline(head)}<ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted">{subs.map((s, k) => <li key={k}>{inline(s)}</li>)}</ul></>
    : inline(head);
}

const LINK_REL = 'nofollow noopener noreferrer ugc';
const hostOf = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };

/** **bold**, citation markers ([site](url)) and links [text](url) in one line; everything else is plain text. */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\(\s*\[[^\]\n]*\]\((https?:\/\/[^)\s]+)\)\s*\)|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|\*\*([^*]+)\*\*)/g;
  let last = 0, k = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[2]) {
      out.push(<a key={k++} href={m[2]} target="_blank" rel={LINK_REL} title={m[2]}
        className="ml-0.5 whitespace-nowrap rounded px-1 text-[11px] text-accent hover:underline">{hostOf(m[2])}</a>);
    } else if (m[4]) {
      out.push(<a key={k++} href={m[4]} target="_blank" rel={LINK_REL} title={m[4]} className="text-accent hover:underline">{m[3]}</a>);
    } else out.push(<strong key={k++} className="font-semibold">{m[5]}</strong>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// ---------------------------------------------------------------- facts

/** What WGO found in an answer, as plain text: "Mentioned, 2nd in a numbered list, recommended · Your site cited". */
export function FactsLine({ a, className }: { a: AiResponse; className?: string }) {
  if (a.status === 'failed') return <span className={cn('text-bad', className)}>No answer{a.errorCode ? ` (${a.errorCode.replace(/_/g, ' ')})` : ''}</span>;
  if (!a.facts) return <span className={cn('text-faint', className)}>Not checked: no brand was set when it was asked</span>;
  const f = a.facts;
  const c = f.classification;
  const issues = c?.issues.length ?? 0;
  return (
    <span className={className}>
      {f.brandMentioned ? <span className="text-good">Mentioned</span> : <span className="text-muted">Not mentioned</span>}
      {f.brandRank != null && <span className="text-muted">, {ordinal(f.brandRank)} in a numbered list</span>}
      {c && f.brandMentioned && (c.recommended ? <span className="text-good">, recommended</span> : <span className="text-muted">, not recommended</span>)}
      {c?.sentiment && c.sentiment !== 'neutral' && <span className="text-muted">, {c.sentiment} tone</span>}
      <span className="text-faint">{' · '}</span>
      {f.brandCited ? <span className="text-good">Your site cited</span> : <span className="text-muted">Your site not cited</span>}
      {f.competitors?.some((x) => x.mentioned) && (
        <span className="text-muted">
          {' · Also: '}
          {f.competitors.filter((x) => x.mentioned).map((x) => {
            const notes = [x.rank != null && ordinal(x.rank), x.recommended && 'recommended'].filter(Boolean);
            return `${x.name ?? 'a deleted competitor'}${notes.length ? ` (${notes.join(', ')})` : ''}`;
          }).join(', ')}
        </span>
      )}
      {issues > 0 && <span className="text-warn">{' · '}{issues} possible {issues === 1 ? 'issue' : 'issues'}</span>}
    </span>
  );
}

export const ISSUE_KIND: Record<AiIssue['kind'], string> = { inaccurate: 'Possibly inaccurate', outdated: 'Possibly outdated', missing: 'Left out' };
export const TONES: Array<{ key: AiSentiment; label: string; color: string }> = [
  { key: 'positive', label: 'Positive', color: 'var(--good)' },
  { key: 'neutral', label: 'Neutral', color: 'var(--faint)' },
  { key: 'mixed', label: 'Mixed', color: 'var(--warn)' },
  { key: 'negative', label: 'Negative', color: 'var(--bad)' },
];

const Quote = ({ children }: { children: ReactNode }) => <span className="text-fg">“{children}”</span>;

/** Something an answer may get wrong or leave out about the brand, with both quotes. */
export function IssueItem({ i, className }: { i: AiIssue; className?: string }) {
  return (
    <div className={cn('space-y-0.5 text-[12.5px]', className)}>
      <div><span className={cn('font-medium', i.kind === 'missing' ? 'text-muted' : 'text-warn')}>{ISSUE_KIND[i.kind]}:</span> {i.claim}</div>
      {i.answerQuote && <div className="text-muted">The answer says <Quote>{i.answerQuote}</Quote></div>}
      <div className="text-muted">Your description says <Quote>{i.sourceQuote}</Quote></div>
    </div>
  );
}

/** The agents' model's reading of an answer: whether it recommends the brand and the competitors, its quotes, the issues. */
export function AnswerReading({ a }: { a: AiResponse }) {
  const f = a.facts;
  const c = f?.classification;
  if (!f || !c) return null;
  const judged = f.competitors?.filter((x) => x.mentioned && x.recommended != null) ?? [];
  return (
    <div className="space-y-2 rounded-lg border border-line px-3 py-2.5">
      <div className="text-[11.5px] font-medium text-muted">How the agents’ model reads it</div>
      <p className="text-[12.5px]">
        {!f.brandMentioned ? 'It doesn’t mention the brand, so it doesn’t recommend it.' : <>
          {c.recommended ? 'It recommends the brand' : 'It doesn’t recommend the brand'}{c.sentiment ? `, in a ${c.sentiment} tone` : ''}.
          {c.confidence != null && <span className="text-faint"> The model’s confidence: {Math.round(c.confidence * 100)}%.</span>}
        </>}
      </p>
      {c.evidence.length > 0 && (
        <ul className="space-y-0.5 text-[12.5px] text-muted">{c.evidence.map((q) => <li key={q}>From the answer: <Quote>{q}</Quote></li>)}</ul>
      )}
      {judged.length > 0 && (
        <p className="text-[12.5px] text-muted">
          {judged.map((x) => `${x.name ?? 'A deleted competitor'}: ${x.recommended ? 'recommended' : 'not recommended'}${x.sentiment ? `, ${x.sentiment} tone` : ''}`).join('; ')}.
        </p>
      )}
      {c.issues.map((i, k) => <IssueItem key={k} i={i} className="border-t border-line/60 pt-2" />)}
      <p className="text-[11.5px] text-faint">Kept only with quotes found word for word in the answer{c.issues.length ? ' and in your description' : ''}. A model can misread an answer: check the quotes.</p>
    </div>
  );
}

export function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${s}`;
}

// ---------------------------------------------------------------- languages, markets and filters

const languageNames = (() => { try { return new Intl.DisplayNames(['en'], { type: 'language' }); } catch { return null; } })();
/** "Swedish" for "sv"; the tag itself when the browser doesn't know it. */
export const languageName = (tag: string) => { try { return languageNames?.of(tag) ?? tag; } catch { return tag; } };
/** "Sweden" for "SE". */
export const marketName = (code: string) => countryName(code);

/** The report filters, from the URL: they stay as the tabs change. */
export const reportFilters = (p: URLSearchParams): AiReportFilters => ({
  provider: p.get('provider') ?? undefined, model: p.get('model') ?? undefined, topic: p.get('topic') ?? undefined,
  language: p.get('language') ?? undefined, market: p.get('market') ?? undefined,
});

/** A filter of the AI search reports: a select with "All", shown when there's something to pick. */
export function FilterSelect({ label, value, options, onChange }: { label: string; value: string | undefined; options: Array<{ value: string; label: string }>; onChange: (v: string | null) => void }) {
  const all = value && !options.some((o) => o.value === value) ? [...options, { value, label: value }] : options;
  if (!all.length) return null;
  return (
    <label className="flex items-center gap-1.5">{label}
      <select className="field !h-8 !w-auto !py-0 text-[12.5px]" value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">All</option>{all.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

// ---------------------------------------------------------------- model changes

const DAY = 86400e3;
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { month: 'short', day: 'numeric' });
export const modelChangeText = (c: AiModelChange) => (c.kind === 'added'
  ? `${c.model} first asked`
  : `${c.model} answers as ${c.to ?? 'another version'}${c.from ? `, before ${c.from}` : ''}`);
/** Model changes as dashed lines on a daily chart, at the day of the change. */
export const changeMarkers = (changes: AiModelChange[]): ChartMarker[] =>
  changes.map((c) => ({ t: Math.floor(Date.parse(c.at) / DAY) * DAY, label: `${day(c.at)}: ${modelChangeText(c)}` }));

/** The model changes under a chart: an answer can change because the model did. */
export function ModelChanges({ changes, className }: { changes: AiModelChange[]; className?: string }) {
  if (!changes.length) return null;
  return (
    <div className={cn('text-[11.5px] text-faint', className)}>
      <span className="text-muted">Model changes</span> (dashed lines): answers can change because the model did.
      <ul className="mt-1 space-y-0.5">
        {changes.map((c) => <li key={`${c.at}${c.provider}${c.model}${c.kind}`}><span className="tnum">{day(c.at)}</span> – {modelChangeText(c)}</li>)}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------- a question's fields

export function PromptFields({ v, set }: { v: AiPromptInput; set: (p: Partial<AiPromptInput>) => void }) {
  return (
    <div className="space-y-3">
      <Field label="Question" hint="Up to 500 characters. Sent to the providers as written.">
        <textarea className="field min-h-[5rem]" maxLength={500} value={v.text} autoFocus onChange={(e) => set({ text: e.target.value })}
          placeholder="Where can I buy handmade ceramic mugs online?" />
      </Field>
      <div className="grid gap-3 sm:grid-cols-[1fr_120px_120px]">
        <Field label="Topic (optional)" hint="Groups questions on the Visibility tab."><input className="field" maxLength={80} value={v.topic ?? ''} onChange={(e) => set({ topic: e.target.value })} placeholder="mugs" /></Field>
        <Field label="Language (optional)" hint="The question’s, e.g. sv."><input className="field" maxLength={20} value={v.language ?? ''} onChange={(e) => set({ language: e.target.value })} placeholder="en" /></Field>
        <Field label="Market (optional)" hint="Ask from this country."><input className="field uppercase" maxLength={2} value={v.market ?? ''} onChange={(e) => set({ market: e.target.value })} placeholder="SE" /></Field>
      </div>
    </div>
  );
}

export const cleanInput = (v: AiPromptInput): AiPromptInput => ({ text: v.text.trim(), topic: v.topic?.trim() || null, language: v.language?.trim() || null, market: v.market?.trim().toUpperCase() || null });
