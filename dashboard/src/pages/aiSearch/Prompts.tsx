import { type ReactNode, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, MessageSquarePlus, Play, Sparkles, Trash2 } from 'lucide-react';
import type { AiPrompt, AiPromptInput, AiResponse, AiSearchRun, AiSearchSettings, AiVisibility } from '../../api/contract';
import {
  useAiEstimate, useAiPrompts, useAiResponses, useAiRun, useAiRuns, useAiSearchSettings, useAiVisibility, useCancelAiRun, useCreateAiPrompt,
  useDeleteAiPrompt, useSaveAiSearchSettings, useStartAiRun, useUpdateAiPrompt,
} from '../../api/hooks';
import { cn, fmtDateTime, fmtNum, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { useRoute, useSetParams } from '../../lib/router';
import { useTime } from '../../lib/time';
import { Button, Card, CardHeader, Dialog, Drawer, EmptyState, ErrorState, Skeleton, Switch, useToast } from '../../ui/kit';
import { useSentinel } from '../../ui/useSentinel';
import { SuggestDialog, SuggestionsCard } from './Suggestions';
import { AnswerReading, AnswerText, cleanInput, EXEC_STATUS, FactsLine, FilterSelect, isLiveRun, languageName, marketName, PromptFields, RateCell, reportFilters, RUN_STATUS, RUN_TRIGGER, usd } from './shared';

/**
 * The questions a project asks AI assistants (members see them, owners change them), Run now, the answers to each
 * question, and recent runs.
 */

const DAY = 86400e3;

export function Prompts() {
  const { project } = useProject(); const { range } = useTime();
  const route = useRoute(); const set = useSetParams();
  const owner = project.role === 'owner';
  const settings = useAiSearchSettings(project.id);
  const prompts = useAiPrompts(project.id);
  const runs = useAiRuns(project.id);
  // the questions' own filters (the Visibility tab's model and provider don't apply to a question)
  const { topic, language, market } = reportFilters(route.params);
  const vis = useAiVisibility(project.id, range, { topic, language, market });
  const [adding, setAdding] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [running, setRunning] = useState<string[] | null | false>(false); // false: closed; null: every enabled question
  const openId = route.params.get('prompt');
  const runId = route.params.get('run');

  if (prompts.isError) return <ErrorState error={prompts.error} retry={() => prompts.refetch()} />;
  if (!prompts.data || !settings.data) return <div className="space-y-4"><Skeleton className="h-16" /><Skeleton className="h-80" /></div>;
  const s = settings.data;
  const live = runs.data?.find((r) => isLiveRun(r.status)) ?? null;
  const open = prompts.data.find((p) => p.id === openId) ?? null;
  const enabledCount = prompts.data.filter((p) => p.enabled).length;
  const canRun = owner && s.enabled && s.installEnabled && !live && enabledCount > 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="mr-auto text-[12.5px] text-muted">
          {fmtNum(prompts.data.length)} {prompts.data.length === 1 ? 'question' : 'questions'}, asked as written of each model in Setup.
          {' '}Write them the way a customer would ask; they’re sent to the providers as they are, so no personal data.
        </p>
        {owner && (
          <span className="flex gap-2">
            <Button onClick={() => setSuggesting(true)} disabled={!s.installEnabled || !s.brand || prompts.data.length >= 50}
              title={!s.brand ? 'Name the brand in Setup first' : undefined}><Sparkles size={14} />Suggest questions</Button>
            <Button onClick={() => setAdding(true)} disabled={prompts.data.length >= 50}><MessageSquarePlus size={14} />Add a question</Button>
            <Button variant="primary" disabled={!canRun} onClick={() => setRunning(null)}
              title={!s.enabled ? 'Turn monitoring on first' : live ? 'A run is going' : !enabledCount ? 'Add a question first' : undefined}>
              <Play size={14} />Run now
            </Button>
          </span>
        )}
      </div>

      {!s.enabled && <MonitoringOff s={s} owner={owner} setup={() => set({ tab: 'setup' })} />}
      {live && <LiveRun run={live} owner={owner} open={() => set({ run: live.id })} />}
      <SuggestionsCard owner={owner} retry={() => setSuggesting(true)} />

      {prompts.data.length === 0 ? (
        <Card>
          <EmptyState icon={<MessageSquarePlus size={22} />} title="No questions yet"
            action={owner && (
              <span className="flex gap-2">
                <Button variant="primary" onClick={() => setAdding(true)}>Add a question</Button>
                {s.installEnabled && s.brand && <Button onClick={() => setSuggesting(true)}><Sparkles size={14} />Suggest questions</Button>}
              </span>
            )}>
            Add the questions people ask AI assistants when they could find you: “best handmade mugs online”, “where to buy a vase in Stockholm”. Or have
            the agents’ model suggest some from your site, its search queries and goals.
          </EmptyState>
        </Card>
      ) : (
        <PromptTable vis={vis.data} owner={owner} open={(id) => set({ prompt: id })}
          prompts={prompts.data.filter((p) => (!topic || p.topic === topic) && (!language || p.language === language) && (!market || p.market === market))}
          filters={<PromptFilters prompts={prompts.data} f={{ topic, language, market }} set={set} />} />
      )}

      <RecentRuns runs={runs.data ?? []} open={(id) => set({ run: id })} />

      <AddPrompt open={adding} onClose={() => setAdding(false)} />
      {owner && <SuggestDialog open={suggesting} onClose={() => setSuggesting(false)} />}
      <RunDialog promptIds={running === false ? null : running} open={running !== false} onClose={() => setRunning(false)} prompts={prompts.data} settings={s} />
      <PromptDrawer prompt={open} owner={owner} canRun={canRun} onClose={() => set({ prompt: null })} ask={(id) => setRunning([id])} />
      <RunDrawer id={runId} owner={owner} onClose={() => set({ run: null })} />
    </div>
  );
}

/** Monitoring is off: owners turn it on here once Setup has what a run needs (a brand and a model to ask). */
function MonitoringOff({ s, owner, setup }: { s: AiSearchSettings; owner: boolean; setup: () => void }) {
  const { project } = useProject();
  const save = useSaveAiSearchSettings(project.id);
  const toast = useToast();
  const missing = !s.brand ? 'name the brand' : !s.providers.some((p) => p.enabled) ? 'pick a model to ask' : null;
  const turnOn = () => save.mutate({ enabled: true }, {
    onSuccess: () => toast({ title: 'Monitoring is on', body: 'Questions are asked on the schedule in Setup, or now with Run now.', tone: 'good' }),
    onError: (er) => toast({ title: 'Couldn’t turn monitoring on', body: (er as Error).message, tone: 'bad' }),
  });
  const setupLink = (label: string) => <button className="text-accent hover:underline cursor-pointer" onClick={setup}>{label}</button>;
  return (
    <Card className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-[12.5px] text-muted">
      <span className="mr-auto">
        Monitoring is off for this project, so nothing is asked.
        {!owner ? ' A project owner turns it on.'
          : !s.installEnabled ? ' AI search is off for this WGO: an admin turns it on.'
            : missing ? <> To turn it on, {missing} in {setupLink('Setup')}.</>
              : ' Turn it on to ask the questions now and on the schedule.'}
      </span>
      {owner && s.installEnabled && !missing && (
        <Switch checked={false} onChange={() => !save.isPending && turnOn()} label={<span className="text-[12.5px] text-fg">Monitoring off</span>} />
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- the questions

const COLS = 'grid-cols-[minmax(260px,3fr)_minmax(90px,0.8fr)_repeat(3,minmax(78px,0.6fr))_64px]';

function PromptFilters({ prompts, f, set }: { prompts: AiPrompt[]; f: { topic?: string; language?: string; market?: string }; set: (p: Record<string, string | null>) => void }) {
  const values = (k: 'topic' | 'language' | 'market') => [...new Set(prompts.map((p) => p[k]).filter((v): v is string => !!v))].sort();
  return (
    <span className="flex flex-wrap items-center gap-2 text-[12px] font-normal text-muted">
      <FilterSelect label="Topic" value={f.topic} options={values('topic').map((t) => ({ value: t, label: t }))} onChange={(v) => set({ topic: v })} />
      <FilterSelect label="Language" value={f.language} options={values('language').map((l) => ({ value: l, label: languageName(l) }))} onChange={(v) => set({ language: v })} />
      <FilterSelect label="Market" value={f.market} options={values('market').map((m) => ({ value: m, label: marketName(m) }))} onChange={(v) => set({ market: v })} />
    </span>
  );
}

function PromptTable({ prompts, vis, owner, open, filters }: { prompts: AiPrompt[]; vis: AiVisibility | undefined; owner: boolean; open: (id: string) => void; filters: ReactNode }) {
  const { project } = useProject();
  const update = useUpdateAiPrompt(project.id);
  const toast = useToast();
  const stats = new Map((vis?.byPrompt ?? []).map((p) => [p.promptId, p]));
  const flip = (p: AiPrompt, enabled: boolean) => update.mutate({ id: p.id, input: { enabled } }, {
    onError: (er) => toast({ title: 'Couldn’t change the question', body: (er as Error).message, tone: 'bad' }),
  });
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="Questions" sub="Answers in the time range: how many there were, and the share that mention the brand and cite your site." right={filters} />
      <div className="min-w-[760px]">
        <div className={`grid ${COLS} gap-4 border-b border-line px-4 py-2 text-[11.5px] font-medium text-faint`}>
          <span>Question</span><span>Topic</span><span className="text-right">Answers</span><span className="text-right">Mentioned</span><span className="text-right">Cited</span><span className="text-right">Asked</span>
        </div>
        {prompts.map((p) => {
          const m = stats.get(p.id);
          return (
            <div key={p.id} onClick={() => open(p.id)} className={cn(`grid ${COLS} cursor-pointer items-center gap-4 border-b border-line/60 px-4 py-2.5 text-[13px] last:border-b-0 hover:bg-[var(--hl)]`, !p.enabled && 'text-muted')}>
              <span className="min-w-0">
                <span className="line-clamp-2">{p.text}</span>
                {(p.language || p.market) && <span className="text-[11.5px] text-faint">{[p.language && languageName(p.language), p.market && `asked from ${marketName(p.market)}`].filter(Boolean).join(' · ')}</span>}
              </span>
              <span className="truncate text-muted">{p.topic ?? <span className="text-faint">–</span>}</span>
              <span className="text-right tnum text-muted">{fmtNum(m?.responses ?? 0)}</span>
              {m ? <RateCell r={m.mentioned} /> : <span className="text-right text-faint">–</span>}
              {m ? <RateCell r={m.cited} /> : <span className="text-right text-faint">–</span>}
              <span className="flex justify-end" onClick={(e) => e.stopPropagation()}>
                {owner ? <Switch checked={p.enabled} onChange={(v) => flip(p, v)} /> : <span className="text-[12px] text-faint">{p.enabled ? 'yes' : 'paused'}</span>}
              </span>
            </div>
          );
        })}
        {!prompts.length && <p className="px-4 py-6 text-center text-[12.5px] text-faint">No question matches these filters.</p>}
      </div>
    </Card>
  );
}

function AddPrompt({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { project } = useProject();
  const create = useCreateAiPrompt(project.id);
  const toast = useToast();
  const [v, setV] = useState<AiPromptInput>({ text: '', topic: '', language: '', market: '' });
  const close = () => { setV({ text: '', topic: '', language: '', market: '' }); onClose(); };
  const submit = () => create.mutate(cleanInput(v), {
    onSuccess: () => { toast({ title: 'Question added', tone: 'good' }); close(); },
    onError: (er) => toast({ title: 'Couldn’t add the question', body: (er as Error).message, tone: 'bad' }),
  });
  return (
    <Dialog open={open} onClose={close} title="Add a question" width={560}
      footer={<><Button variant="ghost" onClick={close}>Cancel</Button><Button variant="primary" disabled={!v.text.trim() || create.isPending} onClick={submit}>Add</Button></>}>
      <PromptFields v={v} set={(p) => setV((x) => ({ ...x, ...p }))} />
    </Dialog>
  );
}

// ---------------------------------------------------------------- one question

function PromptDrawer({ prompt, owner, canRun, onClose, ask }: { prompt: AiPrompt | null; owner: boolean; canRun: boolean; onClose: () => void; ask: (id: string) => void }) {
  const { project } = useProject();
  const update = useUpdateAiPrompt(project.id);
  const del = useDeleteAiPrompt(project.id);
  const toast = useToast();
  const [edit, setEdit] = useState<AiPromptInput | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const close = () => { setEdit(null); setConfirmDelete(false); onClose(); };
  const save = () => edit && prompt && update.mutate({ id: prompt.id, input: cleanInput(edit) }, {
    onSuccess: () => { setEdit(null); toast({ title: 'Question saved', body: 'New answers are to the new wording; earlier ones keep theirs.', tone: 'good' }); },
    onError: (er) => toast({ title: 'Couldn’t save the question', body: (er as Error).message, tone: 'bad' }),
  });
  const remove = () => prompt && del.mutate(prompt.id, {
    onSuccess: () => { toast({ title: 'Question deleted', body: 'Its answers stay in the reports.', tone: 'good' }); close(); },
    onError: (er) => toast({ title: 'Couldn’t delete the question', body: (er as Error).message, tone: 'bad' }),
  });
  return (
    <Drawer open={!!prompt} onClose={close} title="Question" width={760}>
      {prompt && (
        <div className="space-y-4 p-5">
          {edit ? (
            <div className="space-y-3">
              <PromptFields v={edit} set={(p) => setEdit((x) => x && { ...x, ...p })} />
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setEdit(null)}>Cancel</Button>
                <Button variant="primary" disabled={!edit.text.trim() || update.isPending} onClick={save}>Save</Button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-[15px] font-medium leading-snug">{prompt.text}</p>
              <p className="text-[12px] text-faint">
                {[prompt.source === 'suggested' && 'Suggested', prompt.topic && `Topic: ${prompt.topic}`, prompt.language && languageName(prompt.language), prompt.market && `asked from ${marketName(prompt.market)}`, prompt.enabled ? 'asked every run' : 'paused', `added by ${prompt.createdBy ?? 'someone'} ${relTime(prompt.createdAt)}`].filter(Boolean).join(' · ')}
              </p>
              {prompt.rationale && <p className="text-[12.5px] text-muted">Why it was suggested: {prompt.rationale}</p>}
              {owner && (
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button size="sm" variant="primary" disabled={!canRun} onClick={() => ask(prompt.id)}><Play size={13} />Ask now</Button>
                  <Button size="sm" onClick={() => setEdit({ text: prompt.text, topic: prompt.topic ?? '', language: prompt.language ?? '', market: prompt.market ?? '' })}>Edit</Button>
                  {confirmDelete
                    ? <><Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>Keep</Button><Button size="sm" variant="danger" disabled={del.isPending} onClick={remove}>Delete the question</Button></>
                    : <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)}><Trash2 size={13} />Delete</Button>}
                </div>
              )}
            </div>
          )}
          <Answers promptId={prompt.id} />
        </div>
      )}
    </Drawer>
  );
}

/** The question's answers over the last 90 days, newest first. */
function Answers({ promptId }: { promptId: string }) {
  const { project } = useProject();
  // up to now (no end), so a run's answers show as they come in
  const range = useMemo(() => { const to = Math.floor(Date.now() / 60e3) * 60e3; return { from: new Date(to - 90 * DAY).toISOString(), to: new Date(to).toISOString(), preset: '30d' as const }; }, []);
  const q = useAiResponses(project.id, range, { promptId });
  const list = q.data?.pages.flat() ?? [];
  const more = useSentinel(() => { if (q.hasNextPage && !q.isFetchingNextPage) void q.fetchNextPage(); }, !!q.hasNextPage);
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <Skeleton className="h-40" />;
  return (
    <div className="space-y-2">
      <h3 className="text-[13px] font-semibold">Answers in the last 90 days</h3>
      {list.length === 0 ? <p className="text-[12.5px] text-faint">Not asked yet.</p> : list.map((a, i) => <Answer key={a.id} a={a} open={i === 0} />)}
      <div ref={more} />
      {q.isFetchingNextPage && <Skeleton className="h-16" />}
    </div>
  );
}

/** One answer, folded to its model, time and facts until opened. */
export function Answer({ a, open: initial }: { a: AiResponse; open: boolean }) {
  const [open, setOpen] = useState(initial);
  const own = a.citations.filter((c) => c.own);
  return (
    <div className="rounded-xl border border-line">
      <button className="flex w-full items-start gap-2 px-3 py-2.5 text-left cursor-pointer" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown size={15} className="mt-0.5 shrink-0 text-faint" /> : <ChevronRight size={15} className="mt-0.5 shrink-0 text-faint" />}
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2 text-[12.5px]">
            <span className="font-mono text-[12px]">{a.model}</span>
            <span className="text-faint">{fmtDateTime(a.at)}</span>
          </span>
          <FactsLine a={a} className="block text-[12.5px]" />
        </span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-line px-4 py-3">
          {a.text ? <AnswerText text={a.text} /> : <p className="text-[12.5px] text-faint">{a.status === 'failed' ? 'The provider didn’t answer.' : 'No text.'}</p>}
          <AnswerReading a={a} />
          {a.citations.length > 0 && (
            <div>
              <div className="mb-1 text-[11.5px] font-medium text-muted">Sources ({a.citations.length}{own.length ? `, ${own.length} yours` : ''})</div>
              <ol className="space-y-0.5 text-[12px]">
                {a.citations.map((c) => (
                  <li key={c.position} className="flex gap-2">
                    <span className="w-5 shrink-0 text-right tnum text-faint">{c.position}.</span>
                    <a className={cn('min-w-0 truncate hover:underline', c.own ? 'font-medium text-accent' : 'text-muted')} href={c.url} target="_blank" rel="nofollow noopener noreferrer ugc" title={c.url}>{c.title || c.url}</a>
                    <span className="shrink-0 text-faint">{[c.own && 'yours', c.competitorId && 'competitor', !c.inline && 'consulted only'].filter(Boolean).join(', ')}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
          <p className="text-[11.5px] text-faint">
            {[a.modelVersion && `Model version ${a.modelVersion}`, a.searchCalls != null && `${a.searchCalls} web ${a.searchCalls === 1 ? 'search' : 'searches'}`, a.costUsd != null && `about ${usd(a.costUsd)}`,
              a.facts && 'mentions, citations and places found by matching the brand’s names and domains in the text'].filter(Boolean).join(' · ')}.
            {' '}The answer is the provider’s text, shown as it came.
          </p>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- runs

function RunDialog({ open, onClose, promptIds, prompts, settings }: { open: boolean; onClose: () => void; promptIds: string[] | null; prompts: AiPrompt[]; settings: AiSearchSettings }) {
  const { project } = useProject();
  const est = useAiEstimate(project.id, promptIds, open);
  const start = useStartAiRun(project.id);
  const set = useSetParams();
  const toast = useToast();
  const one = promptIds?.length === 1 ? prompts.find((p) => p.id === promptIds[0]) : null;
  const go = () => start.mutate(promptIds, {
    onSuccess: (r) => { onClose(); set({ prompt: null }); toast({ title: 'Asking now', body: `${fmtNum(r.counts.total)} questions are queued. Answers show here as they come in.`, tone: 'good' }); },
    onError: (er) => toast({ title: 'Couldn’t start the run', body: (er as Error).message, tone: 'bad' }),
  });
  const e = est.data;
  return (
    <Dialog open={open} onClose={onClose} title={one ? 'Ask this question now' : 'Run every question now'} width={520}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!e?.questions || start.isPending} onClick={go}>Ask {e ? fmtNum(e.questions) : ''}</Button></>}>
      {est.isError ? <ErrorState error={est.error} /> : !e ? <Skeleton className="h-24" /> : (
        <div className="space-y-3 text-[12.5px] text-muted">
          {one && <p className="text-fg">{one.text}</p>}
          <p>
            {fmtNum(e.questions)} {e.questions === 1 ? 'question' : 'questions'}: {e.byModel.map((m) => `${fmtNum(m.questions)} to ${m.model}`).join(', ')}.
            {e.questions === 0 && ' Pick a model in Setup and enable a question first.'}
          </p>
          <p>
            At most <span className="text-fg">{e.maxUsd == null ? `${fmtNum(e.byModel.reduce((a, m) => a + m.maxTokens, 0))} tokens` : usd(e.maxUsd)}</span>, if every answer used the most it may;
            {' '}usually far less. It counts against the providers’ budgets{settings.projectCapUsd != null ? ` and this project’s ${usd(settings.projectCapUsd)} cap` : ''}.
          </p>
        </div>
      )}
    </Dialog>
  );
}

function LiveRun({ run, owner, open }: { run: AiSearchRun; owner: boolean; open: () => void }) {
  const { project } = useProject();
  const cancel = useCancelAiRun(project.id);
  const c = run.counts;
  const finished = c.done + c.failed + c.skipped_budget + c.cancelled;
  return (
    <Card className="flex flex-wrap items-center gap-3 px-4 py-3">
      <span className="relative flex h-2.5 w-2.5"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-60" /><span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-accent" /></span>
      <span className="text-[13px]"><span className="font-medium">{RUN_STATUS[run.status]}</span> <span className="text-muted">{fmtNum(finished)} of {fmtNum(c.total)} questions{c.failed ? `, ${c.failed} failed` : ''}</span></span>
      <div className="h-1.5 min-w-[120px] flex-1 overflow-hidden rounded-full bg-[var(--hl)]"><div className="h-full bg-accent transition-all" style={{ width: `${(finished / Math.max(1, c.total)) * 100}%` }} /></div>
      <Button size="sm" variant="ghost" onClick={open}>Details</Button>
      {owner && <Button size="sm" variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate(run.id)}>Cancel</Button>}
    </Card>
  );
}

const RUN_COLS = 'grid-cols-[minmax(150px,1.2fr)_minmax(110px,1fr)_minmax(140px,1.2fr)_repeat(2,minmax(70px,0.6fr))]';

function RecentRuns({ runs, open }: { runs: AiSearchRun[]; open: (id: string) => void }) {
  if (!runs.length) return null;
  return (
    <Card className="overflow-x-auto">
      <CardHeader title="Recent runs" sub="Costs are WGO’s estimates from the providers’ prices." />
      <div className="min-w-[620px]">
        <div className={`grid ${RUN_COLS} gap-4 border-b border-line px-4 py-2 text-[11.5px] font-medium text-faint`}>
          <span>Started</span><span>How</span><span>Result</span><span className="text-right">Questions</span><span className="text-right">Cost</span>
        </div>
        {runs.slice(0, 10).map((r) => (
          <div key={r.id} onClick={() => open(r.id)} className={`grid ${RUN_COLS} cursor-pointer items-center gap-4 border-b border-line/60 px-4 py-2 text-[12.5px] last:border-b-0 hover:bg-[var(--hl)]`}>
            <span title={fmtDateTime(r.createdAt)}>{relTime(r.createdAt)}</span>
            <span className="text-muted">{RUN_TRIGGER[r.trigger]}{r.requestedBy ? ` by ${r.requestedBy}` : ''}</span>
            <span className={cn(r.status === 'failed' ? 'text-bad' : r.status === 'partial' ? 'text-warn' : 'text-muted')}>{RUN_STATUS[r.status]}{r.counts.failed ? ` (${r.counts.failed} failed)` : ''}</span>
            <span className="text-right tnum text-muted">{fmtNum(r.counts.total)}</span>
            <span className="text-right tnum">{usd(r.costUsd)}</span>
          </div>
        ))}
      </div>
    </Card>
  );
}

function RunDrawer({ id, owner, onClose }: { id: string | null; owner: boolean; onClose: () => void }) {
  const { project } = useProject();
  const run = useAiRun(project.id, id);
  const cancel = useCancelAiRun(project.id);
  const r = run.data;
  return (
    <Drawer open={!!id} onClose={onClose} title="Run" width={720}>
      {run.isError ? <div className="p-5"><ErrorState error={run.error} /></div> : !r ? <div className="p-5"><Skeleton className="h-64" /></div> : (
        <div className="space-y-4 p-5">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[12.5px]">
            <span className="text-[14px] font-medium">{RUN_STATUS[r.status]}</span>
            <span className="text-muted">started {fmtDateTime(r.createdAt)} ({RUN_TRIGGER[r.trigger]}{r.requestedBy ? ` by ${r.requestedBy}` : ''})</span>
            <span className="text-muted">{usd(r.costUsd)}</span>
            {owner && isLiveRun(r.status) && <Button size="sm" variant="ghost" className="ml-auto" disabled={cancel.isPending} onClick={() => cancel.mutate(r.id)}>Cancel</Button>}
          </div>
          <div className="divide-y divide-line/60 rounded-xl border border-line">
            {r.executions.map((e) => (
              <div key={e.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 px-3 py-2 text-[12.5px]">
                <span className="min-w-0 truncate">{e.prompt ?? <span className="text-faint">deleted question</span>}</span>
                <span className={cn('text-right', e.status === 'failed' || e.status === 'skipped_budget' ? 'text-bad' : e.status === 'done' ? 'text-muted' : 'text-fg')}>{EXEC_STATUS[e.status]}</span>
                <span className="font-mono text-[11.5px] text-faint">{e.model}</span>
                <span className="text-right text-[11.5px] text-faint">{e.status === 'done' ? usd(e.costUsd) : e.attempts > 1 ? `${e.attempts} tries` : ''}</span>
                {e.error && <span className="col-span-2 text-[11.5px] text-bad">{e.error}</span>}
              </div>
            ))}
          </div>
        </div>
      )}
    </Drawer>
  );
}
