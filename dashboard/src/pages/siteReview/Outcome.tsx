import { useState } from 'react';
import { ChevronDown, ChevronRight, Hourglass, Minus, TrendingDown, TrendingUp } from 'lucide-react';
import type { AiOutcomeMeasurement, AiOutcomeVisits, AiRate } from '../../api/contract';
import { cn, fmtDateTime, relTime } from '../../lib/format';

/**
 * The before/after measurement of an AI visibility finding's deployed change (SiteFindingOutcome.measurement, from
 * lib/aiSearch/outcomes.ts): the verdict, the numbers either side, and on request what else changed meanwhile.
 */

const VERDICT: Record<AiOutcomeMeasurement['verdict'], { text: string; icon: typeof TrendingUp; tone: string }> = {
  improved: { text: 'Improved after the deployment', icon: TrendingUp, tone: 'text-good' },
  regressed: { text: 'Worse after the deployment', icon: TrendingDown, tone: 'text-bad' },
  no_clear_change: { text: 'No clear change after the deployment', icon: Minus, tone: 'text-muted' },
  too_early: { text: 'Too early to say', icon: Hourglass, tone: 'text-faint' },
  too_few_answers: { text: 'Too few answers to say', icon: Minus, tone: 'text-faint' },
};

const pct = (r: AiRate) => (r.denominator ? `${Math.round((r.numerator / r.denominator) * 100)}%` : 'no answers');
const perDay = (n: number, days: number) => {
  const v = n / days;
  return v >= 10 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, '');
};

function what(m: AiOutcomeMeasurement, path: string): string {
  return m.metric === 'mentioned' ? 'named the brand' : m.metric === 'page' ? `cited ${path}` : 'cited or consulted the site';
}

function Visits({ v, page }: { v: { before: AiOutcomeVisits; after: AiOutcomeVisits }; page: string | null }) {
  const { before: b, after: a } = v;
  return (
    <li>
      Visits from AI assistants per day: {perDay(b.sessions, b.days)} before, {perDay(a.sessions, a.days)} after
      {page && b.pageSessions !== null && a.pageSessions !== null && <>; landing on {page}: {perDay(b.pageSessions, b.days)} before, {perDay(a.pageSessions, a.days)} after</>}
      {b.conversions !== null && a.conversions !== null && <>; converted: {b.conversions} before, {a.conversions} after</>}.
      {' '}All visits per day: {perDay(b.allSessions, b.days)} before, {perDay(a.allSessions, a.days)} after.
    </li>
  );
}

export function Measurement({ m, path }: { m: AiOutcomeMeasurement; path: string }) {
  const [open, setOpen] = useState(false);
  const v = VERDICT[m.verdict];
  const Icon = v.icon;
  const asked = m.scope === 'questions' ? `its ${m.target.questions === 1 ? 'question' : `${m.target.questions} questions`}` : `all ${m.target.questions} questions`;
  const mc = m.confounders.modelChanges;
  const q = m.confounders.questionEdits;
  const edits = q.added + q.removed + q.edited;
  const visits = m.visits?.before && m.visits.after ? { before: m.visits.before, after: m.visits.after } : null;
  return (
    <div className="space-y-1 text-[12px]">
      <p className="flex items-start gap-1.5" title={`Measured ${fmtDateTime(m.measuredAt)}`}>
        <Icon size={13} className={cn('mt-[1px] shrink-0', v.tone)} />
        <span>
          <span className={cn('font-medium', v.tone)}>{v.text}</span>
          <span className="text-muted">
            {m.verdict === 'too_early' ? `: ${m.days} ${m.days === 1 ? 'day' : 'days'} since the deployment, a verdict needs 14.` : '.'}
            {m.target.questions > 0 && m.verdict !== 'too_early' && <> In answers to {asked}, {pct(m.target.after)} {what(m, path)} in the {m.days} days after, {pct(m.target.before)} in the {m.days} days before ({m.target.after.numerator}/{m.target.after.denominator}, was {m.target.before.numerator}/{m.target.before.denominator}).</>}
            {m.control && m.verdict !== 'too_early' && <> Questions in other topics: {pct(m.control.before)} before, {pct(m.control.after)} after.</>}
            {!m.final && m.verdict !== 'too_early' && <> Measured again after each AI search run until both sides are 28 days.</>}
          </span>
        </span>
      </p>
      <button className="ml-[19px] inline-flex cursor-pointer items-center gap-1 text-accent hover:underline" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}{open ? 'Hide the details' : 'How this was measured'}
      </button>
      {open && (
        <ul className="ml-[19px] list-disc space-y-0.5 pl-4 leading-relaxed text-muted">
          <li>
            The {m.days} days before the deployment against the {m.days} after, over {m.scope === 'questions' ? 'the questions this finding is about' : 'every question, since the finding isn’t about particular ones'},
            counting only questions answered in both. Last measured {relTime(m.measuredAt)}.
          </li>
          <li>
            {m.control
              ? `Compared with ${m.control.questions} ${m.control.questions === 1 ? 'question' : 'questions'} in topics the change didn’t target, so a rise everywhere doesn’t count as the change’s.`
              : m.scope === 'questions' ? 'There are no questions in other topics to compare with.' : 'Without control questions: the change could affect every answer.'}
            {m.z !== null && ` The difference is ${Math.abs(m.z) >= 1.96 ? '' : 'not '}clear at 95% (z ${m.z}).`}
          </li>
          {mc.length > 0 && (
            <li>
              Models changed meanwhile, which can move answers too: {mc.slice(0, 4).map((c) => (c.kind === 'version' ? `${c.provider}/${c.model} ${c.from ?? '?'} → ${c.to ?? '?'} on ${c.at.slice(0, 10)}` : `${c.provider}/${c.model} first asked on ${c.at.slice(0, 10)}`)).join(', ')}
              {mc.length > 4 && ` and ${mc.length - 4} more`}.
            </li>
          )}
          {edits > 0 && <li>Questions changed meanwhile: {q.added} added, {q.removed} deleted, {q.edited} edited{q.target ? ` (${q.target} of this finding’s)` : ''}.</li>}
          {visits && <Visits v={visits} page={m.visits?.page ?? null} />}
          <li>Answers vary from run to run. This shows what changed after the deployment, not that the change caused it.</li>
        </ul>
      )}
    </div>
  );
}
