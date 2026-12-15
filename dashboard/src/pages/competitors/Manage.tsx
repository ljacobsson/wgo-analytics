import { useState } from 'react';
import { AlertTriangle, Loader2, Plus, Sparkles, X } from 'lucide-react';
import type { Competitor, CompetitorWatchState } from '../../api/contract';
import { useAddCompetitor, useDecideCompetitorSuggestion, useRemoveCompetitor, useSuggestCompetitors, useUpdateCompetitor } from '../../api/competitors';
import { fmtNum, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { Button, Card, CardHeader, Dialog, Field, useToast } from '../../ui/kit';
import { hostOf, SOURCE, usd } from './shared';

/** The watched competitors, adding one by hand, and suggested ones. */
export function Manage({ state, onCompetitor, prefill }: { state: CompetitorWatchState; onCompetitor: (id: string) => void; prefill?: string }) {
  const owner = state.canManage;
  const full = state.competitors.length >= 10;
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="Watched competitors"
          sub={`${state.competitors.length} of 10. AI search’s competitors with a website are watched here too; removing one here only stops watching it.`} />
        {state.competitors.length > 0 && (
          <div className="divide-y divide-line/60 border-t border-line">
            {state.competitors.map((c) => <Row key={c.id} c={c} owner={owner} onOpen={() => onCompetitor(c.id)} />)}
          </div>
        )}
        {owner && !full && <AddForm key={prefill} prefill={prefill} />}
        {state.aiSearchWithoutSite.length > 0 && (
          <p className="border-t border-line px-4 py-2.5 text-[12px] text-muted">
            AI search also compares you with {state.aiSearchWithoutSite.map((x) => x.name).join(', ')}, but has no website for {state.aiSearchWithoutSite.length === 1 ? 'it' : 'them'}. Add {state.aiSearchWithoutSite.length === 1 ? 'it' : 'them'} above with a website to watch {state.aiSearchWithoutSite.length === 1 ? 'it' : 'them'}.
          </p>
        )}
      </Card>
      <Suggestions state={state} />
    </div>
  );
}

function Row({ c, owner, onOpen }: { c: Competitor; owner: boolean; onOpen: () => void }) {
  const { project } = useProject();
  const remove = useRemoveCompetitor(project.id);
  const toast = useToast();
  const [edit, setEdit] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const last = c.lastCheck;
  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3">
      <div className="min-w-[220px] flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <button className="text-[13.5px] font-medium hover:text-accent cursor-pointer" onClick={onOpen}>{c.name}</button>
          <a className="text-[12px] text-faint hover:text-accent" href={c.origin} target="_blank" rel="noreferrer noopener">{hostOf(c.origin)}</a>
          <span className="text-[11.5px] text-faint">{SOURCE[c.source]}</span>
        </div>
        {c.summary && <p className="mt-0.5 line-clamp-2 text-[12.5px] text-muted">{c.summary}</p>}
        {(c.focus || c.paths.length > 0) && (
          <p className="mt-0.5 text-[11.5px] text-faint">{[c.focus && `Watching most: ${c.focus}`, c.paths.length && `always reads ${c.paths.join(', ')}`].filter(Boolean).join(' · ')}</p>
        )}
      </div>
      <div className="text-right text-[12px] text-muted">
        <div>{c.items ? `${fmtNum(c.items)} things kept` : 'Not checked yet'}</div>
        {last && <div className="text-faint">{last.status === 'failed' ? 'last check failed' : `checked ${relTime(last.at)}`}</div>}
      </div>
      {owner && (
        <div className="flex gap-1.5">
          <Button size="sm" variant="ghost" onClick={() => setEdit(true)}>Edit</Button>
          <Button size="sm" variant="ghost" aria-label={`Stop watching ${c.name}`} onClick={() => setConfirm(true)}><X size={13} /></Button>
        </div>
      )}
      {edit && <EditDialog c={c} onClose={() => setEdit(false)} />}
      <Dialog open={confirm} onClose={() => setConfirm(false)} title={`Stop watching ${c.name}?`}
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="primary" disabled={remove.isPending} onClick={() => remove.mutate(c.id, {
            onSuccess: () => setConfirm(false),
            onError: (e) => toast({ title: 'Couldn’t remove it', body: (e as Error).message, tone: 'bad' }),
          })}>Stop watching</Button></>}>
        <p className="text-[13px] text-muted">
          Their site isn’t read any more. Earlier reports keep what was found{c.source === 'ai_search' ? ', and AI search still compares you with them' : ''}. Adding the same website again later picks up where it left off.
        </p>
      </Dialog>
    </div>
  );
}

function AddForm({ prefill }: { prefill?: string }) {
  const { project } = useProject();
  const add = useAddCompetitor(project.id);
  const [name, setName] = useState(prefill ?? '');
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const submit = () => {
    setError('');
    add.mutate({ name: name.trim(), url: url.trim() }, { onSuccess: () => { setName(''); setUrl(''); }, onError: (e) => setError((e as Error).message) });
  };
  return (
    <form className="flex flex-wrap items-end gap-2 border-t border-line px-4 py-3" onSubmit={(e) => { e.preventDefault(); if (name.trim() && url.trim()) submit(); }}>
      <Field label="Name"><input className="field !w-48" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Acme" /></Field>
      <Field label="Website"><input className="field !w-64" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="www.example.com" inputMode="url" /></Field>
      <Button type="submit" disabled={!name.trim() || !url.trim() || add.isPending}><Plus size={13} />Watch</Button>
      {error && <p className="basis-full text-[12px] text-bad">{error}</p>}
    </form>
  );
}

function EditDialog({ c, onClose }: { c: Competitor; onClose: () => void }) {
  const { project } = useProject();
  const update = useUpdateCompetitor(project.id);
  const [name, setName] = useState(c.name);
  const [focus, setFocus] = useState(c.focus ?? '');
  const [paths, setPaths] = useState(c.paths.join('\n'));
  const [error, setError] = useState('');
  const save = () => {
    setError('');
    update.mutate({ id: c.id, name: name.trim(), focus: focus.trim() || null, paths: paths.split('\n').map((p) => p.trim()).filter(Boolean) }, {
      onSuccess: onClose, onError: (e) => setError((e as Error).message),
    });
  };
  return (
    <Dialog open onClose={onClose} title={`Edit ${c.name}`} width={520}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!name.trim() || update.isPending} onClick={save}>Save</Button></>}>
      <div className="space-y-3">
        <Field label="Name"><input className="field" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="What to watch most" hint="Told to the model with every check, e.g. “their pricing and plans” or “anything about AI features”.">
          <input className="field" value={focus} maxLength={300} onChange={(e) => setFocus(e.target.value)} placeholder="Optional" />
        </Field>
        <Field label="Pages to always read" hint={`One path per line, besides the ones WGO picks (home, pricing, features, integrations, customers, news). On ${hostOf(c.origin)}.`}>
          <textarea className="field min-h-[84px] font-mono text-[12px]" value={paths} onChange={(e) => setPaths(e.target.value)} placeholder={'/pricing/enterprise\n/changelog'} />
        </Field>
        {error && <p className="text-[12px] text-bad">{error}</p>}
      </div>
    </Dialog>
  );
}

/** Asking for suggestions, and the latest batch's open ones. */
function Suggestions({ state }: { state: CompetitorWatchState }) {
  const { project } = useProject();
  const start = useSuggestCompetitors(project.id);
  const decide = useDecideCompetitorSuggestion(project.id);
  const toast = useToast();
  const b = state.suggestions;
  const open = b?.suggestions.filter((s) => s.status === 'open') ?? [];
  const busy = b?.status === 'queued' || b?.status === 'running';
  const owner = state.canManage;
  if (!owner && !open.length) return null;
  const go = () => start.mutate(undefined, { onError: (e) => toast({ title: 'Couldn’t suggest competitors', body: (e as Error).message, tone: 'bad' }) });
  return (
    <Card>
      <CardHeader title="Suggested competitors"
        sub={`${state.model} suggests businesses your customers compare you with, from your site, your company context and what AI assistants answer about your market. WGO checks each one’s site loads.`}
        right={owner && (
          <Button size="sm" disabled={busy || start.isPending || !!state.ready || state.competitors.length >= 10} title={state.ready ?? undefined} onClick={go}>
            {busy ? <><Loader2 size={13} className="animate-spin" />Looking…</> : <><Sparkles size={13} />Suggest competitors</>}
          </Button>
        )} />
      {owner && !busy && state.estimate.suggestUsd != null && !open.length && (
        <p className="border-t border-line px-4 py-2 text-[11.5px] text-faint">About {usd(state.estimate.suggestUsd)} each time, counted towards this project’s monthly cap.</p>
      )}
      {b?.status === 'failed' && <p className="flex items-center gap-1.5 border-t border-line px-4 py-2.5 text-[12.5px] text-muted"><AlertTriangle size={13} className="text-warn" />{b.error ?? 'Suggesting failed'}</p>}
      {b?.status === 'done' && !open.length && b.suggestions.length === 0 && <p className="border-t border-line px-4 py-2.5 text-[12.5px] text-muted">{b.error ?? 'No new competitors whose site loads were found.'}</p>}
      {open.length > 0 && (
        <div className="divide-y divide-line/60 border-t border-line">
          {open.map((s) => (
            <div key={s.id} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-3">
              <div className="min-w-[220px] flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-[13.5px] font-medium">{s.name}</span>
                  <a className="text-[12px] text-faint hover:text-accent" href={s.origin} target="_blank" rel="noreferrer noopener">{hostOf(s.origin)}</a>
                  <span className="text-[11.5px] text-faint">{s.source === 'ai_answers' ? 'Named in AI answers' : `By ${state.model}`}</span>
                </div>
                <p className="mt-0.5 text-[12.5px] text-muted">{s.why}</p>
                {s.title && <p className="mt-0.5 truncate text-[11.5px] text-faint" title={s.title}>Their site: “{s.title}”</p>}
              </div>
              {owner && (
                <span className="flex gap-1.5">
                  <Button size="sm" disabled={decide.isPending || state.competitors.length >= 10} onClick={() => decide.mutate({ id: s.id, accept: true }, { onError: (e) => toast({ title: `Couldn’t add ${s.name}`, body: (e as Error).message, tone: 'bad' }) })}><Plus size={13} />Watch</Button>
                  <Button size="sm" variant="ghost" disabled={decide.isPending} aria-label={`Dismiss ${s.name}`} title="Not a competitor: don’t suggest it again" onClick={() => decide.mutate({ id: s.id, accept: false })}><X size={13} /></Button>
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
