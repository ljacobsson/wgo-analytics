import { useState } from 'react';
import type { AiPromptInput, AiPromptSuggestion, AiSuggestionBatch } from '../../api/contract';
import { useAcceptAiSuggestion, useAiSuggestions, useRejectAiSuggestion, useStartAiSuggestions } from '../../api/hooks';
import { fmtNum, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { Button, Card, CardHeader, Dialog, Field, useToast } from '../../ui/kit';
import { cleanInput, languageName, marketName, PromptFields, usd } from './shared';

/**
 * Suggested questions on the Questions tab: owners ask the agents' model for questions based on the site, its search
 * queries and goals, then add, edit or reject each. Nothing is asked until a suggestion is added as a question.
 */

const SOURCE: Record<AiPromptSuggestion['evidence'][number]['source'], string> = { page: 'page', search_query: 'search query', goal: 'goal', settings: 'Setup' };
const DAY = 86400e3;

/** Owners: what a batch reads, sends and costs, and how many to ask for. */
export function SuggestDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { project } = useProject();
  const st = useAiSuggestions(project.id, true, open);
  const start = useStartAiSuggestions(project.id);
  const toast = useToast();
  const [count, setCount] = useState(10);
  const d = st.data;
  const go = () => start.mutate(count, {
    onSuccess: () => onClose(),
    onError: (e) => toast({ title: 'Couldn’t suggest questions', body: (e as Error).message, tone: 'bad' }),
  });
  const i = d?.inputs;
  return (
    <Dialog open={open} onClose={onClose} title="Suggest questions" width={560}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!d || start.isPending} onClick={go}>Suggest</Button></>}>
      <div className="space-y-3 text-[13px]">
        <p className="text-muted">
          {d?.model ?? 'The agents’ model'} reads what your site and its visitors show and suggests questions people could ask an AI assistant.
          Nothing is asked until you add a suggestion as a question.
        </p>
        <div className="rounded-lg border border-line px-3 py-2.5">
          <div className="text-[12px] font-medium text-muted">What it reads</div>
          {!i ? <p className="mt-1 text-[12.5px] text-faint">Counting…</p> : (
            <ul className="mt-1 space-y-0.5 text-[12.5px]">
              <li>{i.pages ? `${fmtNum(i.pages)} pages from the latest site crawl: titles, descriptions and main headings` : <span className="text-faint">No site crawl yet: crawl the site on the Site review page to include your pages</span>}</li>
              <li>{i.paths ? `${fmtNum(i.paths)} most viewed paths` : <span className="text-faint">No page views in the last 14 days</span>}</li>
              <li>{i.goals ? `${fmtNum(i.goals)} goal names` : <span className="text-faint">No goals</span>}</li>
              <li>{i.searchQueries ? `${fmtNum(i.searchQueries)} Search Console queries` : <span className="text-faint">No Search Console queries</span>}</li>
              <li>The brand, description, customers and competitors from Setup, and the {fmtNum(i.questions)} questions you ask now</li>
            </ul>
          )}
          <p className="mt-2 text-[11.5px] text-faint">Sent to the model as data, never visitor-level data. Paths and queries that look like they hold an email address or phone number are left out.</p>
        </div>
        <Field label="How many" hint={d?.estimateUsd != null ? `Up to about ${usd(d.estimateUsd)}, counted towards this project’s monthly cap.` : 'WGO has no price for this model, so the cost isn’t counted.'}>
          <select className="field !w-auto" value={count} onChange={(e) => setCount(Number(e.target.value))}>
            {[5, 10, 15, 20].map((n) => <option key={n} value={n}>{n} questions</option>)}
          </select>
        </Field>
      </div>
    </Dialog>
  );
}

/** The latest batch while it's being made, its open suggestions, or why it failed. */
export function SuggestionsCard({ owner, retry }: { owner: boolean; retry: () => void }) {
  const { project } = useProject();
  const st = useAiSuggestions(project.id);
  const b = st.data?.latest;
  if (!b) return null;
  if (b.status === 'queued' || b.status === 'running') {
    return (
      <Card className="flex flex-wrap items-center gap-3 px-4 py-3">
        <span className="relative flex h-2.5 w-2.5"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-60" /><span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-accent" /></span>
        <span className="text-[13px]"><span className="font-medium">Suggesting questions</span> <span className="text-muted">{b.model ?? 'The model'} is reading your site’s pages, search queries and goals. It takes a minute or two.</span></span>
      </Card>
    );
  }
  if (b.status === 'failed') {
    if (Date.now() - Date.parse(b.finishedAt ?? b.createdAt) > DAY) return null;
    return (
      <Card className="flex flex-wrap items-center gap-3 px-4 py-3 text-[13px]">
        <span className="mr-auto"><span className="font-medium text-bad">No questions were suggested.</span> <span className="text-muted">{b.error}</span></span>
        {owner && <Button size="sm" onClick={retry}>Try again</Button>}
      </Card>
    );
  }
  const open = b.suggestions.filter((s) => s.status === 'open');
  if (!open.length) return null;
  return (
    <Card>
      <CardHeader title="Suggested questions"
        sub={`By ${b.model ?? 'the agents’ model'} ${relTime(b.createdAt)}, from your site, its search queries and goals. Nothing is asked until you add one.`} />
      <div>{open.map((s) => <Suggestion key={s.id} batch={b} s={s} owner={owner} />)}</div>
      <p className="px-4 py-2.5 text-[11.5px] text-faint">
        {[
          b.dropped ? `${fmtNum(b.dropped)} more left out: no evidence for them in what the model read, already asked, or holding personal data` : null,
          b.costUsd != null ? `cost ${usd(b.costUsd)} (${fmtNum((b.inputTokens ?? 0) + (b.outputTokens ?? 0))} tokens)` : null,
        ].filter(Boolean).join(' · ')}
      </p>
    </Card>
  );
}

function Suggestion({ batch, s, owner }: { batch: AiSuggestionBatch; s: AiPromptSuggestion; owner: boolean }) {
  const { project } = useProject();
  const accept = useAcceptAiSuggestion(project.id);
  const reject = useRejectAiSuggestion(project.id);
  const toast = useToast();
  const [edit, setEdit] = useState<AiPromptInput | null>(null);
  const busy = accept.isPending || reject.isPending;
  const add = (input?: AiPromptInput) => accept.mutate({ batchId: batch.id, suggestionId: s.id, edit: input }, {
    onSuccess: () => { setEdit(null); toast({ title: 'Question added', body: 'It’s asked from the next run.', tone: 'good' }); },
    onError: (e) => toast({ title: 'Couldn’t add the question', body: (e as Error).message, tone: 'bad' }),
  });
  const drop = () => reject.mutate({ batchId: batch.id, suggestionId: s.id }, {
    onError: (e) => toast({ title: 'Couldn’t reject the suggestion', body: (e as Error).message, tone: 'bad' }),
  });
  const meta = [s.topic && `Topic: ${s.topic}`, s.language && languageName(s.language), s.market && `asked from ${marketName(s.market)}`].filter(Boolean).join(' · ');
  return (
    <div className="flex flex-wrap items-start gap-3 border-t border-line/60 px-4 py-3">
      <div className="min-w-[260px] flex-1 space-y-1">
        <p className="text-[13.5px] font-medium leading-snug">{s.text}</p>
        {meta && <p className="text-[11.5px] text-faint">{meta}</p>}
        <p className="text-[12.5px] text-muted">{s.rationale}</p>
        <p className="text-[11.5px] text-faint">Based on {s.evidence.map((e) => `${SOURCE[e.source]} “${e.quote}”`).join(', ')}</p>
      </div>
      {owner && (
        <span className="flex shrink-0 gap-2">
          <Button size="sm" variant="primary" disabled={busy} onClick={() => add()}>Add</Button>
          <Button size="sm" disabled={busy} onClick={() => setEdit({ text: s.text, topic: s.topic ?? '', language: s.language ?? '', market: s.market ?? '' })}>Edit</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={drop}>Reject</Button>
        </span>
      )}
      <Dialog open={!!edit} onClose={() => setEdit(null)} title="Add the suggested question" width={560}
        footer={<><Button variant="ghost" onClick={() => setEdit(null)}>Cancel</Button><Button variant="primary" disabled={!edit?.text.trim() || busy} onClick={() => edit && add(cleanInput(edit))}>Add</Button></>}>
        {edit && <PromptFields v={edit} set={(p) => setEdit((x) => x && { ...x, ...p })} />}
      </Dialog>
    </div>
  );
}
