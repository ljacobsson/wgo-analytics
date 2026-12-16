import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, LogIn } from 'lucide-react';
import type { AdsConnection, AdsSetup } from '../../api/contract';
import {
  adsInstallUrl, useAddAdsTagging, useAdsAccounts, useAdsReport, useDisconnectAds, useGoals, usePickAdsAccount, useSaveAdsApp, useSaveAdsSettings,
} from '../../api/hooks';
import { fmtNum, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { useTime } from '../../lib/time';
import { Button, Card, CardHeader, Dialog, Field, Skeleton, useToast } from '../../ui/kit';
import { GoogleAppSetup } from '../Search';
import { adsRange, fmtCustomerId } from './shared';

// ---------------------------------------------------------------- prerequisites

function DeveloperToken({ appSet }: { appSet: boolean }) {
  const save = useSaveAdsApp();
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const submit = async () => {
    setError('');
    try { await save.mutateAsync({ developerToken: token.trim() }); setToken(''); } catch (e) { setError((e as Error).message); }
  };
  return (
    <div className="space-y-3 text-[12.5px] text-muted">
      <ol className="list-decimal space-y-1 pl-5">
        {appSet && (
          <li>In the Google Cloud project of the Google app WGO signs in with (the one added for Google Search), turn on
            the <a className="text-accent hover:underline" href="https://console.cloud.google.com/apis/library/googleads.googleapis.com" target="_blank" rel="noreferrer"><b className="text-fg">Google Ads API</b></a>.</li>
        )}
        <li>In a Google Ads <b className="text-fg">manager account</b>, open the API Center
          (<a className="text-accent hover:underline" href="https://ads.google.com/aw/apicenter" target="_blank" rel="noreferrer">ads.google.com/aw/apicenter</a>)
          and copy the developer token. Until Google approves it for Basic access it only works with test accounts.</li>
        <li>Paste it here. It is stored once for the whole WGO and works in every project.</li>
      </ol>
      <div className="flex flex-wrap items-end gap-2">
        <div className="w-80 max-w-full">
          <Field label="Developer token">
            <input className="field" type="password" name="ads-developer-token" autoComplete="new-password" spellCheck={false} data-1p-ignore data-lpignore="true" data-bwignore
              value={token} onChange={(e) => setToken(e.target.value)} placeholder="22 characters" />
          </Field>
        </div>
        <Button variant="primary" disabled={!token.trim() || save.isPending} onClick={submit}>Save developer token</Button>
      </div>
      {error && <p className="rounded-lg bg-bad/10 px-3 py-2 text-bad">{error}</p>}
    </div>
  );
}

/** What a member who isn't an admin reads: what's missing, and what to ask an admin for. */
function AskAnAdmin({ setup }: { setup: AdsSetup }) {
  return (
    <div className="space-y-3 text-[12.5px] text-muted">
      <p>Google Ads isn’t set up for this WGO yet. Only an admin can do this. They do it once and then it works in every project. Ask an admin to open this page and:</p>
      <ol className="list-decimal space-y-1 pl-5">
        {!setup.googleApp && (
          <li>Add a <b className="text-fg">Google app</b> (an OAuth client from Google Cloud, with the Google Ads API turned on) that
            WGO signs in with. The same app is used for Google Search, so they can add it on either page.</li>
        )}
        {setup.googleApp && <li>Turn on the <b className="text-fg">Google Ads API</b> in the Google Cloud project of the Google app WGO already signs in with.</li>}
        {!setup.developerToken && (
          <li>Add a <b className="text-fg">Google Ads developer token</b>, from the API Center of a Google Ads manager account.</li>
        )}
      </ol>
      <p>After that, a project owner can sign in with Google here and pick the Google Ads account.</p>
    </div>
  );
}

function Prerequisites({ setup }: { setup: AdsSetup }) {
  return (
    <Card className="space-y-5 p-5">
      <h3 className="text-[14px] font-semibold">Before a project can connect</h3>
      {!setup.admin ? <AskAnAdmin setup={setup} /> : (
        <>
          {!setup.googleApp && (
            <div>
              <h4 className="text-[13px] font-medium">1. Google app for signing in</h4>
              <GoogleAppSetup api="ads" />
            </div>
          )}
          {!setup.developerToken && (
            <div>
              <h4 className="mb-1 text-[13px] font-medium">{setup.googleApp ? 'Google Ads developer token' : '2. Google Ads developer token'}</h4>
              <DeveloperToken appSet={setup.googleApp} />
            </div>
          )}
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- connecting

function SignIn({ setup, again }: { setup: AdsSetup; again?: boolean }) {
  const { project } = useProject();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // back from Google's consent screen restores this page from the back/forward cache, still busy
  useEffect(() => {
    const reset = () => { setBusy(false); setError(''); };
    window.addEventListener('pageshow', reset);
    return () => window.removeEventListener('pageshow', reset);
  }, []);
  const go = async () => {
    setBusy(true); setError('');
    try {
      const { url } = await adsInstallUrl(project.id);
      window.location.assign(url);
    } catch (e) {
      setError((e as Error).message); setBusy(false);
    }
  };
  if (!setup.canManage) return <p className="text-[12.5px] text-muted">Ask an owner of this project to connect Google Ads.</p>;
  return (
    <div>
      <p className="text-[12.5px] text-muted">
        {again ? 'Sign in again with a Google account that can reach the Google Ads account.' : 'Use the Google account that has access to the Google Ads account (directly or through a manager account).'} WGO reads campaigns and
        statistics, and changes budgets and campaign status only when an owner clicks Apply on a plan.
      </p>
      <Button variant="primary" className="mt-3" disabled={busy} onClick={go}><LogIn size={15} />Sign in with Google</Button>
      {error && <p className="mt-2 text-[12.5px] text-bad">{error}</p>}
    </div>
  );
}

function AccountPicker({ conn, onDone }: { conn: AdsConnection; onDone?: () => void }) {
  const { project } = useProject();
  const accounts = useAdsAccounts(project.id, true);
  const pick = usePickAdsAccount(project.id);
  const keyOf = (a: { customerId: string; loginCustomerId: string | null }) => `${a.customerId}|${a.loginCustomerId ?? ''}`;
  const [chosen, setChosen] = useState<string | null>(conn.customerId ? keyOf({ customerId: conn.customerId, loginCustomerId: conn.loginCustomerId }) : null);
  const [error, setError] = useState('');
  const list = accounts.data;
  useEffect(() => { if (!chosen && list?.length) setChosen(keyOf(list[0])); }, [list]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = async () => {
    const a = list?.find((x) => keyOf(x) === chosen);
    if (!a) return;
    setError('');
    try { await pick.mutateAsync({ customerId: a.customerId, loginCustomerId: a.loginCustomerId }); onDone?.(); } catch (e) { setError((e as Error).message); }
  };
  return (
    <div>
      <h4 className="text-[13px] font-medium">Which Google Ads account is {project.name}?</h4>
      <p className="mt-1 text-[12.5px] text-muted">Accounts {conn.account} can reach.</p>
      {accounts.isError ? <p className="mt-3 rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">{(accounts.error as Error).message}</p>
        : !list ? <div className="mt-3 space-y-2"><Skeleton className="h-11" /><Skeleton className="h-11" /></div>
          : list.length === 0 ? <p className="mt-3 text-[12.5px] text-muted">This Google account can’t reach any Google Ads account. Sign in with one that can.</p>
            : (
              <div className="mt-3 divide-y divide-line/60 rounded-lg border border-line">
                {list.map((a) => (
                  <label key={keyOf(a)} className="flex cursor-pointer items-start gap-3 px-3 py-2.5 text-[13px] hover:bg-[var(--hl)]">
                    <input type="radio" name="ads-account" className="mt-1" checked={chosen === keyOf(a)} onChange={() => setChosen(keyOf(a))} />
                    <span className="min-w-0 flex-1">
                      <span className="font-medium">{a.name}</span> <span className="tnum text-muted">{fmtCustomerId(a.customerId)}</span>
                      <span className="block text-[11.5px] text-faint">
                        {a.currency} · {a.timeZone}{a.loginCustomerId ? ` · via manager ${fmtCustomerId(a.loginCustomerId)}` : ''}{a.testAccount ? ' · test account' : ''}
                      </span>
                    </span>
                  </label>
                ))}
              </div>)}
      {error && <p className="mt-2 rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">{error}</p>}
      <div className="mt-3 flex items-center gap-2">
        <Button variant="primary" disabled={!chosen || pick.isPending || !list?.length} onClick={submit}>{pick.isPending ? 'Connecting…' : 'Use this account'}</Button>
        {onDone && <Button variant="ghost" onClick={onDone}>Cancel</Button>}
      </div>
    </div>
  );
}

function Connection({ setup }: { setup: AdsSetup }) {
  const { project } = useProject();
  const toast = useToast();
  const disconnect = useDisconnectAds(project.id);
  const [changing, setChanging] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const c = setup.connection;

  if (!c) {
    return (
      <Card className="p-5">
        <h3 className="mb-2 text-[14px] font-semibold">Connect Google Ads</h3>
        {setup.googleApp && setup.developerToken ? <SignIn setup={setup} /> : <p className="text-[12.5px] text-muted">Finish the steps above first.</p>}
      </Card>
    );
  }
  if (!c.customerId) {
    return (
      <Card className="p-5">
        {setup.canManage
          ? <AccountPicker conn={c} />
          : <p className="text-[13px] text-muted">Google Ads is connected as {c.account}. A project owner still has to pick the account.</p>}
      </Card>
    );
  }
  return (
    <Card>
      <CardHeader title="Account"
        right={setup.canManage && (
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" onClick={() => setChanging((x) => !x)}>Change account</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}>Disconnect</Button>
          </div>)} />
      <div className="space-y-3 px-4 pb-4">
        <p className="text-[13px]">
          <span className="font-medium">{c.accountName ?? 'Google Ads account'}</span> <span className="tnum text-muted">{fmtCustomerId(c.customerId)}</span>
          {c.testAccount && <span className="text-muted">, test account</span>}
          <span className="block text-[12px] text-faint">
            {c.currency} · {c.timeZone}{c.loginCustomerId ? ` · via manager ${fmtCustomerId(c.loginCustomerId)}` : ''} · connected by {c.connectedBy} {relTime(c.connectedAt)} as {c.account}
          </span>
        </p>
        {c.error && (
          <div className="flex items-start gap-2.5 rounded-lg border border-bad/30 bg-bad/8 px-3 py-2.5 text-[12.5px]">
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-bad" />
            <p><span className="font-medium text-fg">The last call to Google Ads failed:</span> {c.error}{setup.canManage ? ' Sign in again or pick another account.' : ' A project owner can connect it again.'}</p>
          </div>
        )}
        {setup.canManage && c.error && <SignIn setup={setup} again />}
        {changing && setup.canManage && <div className="border-t border-line/60 pt-3"><AccountPicker conn={c} onDone={() => setChanging(false)} /></div>}
      </div>
      <Dialog open={confirm} onClose={() => setConfirm(false)} title="Disconnect Google Ads?"
        footer={<>
          <Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="danger" disabled={disconnect.isPending}
            onClick={() => disconnect.mutate(undefined, {
              onSuccess: () => { setConfirm(false); toast({ title: 'Google Ads disconnected', tone: 'good' }); },
              onError: (e) => toast({ title: 'Couldn’t disconnect', body: (e as Error).message, tone: 'bad' }),
            })}>Disconnect</Button>
        </>}>
        <p className="text-[13px] text-muted">WGO stops reading the account. Earlier plans and the changes already applied stay, and nothing is changed in Google Ads.</p>
      </Dialog>
    </Card>
  );
}

// ---------------------------------------------------------------- settings

function SettingsForm({ setup, conn }: { setup: AdsSetup; conn: AdsConnection }) {
  const { project } = useProject();
  const toast = useToast();
  const goals = useGoals(project.id);
  const save = useSaveAdsSettings(project.id);
  const s = setup.settings;
  const [budget, setBudget] = useState(s.monthlyBudget == null ? '' : String(s.monthlyBudget));
  const [goalIds, setGoalIds] = useState<string[]>(s.goalIds);
  const [instructions, setInstructions] = useState(s.instructions);
  useEffect(() => {
    setBudget(s.monthlyBudget == null ? '' : String(s.monthlyBudget)); setGoalIds(s.goalIds); setInstructions(s.instructions);
  }, [s.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const owner = setup.canManage;
  const n = budget.trim() === '' ? null : Number(budget);
  const bad = n !== null && (!Number.isFinite(n) || n < 0);
  const dirty = n !== s.monthlyBudget || instructions !== s.instructions || [...goalIds].sort().join() !== [...s.goalIds].sort().join();
  const toggle = (id: string) => setGoalIds((g) => (g.includes(id) ? g.filter((x) => x !== id) : [...g, id]));
  const submit = () =>
    save.mutate({ monthlyBudget: n, goalIds, instructions: instructions.trim() }, {
      onSuccess: () => toast({ title: 'Settings saved', tone: 'good' }),
      onError: (e) => toast({ title: 'Couldn’t save the settings', body: (e as Error).message, tone: 'bad' }),
    });
  return (
    <Card>
      <CardHeader title="Settings" sub={owner ? 'What plans keep to and optimise for.' : 'Only project owners change these.'} />
      <div className="space-y-4 px-4 pb-4">
        <div className="max-w-xs">
          <Field label={`Monthly budget (${conn.currency ?? ''})`} hint="What all campaigns together may spend in a calendar month. Plans need it.">
            <input className="field tnum" type="number" min={0} step="any" inputMode="decimal" disabled={!owner} value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="e.g. 3000" />
          </Field>
        </div>
        <fieldset>
          <legend className="mb-1 text-[11.5px] font-medium text-muted">Goals to optimise for</legend>
          {goals.isPending ? <Skeleton className="h-16" /> : !goals.data?.length ? <p className="text-[12.5px] text-muted">No goals yet. Create one on the Goals page; until then Google Ads’ own conversions are used.</p> : (
            <div className="grid gap-1 sm:grid-cols-2">
              {goals.data.map((g) => (
                <label key={g.id} className="flex cursor-pointer items-center gap-2 text-[13px]">
                  <input type="checkbox" className="h-3.5 w-3.5 accent-[var(--accent)]" disabled={!owner} checked={goalIds.includes(g.id)} onChange={() => toggle(g.id)} />{g.name}
                </label>
              ))}
            </div>)}
          <p className="mt-1 text-[11px] text-faint">None ticked means every goal counts.</p>
        </fieldset>
        <Field label="Instructions for the agent" hint={`${instructions.length} / 2000. For example: never pause Brand, or keep Shopping under 40% of the spend.`}>
          <textarea className="field min-h-24" maxLength={2000} disabled={!owner} value={instructions} onChange={(e) => setInstructions(e.target.value)} />
        </Field>
        {owner && <Button variant="primary" disabled={!dirty || bad || save.isPending} onClick={submit}>{save.isPending ? 'Saving…' : 'Save settings'}</Button>}
        {bad && <p className="text-[12.5px] text-bad">The monthly budget has to be a positive number.</p>}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- campaign tagging

function Tagging({ setup }: { setup: AdsSetup }) {
  const { project } = useProject();
  const { range } = useTime();
  const toast = useToast();
  const r = useMemo(() => adsRange(range.to), [range.to]);
  const report = useAdsReport(project.id, r, true);
  const add = useAddAdsTagging(project.id);
  const d = report.data;
  return (
    <Card>
      <CardHeader title="Campaign tagging" sub="WGO matches the visits Google Ads sends to a campaign by utm_campaign, which can be the campaign id or its name." />
      <div className="space-y-3 px-4 pb-4 text-[12.5px] text-muted">
        {report.isError ? <p className="text-bad">{(report.error as Error).message}</p> : !d ? <Skeleton className="h-10" /> : (<>
          <p>
            <span className="tnum text-fg">{fmtNum(d.attribution.matched)} of {fmtNum(d.attribution.adVisits)}</span> Google Ads visits in the last 30 days could be matched to a campaign.
          </p>
          {d.tagging.tagged
            ? <p>The account’s final URL suffix sets utm_campaign, so new visits are matched.</p>
            : <p>The account’s final URL suffix doesn’t set utm_campaign, so many visits can’t be tied to a campaign. Adding the tags appends <code className="rounded bg-[var(--hl)] px-1 text-fg">utm_source=google&amp;utm_medium=cpc&amp;utm_campaign={'{campaignid}'}</code> to it. Links keep working; Google Ads fills in the campaign id on every click.</p>}
          <p>Final URL suffix: {d.tagging.suffix ? <code className="break-all rounded bg-[var(--hl)] px-1 text-fg">{d.tagging.suffix}</code> : <span className="text-faint">none</span>}</p>
          {d.tagging.overriding.length > 0 && (
            <p className="rounded-lg border border-warn/30 bg-warn/8 px-3 py-2">
              {d.tagging.overriding.length === 1 ? 'This campaign has' : 'These campaigns have'} their own final URL suffix, which replaces the account’s and lacks utm_campaign: <span className="text-fg">{d.tagging.overriding.join(', ')}</span>.
              Add <code className="rounded bg-[var(--hl)] px-1 text-fg">utm_campaign={'{campaignid}'}</code> to {d.tagging.overriding.length === 1 ? 'its' : 'each'} own suffix in Google Ads; tags added at account level don’t reach {d.tagging.overriding.length === 1 ? 'it' : 'them'}.
            </p>
          )}
          {!d.tagging.tagged && (setup.canManage
            ? <Button variant="primary" size="sm" disabled={add.isPending}
              onClick={() => add.mutate(undefined, {
                onSuccess: () => toast({ title: 'Campaign tags added', body: 'Visits from now on are matched to their campaign', tone: 'good' }),
                onError: (e) => toast({ title: 'Couldn’t add the tags', body: (e as Error).message, tone: 'bad' }),
              })}>{add.isPending ? 'Adding…' : 'Add campaign tags'}</Button>
            : <p className="text-faint">A project owner can add the tags.</p>)}
        </>)}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- the tab

export function Setup({ setup }: { setup: AdsSetup }) {
  const c = setup.connection;
  return (
    <div className="space-y-4">
      {(!setup.googleApp || !setup.developerToken) && <Prerequisites setup={setup} />}
      <Connection setup={setup} />
      {c?.customerId && <SettingsForm setup={setup} conn={c} />}
      {c?.customerId && <Tagging setup={setup} />}
    </div>
  );
}
