import { useEffect, useState } from 'react';
import { AlertTriangle, ExternalLink, KeyRound, Plus, X } from 'lucide-react';
import type { AiBudgetUnit, AiProviderConfig, AiProviderInput, AiSearchInstall } from '../../api/contract';
import { AI_PROVIDERS } from '../../api/contract';
import { useAiSearchInstall, useDeleteAiProvider, useSaveAiProvider, useSetAiSearch, useTestAiProvider } from '../../api/hooks';
import { cn, fmtNum, relTime } from '../../lib/format';
import { Button, Card, CardHeader, ErrorState, Field, Segmented, Skeleton, Switch, useToast } from '../../ui/kit';

/**
 * AI search for the whole install (admins): the switch, and per provider the API key, the models projects may use with
 * their prices, and the monthly budget, in dollars or tokens. With `workspaceId` (Workspaces mode), the same for one
 * workspace on its own keys, without the switch (the platform's).
 */
export function AiSearchAdmin({ workspaceId }: { workspaceId?: string } = {}) {
  const inst = useAiSearchInstall(true, workspaceId);
  if (inst.isError) return <ErrorState error={inst.error} retry={() => inst.refetch()} />;
  if (!inst.data) return <div className="max-w-[920px] space-y-4"><Skeleton className="h-28" /><Skeleton className="h-96" /></div>;
  return (
    <div className="max-w-[920px] space-y-4">
      {!workspaceId && <SwitchCard on={inst.data.enabled} />}
      {inst.data.providers.map((p) => <ProviderCard key={p.provider} c={p} wid={workspaceId}
        // a workspace has one Claude API key for everything: nothing to copy
        agentKey={p.provider === 'anthropic' && !workspaceId ? inst.data!.githubAgentKey : null} />)}
    </div>
  );
}

function SwitchCard({ on }: { on: boolean }) {
  const set = useSetAiSearch();
  const toast = useToast();
  const flip = (v: boolean) => set.mutate(v, {
    onSuccess: () => toast({ title: v ? 'AI search is on' : 'AI search is off', body: v ? 'Add a provider key with a budget below.' : 'Nothing is sent to AI providers.', tone: 'good' }),
    onError: (er) => toast({ title: 'Couldn’t change AI search', body: (er as Error).message, tone: 'bad' }),
  });
  return (
    <Card>
      <CardHeader title="AI search for this WGO" sub="Only admins see this. Off: nothing is sent to AI providers."
        right={<Switch checked={on} onChange={(v) => !set.isPending && flip(v)} label={<span className="text-[12.5px] text-fg">{on ? 'On' : 'Off'}</span>} />} />
      <div className="space-y-2 px-4 pb-4 text-[12.5px] leading-relaxed text-muted">
        <p>
          AI search asks AI providers, through their APIs with web search on, the questions each project sets up, and records whether the answers mention and
          cite the project. Each provider runs on your own API key, with a monthly budget you set here. Only the questions and the search options (model,
          approximate location, language) are sent, never visitor data.
        </p>
        <p>Each project turns monitoring on, names its brand and picks the models to ask in its own Setup tab.</p>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- one provider

interface ModelDraft { id: string; input: string; output: string; perSearch: string }
// shared: save a copy of the GitHub Agent's Claude API key instead of typing one (Anthropic only)
interface Draft { apiKey: string; shared: boolean; replacing: boolean; models: ModelDraft[]; unit: AiBudgetUnit; limit: string; alertAt: string }

type AgentKey = AiSearchInstall['githubAgentKey'];
const priceText = (n: number | undefined) => (n === undefined ? '' : String(n));
const draftOf = (c: AiProviderConfig, agentKey: AgentKey): Draft => ({
  apiKey: '', shared: !!agentKey && !c.key, replacing: false,
  models: c.models.length
    ? c.models.map((m) => (m.priceSource === 'admin' && m.prices
      ? { id: m.id, input: priceText(m.prices.inputPerMTok), output: priceText(m.prices.outputPerMTok), perSearch: priceText(m.prices.perSearch) }
      : { id: m.id, input: '', output: '', perSearch: '' }))
    : [{ id: '', input: '', output: '', perSearch: '' }],
  unit: c.budget?.unit ?? 'usd',
  limit: c.budget ? String(c.budget.limit) : '10',
  alertAt: c.alertAt.map((x) => Math.round(x * 100)).join(', '),
});

/** WGO's list price for a model, or a dated snapshot of one */
const listPrice = (c: AiProviderConfig, id: string) => c.listPrices.models[id] ?? c.listPrices.models[id.replace(/-\d{4}-\d{2}-\d{2}$/, '')] ?? null;

const usd = (n: number) => `$${n.toFixed(2)}`;
const amount = (n: number, unit: AiBudgetUnit) => (unit === 'usd' ? usd(n) : `${fmtNum(Math.round(n))} tokens`);

/** The request body, or what's wrong with the draft. */
function inputOf(d: Draft, c: AiProviderConfig): AiProviderInput | string {
  const models = d.models.filter((m) => m.id.trim());
  if (!models.length) return 'Add at least one model';
  const out: AiProviderInput['models'] = [];
  for (const m of models) {
    const typed = [m.input, m.output, m.perSearch].some((v) => v.trim());
    if (!typed) { out.push({ id: m.id.trim(), prices: null }); continue; }
    const [i, o, s] = [Number(m.input), Number(m.output), m.perSearch.trim() ? Number(m.perSearch) : 0];
    if (!m.input.trim() || !m.output.trim() || [i, o, s].some((v) => !Number.isFinite(v) || v < 0)) return `Enter both token prices for ${m.id.trim()}, as dollars`;
    out.push({ id: m.id.trim(), prices: { inputPerMTok: i, outputPerMTok: o, perSearch: s } });
  }
  if (d.unit === 'usd') {
    const unpriced = out.filter((m) => !m.prices && !listPrice(c, m.id)).map((m) => m.id);
    if (unpriced.length) return `WGO has no price for ${unpriced.join(', ')}. Enter its prices, or count the budget in tokens.`;
  }
  const limit = Number(d.limit);
  if (!d.limit.trim() || !Number.isFinite(limit) || limit <= 0) return 'Enter a monthly budget';
  const alertAt = d.alertAt.split(/[,\s]+/).filter(Boolean).map((v) => Number(v.replace('%', '')) / 100);
  if (alertAt.some((v) => !Number.isFinite(v) || v <= 0 || v > 1)) return 'Alert thresholds are percentages from 1 to 100';
  if (d.shared) return { useGithubAgentKey: true, models: out, budget: { unit: d.unit, limit }, alertAt };
  if (!c.configured && !c.key && !d.apiKey.trim()) return 'Enter an API key';
  return { ...(d.apiKey.trim() ? { apiKey: d.apiKey.trim() } : {}), models: out, budget: { unit: d.unit, limit }, alertAt };
}

function ProviderCard({ c, agentKey, wid }: { c: AiProviderConfig; agentKey: AgentKey; wid?: string }) {
  const info = AI_PROVIDERS.find((p) => p.id === c.provider)!;
  const save = useSaveAiProvider(wid);
  const del = useDeleteAiProvider(wid);
  const test = useTestAiProvider(wid);
  const toast = useToast();
  const [d, setD] = useState<Draft>(() => draftOf(c, agentKey));
  const [confirmRemove, setConfirmRemove] = useState(false);
  useEffect(() => { setD(draftOf(c, agentKey)); }, [c, agentKey]);
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const setModel = (i: number, p: Partial<ModelDraft>) => set({ models: d.models.map((m, j) => (j === i ? { ...m, ...p } : m)) });

  const input = inputOf(d, c);
  const problem = typeof input === 'string' ? input : null;
  const dirty = JSON.stringify(d) !== JSON.stringify(draftOf(c, agentKey));
  const showKeyInput = !c.key || d.replacing;
  // the models the key can use once it's tested, else the ones WGO has prices for
  const keyModels = test.data?.ok ? test.data.models ?? [] : [];
  const suggestions = keyModels.length ? keyModels : Object.keys(c.listPrices.models);

  const submit = () => {
    if (typeof input === 'string') return;
    save.mutate({ provider: c.provider, input }, {
      onSuccess: () => toast({ title: `${info.label} saved`, body: input.apiKey || input.useGithubAgentKey ? `${info.label} accepted the key.` : undefined, tone: 'good' }),
      onError: (er) => toast({ title: `Couldn’t save ${info.label}`, body: (er as Error).message, tone: 'bad' }),
    });
  };
  const flipEnabled = (enabled: boolean) => {
    if (!c.budget) return;
    save.mutate({ provider: c.provider, input: { enabled, models: c.models.map((m) => ({ id: m.id, prices: m.priceSource === 'admin' ? m.prices : null })), budget: c.budget, alertAt: c.alertAt } }, {
      onError: (er) => toast({ title: `Couldn’t change ${info.label}`, body: (er as Error).message, tone: 'bad' }),
    });
  };
  const remove = () => del.mutate(c.provider, {
    onSuccess: () => { setConfirmRemove(false); toast({ title: `${info.label} removed`, body: wid ? 'Projects can’t ask it any more. The key stays in the workspace’s AI keys; recorded answers stay.' : 'The key is deleted. Recorded answers stay.', tone: 'good' }); },
    onError: (er) => toast({ title: `Couldn’t remove ${info.label}`, body: (er as Error).message, tone: 'bad' }),
  });

  const share = c.budget ? Math.min(1, c.usage.used / c.budget.limit) : 0;
  return (
    <Card>
      <CardHeader title={info.label}
        sub={c.configured ? (c.enabled ? 'Projects can use it.' : 'Off: projects can’t use it.') : 'Not set up. Add a key and a monthly budget to let projects use it.'}
        right={c.configured ? <Switch checked={c.enabled} onChange={(v) => !save.isPending && flipEnabled(v)} label={<span className="text-[12.5px] text-fg">{c.enabled ? 'On' : 'Off'}</span>} /> : undefined} />
      <div className="space-y-5 px-4 pb-4">
        {c.suspended && (
          <p className="flex items-start gap-2 text-[12.5px] text-bad">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            {c.suspended.reason === 'budget'
              ? `Paused since ${relTime(c.suspended.at)}: this month’s budget is used up. It starts again next month, or when you raise the budget.`
              : c.suspended.reason === 'quota'
                ? `Paused since ${relTime(c.suspended.at)}: the ${info.label} account is out of credit or over its own spending limit. Top it up, then save here to start again.`
                : `Paused since ${relTime(c.suspended.at)}: ${info.label} rejected the key. Save a new one.`}
          </p>
        )}
        {c.budget && (
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between text-[12.5px]">
              <span className="text-muted">This month</span>
              <span className="tnum"><span className="font-medium text-fg">{amount(c.usage.used, c.budget.unit)}</span> <span className="text-faint">of {amount(c.budget.limit, c.budget.unit)}</span></span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-[var(--hl)]">
              <div className={cn('h-full rounded-full', share >= 1 ? 'bg-bad' : share >= 0.8 ? 'bg-warn' : 'bg-accent')} style={{ width: `${share * 100}%` }} />
            </div>
            {(c.usage.reserved > 0 || c.usage.alerted.length > 0) && (
              <div className="text-[11.5px] text-faint">
                {c.usage.reserved > 0 && <>{amount(c.usage.reserved, c.budget.unit)} of it is held by questions being asked now. </>}
                {c.usage.alerted.length > 0 && <>Passed {c.usage.alerted.map((a) => `${Math.round(a * 100)}%`).join(', ')} of the budget this month.</>}
              </div>
            )}
          </div>
        )}

        <Field label="API key" hint={showKeyInput && d.shared
          ? `WGO saves a copy of the GitHub Agent’s key and checks it with ${info.label}. Replacing the GitHub Agent’s key later doesn’t change this one.`
          : `${info.keyNote ? `${info.keyNote} ` : ''}WGO checks it with ${info.label} when you save. It’s kept in AWS Secrets Manager and never shown again.`}>
          {showKeyInput ? (
            <div className="space-y-2">
              {agentKey && (
                <label className="flex items-center gap-2 text-[12.5px]">
                  <input type="checkbox" checked={d.shared} onChange={(e) => { set({ shared: e.target.checked, apiKey: '' }); test.reset(); }} />
                  Use the GitHub Agent’s Claude API key<span className="font-mono text-faint">sk-ant-…{agentKey.hint}</span>
                </label>
              )}
              {(!d.shared || c.key) && <div className="flex gap-2">
                {!d.shared && <input className="field font-mono text-[12px]" type="password" autoComplete="off" placeholder={info.keyPlaceholder} value={d.apiKey} onChange={(e) => set({ apiKey: e.target.value })} />}
                {c.key && <Button variant="ghost" className={cn(d.shared && 'ml-auto')} onClick={() => set({ apiKey: '', shared: false, replacing: false })}>Keep saved key</Button>}
              </div>}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-[var(--hl)] px-3 py-2 text-[12.5px]">
              <KeyRound size={14} className="text-faint" />
              <span className="font-mono">sk-…{c.key!.hint}</span>
              <span className="text-faint">saved by {c.key!.setBy} {relTime(c.key!.setAt)}</span>
              <span className="ml-auto"><Button size="sm" variant="ghost" onClick={() => set({ replacing: true })}>Replace</Button></span>
            </div>
          )}
        </Field>
        <div className="-mt-3 flex flex-wrap items-center gap-3 text-[12px]">
          <Button size="sm" disabled={test.isPending || (!c.key && !d.apiKey.trim() && !d.shared)}
            onClick={() => test.mutate({ provider: c.provider, ...(showKeyInput && d.shared ? { useGithubAgentKey: true } : { apiKey: d.apiKey.trim() || undefined }) })}>{test.isPending ? 'Testing…' : 'Test the key'}</Button>
          {test.data && (test.data.ok
            ? <span className="text-good">Works. The key can use {fmtNum(test.data.models?.length ?? 0)} models.</span>
            : <span className="text-bad">{test.data.error}</span>)}
          <a className="ml-auto inline-flex items-center gap-1 text-accent hover:underline" href={info.keysUrl} target="_blank" rel="noreferrer">Create a key <ExternalLink size={11} /></a>
        </div>

        <div className="space-y-2">
          <div className="text-[11.5px] font-medium text-muted">Models projects may use</div>
          <div className="grid grid-cols-[minmax(160px,1.6fr)_repeat(3,minmax(80px,1fr))_28px] gap-2 text-[11px] text-faint">
            <span>Model id</span><span>Input $ / 1M tokens</span><span>Output $ / 1M tokens</span><span>$ per web search</span><span />
          </div>
          {d.models.map((m, i) => {
            const builtin = listPrice(c, m.id.trim());
            return (
              <div key={i} className="grid grid-cols-[minmax(160px,1.6fr)_repeat(3,minmax(80px,1fr))_28px] items-center gap-2">
                <input className="field font-mono text-[12px]" list={`models-${c.provider}`} placeholder="model id" value={m.id} onChange={(e) => setModel(i, { id: e.target.value })} />
                <input className="field tnum text-[12px]" inputMode="decimal" placeholder={builtin ? String(builtin.inputPerMTok) : '–'} value={m.input} onChange={(e) => setModel(i, { input: e.target.value })} aria-label={`Input price of ${m.id || 'model'}`} />
                <input className="field tnum text-[12px]" inputMode="decimal" placeholder={builtin ? String(builtin.outputPerMTok) : '–'} value={m.output} onChange={(e) => setModel(i, { output: e.target.value })} aria-label={`Output price of ${m.id || 'model'}`} />
                <input className="field tnum text-[12px]" inputMode="decimal" placeholder={builtin ? String(builtin.perSearch) : '0'} value={m.perSearch} onChange={(e) => setModel(i, { perSearch: e.target.value })} aria-label={`Web search price of ${m.id || 'model'}`} />
                <button className="grid h-7 w-7 place-items-center rounded-md text-faint hover:bg-[var(--hl)] hover:text-fg cursor-pointer" aria-label="Remove model"
                  onClick={() => set({ models: d.models.length > 1 ? d.models.filter((_, j) => j !== i) : [{ id: '', input: '', output: '', perSearch: '' }] })}><X size={14} /></button>
              </div>
            );
          })}
          <datalist id={`models-${c.provider}`}>{suggestions.map((id) => <option key={id} value={id} />)}</datalist>
          <div className="flex flex-wrap items-center gap-3">
            {d.models.length < 10 && <Button size="sm" variant="ghost" onClick={() => set({ models: [...d.models, { id: '', input: '', output: '', perSearch: '' }] })}><Plus size={13} />Add a model</Button>}
            <span className="text-[11.5px] text-faint">
              Prices are what WGO estimates costs with. Empty fields use {info.label}’s list price where WGO has one (checked {c.listPrices.checkedOn}); for other
              models enter the prices, or count the budget in tokens.
            </span>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-[auto_1fr_1fr] sm:items-end">
          <div className="space-y-1">
            <div className="text-[11.5px] font-medium text-muted">Monthly budget in</div>
            <Segmented<AiBudgetUnit> value={d.unit} onChange={(u) => set({ unit: u, limit: u === (c.budget?.unit ?? 'usd') ? (c.budget ? String(c.budget.limit) : '10') : u === 'usd' ? '10' : '2000000' })}
              options={[{ value: 'usd', label: 'Dollars' }, { value: 'tokens', label: 'Tokens' }]} />
          </div>
          <Field label={d.unit === 'usd' ? 'Budget per month ($)' : 'Budget per month (tokens)'}>
            <input className="field tnum" inputMode="decimal" value={d.limit} onChange={(e) => set({ limit: e.target.value })} />
          </Field>
          <Field label="Alert at (% of the budget)" hint="Alerts show here and in the logs.">
            <input className="field tnum" value={d.alertAt} onChange={(e) => set({ alertAt: e.target.value })} placeholder="50, 80, 100" />
          </Field>
        </div>
        <p className="text-[12px] leading-relaxed text-muted">
          The budget is a hard limit for all projects together: when it’s used up, nothing more is asked until next month.
          {d.unit === 'tokens' ? ' A token budget counts input and output tokens, not the fee per web search, so the bill can be higher than the tokens suggest.' : ''}
          {' '}Costs are WGO’s estimates from the prices above; {info.label}’s own <a className="text-accent hover:underline" href={info.usageUrl} target="_blank" rel="noreferrer">usage page</a> is
          what you’re billed by, and you can <a className="text-accent hover:underline" href={info.limitsUrl} target="_blank" rel="noreferrer">set a spending limit</a> there too.
          {c.budget && c.budget.unit !== d.unit ? ' Changing the unit starts this month’s count again.' : ''}
        </p>

        <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
          {problem && dirty ? <span className="text-[12px] text-warn">{problem}</span>
            : <span className="text-[12px] text-faint">{c.updatedBy ? `Changed by ${c.updatedBy} ${relTime(c.updatedAt!)}.` : ''}</span>}
          <span className="ml-auto flex gap-2">
            {c.configured && (confirmRemove
              ? <><Button variant="ghost" onClick={() => setConfirmRemove(false)}>Keep</Button><Button variant="danger" disabled={del.isPending} onClick={remove}>{wid ? 'Remove settings' : 'Remove key and settings'}</Button></>
              : <Button variant="ghost" onClick={() => setConfirmRemove(true)}>Remove</Button>)}
            {dirty && <Button variant="ghost" disabled={save.isPending} onClick={() => setD(draftOf(c, agentKey))}>Undo</Button>}
            <Button variant="primary" disabled={!dirty || !!problem || save.isPending} onClick={submit}>{save.isPending && (d.apiKey.trim() || d.shared) ? 'Checking…' : 'Save'}</Button>
          </span>
        </div>
      </div>
    </Card>
  );
}
