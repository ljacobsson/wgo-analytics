import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ExternalLink, KeyRound, RefreshCw } from 'lucide-react';
import type { BufferChannel, OutreachAutoMode, OutreachPostMode, OutreachSetup, OutreachToneSource } from '../api/contract';
import { useBufferChannels, useConnectBuffer, useDisconnectBuffer, useOutreachSetup, useSaveOutreachSettings } from '../api/outreach';
import { languageLabel, LanguageSelect } from './OutreachLanguage';
import { cn, relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { pageHref, useRoute, useSetParams } from '../lib/router';
import { Button, Card, CardHeader, Dialog, ErrorState, Field, Segmented, Skeleton, SkeletonRows, Switch, useToast } from '../ui/kit';
import { Builder } from './OutreachBuilder';
import { Performance } from './OutreachPerformance';
import { NEEDS_IMAGE, Posts, serviceName, TEXT_SERVICES } from './OutreachPosts';

/**
 * Outreach: suggested posts (OutreachPosts.tsx) and the settings: the project's Buffer connection, which social channels
 * outreach may post to, and whether posts are saved as drafts or queued. Buffer posts to the channels; they're
 * connected in Buffer, which has no API for that. How sent posts did is on Performance (OutreachPerformance.tsx).
 * Before Buffer is connected, owners pick the networks posts are written for (Networks): posts are written and reviewed,
 * and each goes to a chosen channel on its network once Buffer is connected.
 * ?tab=posts|performance|builder|settings; without it, Posts once Buffer is connected or networks are picked.
 */
export function OutreachPage() {
  const { project } = useProject();
  const setup = useOutreachSetup(project.id);
  const tabParam = useRoute().params.get('tab');
  const setParams = useSetParams();
  // the tab without ?tab=, fixed when the page opens: picking networks or connecting Buffer doesn't switch away from Settings
  const landing = useRef<'posts' | 'settings' | null>(null);
  if (setup.data && !landing.current) landing.current = setup.data.connection || setup.data.settings.networks.length ? 'posts' : 'settings';
  if (setup.isError) return <ErrorState error={setup.error} retry={() => void setup.refetch()} />;
  if (!setup.data) return <div className="mx-auto max-w-[920px] space-y-4"><Skeleton className="h-40" /><Skeleton className="h-56" /></div>;
  const s = setup.data;
  const tab = tabParam === 'posts' || tabParam === 'performance' || tabParam === 'builder' || tabParam === 'settings' ? tabParam : landing.current!;
  const go = (t: 'posts' | 'performance' | 'builder' | 'settings') => setParams({ tab: t });
  return (
    <div className="mx-auto max-w-[920px] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex-fill text-[13px] text-muted">
          Outreach writes social posts about your pages and what AI search, Google Search and Google Ads show, and publishes them through{' '}
          <a className="text-accent hover:underline" href="https://buffer.com" target="_blank" rel="noreferrer">Buffer</a>, which posts to the social accounts you connect there.
        </p>
        <Segmented value={tab} onChange={go} options={[{ value: 'posts', label: 'Posts' }, { value: 'performance', label: 'Performance' }, { value: 'builder', label: 'Post builder' }, { value: 'settings', label: 'Settings' }]} />
      </div>
      {tab === 'posts' ? <Posts setup={s} onSettings={() => go('settings')} onBuilder={() => go('builder')} onPerformance={() => go('performance')} />
        : tab === 'performance' ? <Performance onPosts={() => go('posts')} /> : tab === 'builder' ? <Builder setup={s} onPosts={() => go('posts')} /> : (
        <>
          <Connection setup={s} />
          {s.connection ? <Channels setup={s} /> : <Networks setup={s} />}
          <Publishing setup={s} />
          <Language setup={s} />
          <Tone setup={s} />
          <Images setup={s} />
          <Automatic setup={s} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the Buffer connection

function KeyForm({ setup, onDone, again }: { setup: OutreachSetup; onDone?: () => void; again?: boolean }) {
  const { project } = useProject();
  const toast = useToast();
  const connect = useConnectBuffer(project.id);
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const submit = async () => {
    setError('');
    try {
      await connect.mutateAsync({ apiKey: key.trim() });
      setKey('');
      toast({ title: 'Buffer connected', tone: 'good' });
      onDone?.();
    } catch (e) { setError((e as Error).message); }
  };
  return (
    <div className="space-y-3 text-[12.5px] text-muted">
      {!again && (
        <ol className="list-decimal space-y-1 pl-5">
          <li>In Buffer, open <a className="text-accent hover:underline" href={setup.keyUrl} target="_blank" rel="noreferrer">Settings, API</a> and create an API key.</li>
          <li>Paste it below. WGO checks it with Buffer and keeps it as a secret; only its last 4 characters are shown again.</li>
        </ol>
      )}
      <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (key.trim()) void submit(); }}>
        <div className="w-96 max-w-full">
          <Field label={again ? 'New Buffer API key' : 'Buffer API key'}>
            <input className="field font-mono" type="password" name="buffer-api-key" autoComplete="new-password" spellCheck={false} data-1p-ignore data-lpignore="true" data-bwignore
              value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste the key from Buffer" />
          </Field>
        </div>
        <Button variant="primary" disabled={!key.trim() || connect.isPending}><KeyRound size={14} />{connect.isPending ? 'Checking…' : again ? 'Save key' : 'Connect Buffer'}</Button>
        {onDone && <Button type="button" variant="ghost" onClick={onDone}>Cancel</Button>}
      </form>
      {error && <p className="rounded-lg bg-bad/10 px-3 py-2 text-bad">{error}</p>}
    </div>
  );
}

function Connection({ setup }: { setup: OutreachSetup }) {
  const { project } = useProject();
  const toast = useToast();
  const disconnect = useDisconnectBuffer(project.id);
  const save = useSaveOutreachSettings(project.id);
  const [replacing, setReplacing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const c = setup.connection;

  if (!c) {
    return (
      <Card className="p-5">
        <h3 className="mb-2 text-[14px] font-semibold">Connect Buffer</h3>
        {setup.canManage ? <KeyForm setup={setup} /> : <p className="text-[12.5px] text-muted">Ask an owner of this project to connect Buffer.</p>}
      </Card>
    );
  }
  const who = c.accountName && c.accountEmail ? `${c.accountName} (${c.accountEmail})` : c.accountName ?? c.accountEmail ?? 'Buffer account';
  const org = c.organizations.find((o) => o.id === c.organizationId);
  return (
    <Card>
      <CardHeader title="Buffer"
        right={setup.canManage && (
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" onClick={() => setReplacing((x) => !x)}>Replace key</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}>Disconnect</Button>
          </div>)} />
      <div className="space-y-3 px-4 pb-4">
        <p className="text-[13px]">
          <span className="font-medium">{who}</span>
          <span className="block text-[12px] text-faint">
            API key ending in <span className="font-mono">{c.keyHint}</span> · connected by {c.connectedBy} {relTime(c.connectedAt)}
          </span>
        </p>
        {c.organizations.length > 1 && setup.canManage ? (
          <div className="w-80 max-w-full">
            <Field label="Buffer organization" hint="Channels belong to an organization. Picking another one clears the chosen channels.">
              <select className="field" value={c.organizationId ?? ''} disabled={save.isPending}
                onChange={(e) => save.mutate({ organizationId: e.target.value }, { onError: (er) => toast({ title: 'Couldn’t change the organization', body: (er as Error).message, tone: 'bad' }) })}>
                {!c.organizationId && <option value="">Pick an organization</option>}
                {c.organizations.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
            </Field>
          </div>
        ) : org ? <p className="text-[12.5px] text-muted">Organization: <span className="text-fg">{org.name}</span></p>
          : !c.organizations.length && <p className="text-[12.5px] text-muted">This Buffer account has no organization yet. Set one up in Buffer, then refresh the channels.</p>}
        {c.error && (
          <div className="flex items-start gap-2.5 rounded-lg border border-bad/30 bg-bad/8 px-3 py-2.5 text-[12.5px]">
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-bad" />
            <p><span className="font-medium text-fg">The last call to Buffer failed:</span> {c.error}{setup.canManage ? ' Paste a new API key below.' : ' A project owner can add a new key.'}</p>
          </div>
        )}
        {setup.canManage && (replacing || c.error) && (
          <div className="border-t border-line/60 pt-3"><KeyForm setup={setup} again onDone={c.error ? undefined : () => setReplacing(false)} /></div>
        )}
      </div>
      <Dialog open={confirm} onClose={() => setConfirm(false)} title="Disconnect Buffer?"
        footer={<>
          <Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="danger" disabled={disconnect.isPending}
            onClick={() => disconnect.mutate(undefined, {
              onSuccess: () => { setConfirm(false); toast({ title: 'Buffer disconnected', tone: 'good' }); },
              onError: (e) => toast({ title: 'Couldn’t disconnect', body: (e as Error).message, tone: 'bad' }),
            })}>Disconnect</Button>
        </>}>
        <p className="text-[13px] text-muted">WGO deletes the API key and stops posting. Nothing changes in Buffer: delete the key there too if no one else uses it. The chosen channels and publishing settings stay for when you connect again.</p>
      </Dialog>
    </Card>
  );
}

// ---------------------------------------------------------------- channels



function Avatar({ ch }: { ch: BufferChannel }) {
  const [broken, setBroken] = useState(false);
  if (ch.avatar && !broken) return <img src={ch.avatar} alt="" className="h-8 w-8 shrink-0 rounded-full object-cover" onError={() => setBroken(true)} />;
  return <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--line-strong)] text-[12px] font-semibold">{(ch.displayName ?? ch.name).slice(0, 1).toUpperCase()}</span>;
}

/** Why a channel can't take posts, or what's worth knowing about it. */
function channelState(ch: BufferChannel): { text: string; bad: boolean } | null {
  if (ch.disconnected) return { text: 'Disconnected: reconnect it in Buffer', bad: true };
  if (ch.locked) return { text: 'Locked: over your Buffer plan’s channel limit', bad: true };
  if (!TEXT_SERVICES.has(ch.service.toLowerCase())) return { text: 'Needs an image or video: outreach doesn’t write for it yet', bad: false };
  if (ch.queuePaused) return { text: 'Queue paused in Buffer', bad: false };
  if (NEEDS_IMAGE.has(ch.service.toLowerCase())) return { text: 'Needs a picture with each post, and captions can’t have links', bad: false };
  return null;
}

function Channels({ setup }: { setup: OutreachSetup }) {
  const { project } = useProject();
  const toast = useToast();
  const c = setup.connection!;
  const channels = useBufferChannels(project.id, !!c.organizationId);
  const save = useSaveOutreachSettings(project.id);
  const [pending, setPending] = useState<string | null>(null);
  const toggle = (id: string, on: boolean) => {
    const ids = new Set(setup.settings.channelIds);
    if (on) ids.add(id); else ids.delete(id);
    setPending(id);
    save.mutate({ channelIds: [...ids] }, {
      onError: (e) => toast({ title: 'Couldn’t save the channels', body: (e as Error).message, tone: 'bad' }),
      onSettled: () => setPending(null),
    });
  };
  const list = channels.data;
  const chosen = new Set(setup.settings.channelIds);
  const usable = list?.filter((ch) => chosen.has(ch.id) && !ch.disconnected && !ch.locked).length ?? 0;
  return (
    <Card>
      <CardHeader title="Social channels"
        sub={<>
          {setup.canManage ? 'Outreach posts only to the channels you tick.' : 'The channels outreach may post to. Owners choose them.'}
          {c.channelsAt && <> Listed by Buffer {relTime(c.channelsAt)}. WGO asks again after an hour, or when you click Refresh, to save your Buffer API requests.</>}
        </>}
        right={(
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" disabled={channels.refresh.isPending || !c.organizationId} onClick={() => channels.refresh.mutate(undefined, { onError: (e) => toast({ title: 'Couldn’t read the channels', body: (e as Error).message, tone: 'bad' }) })}>
              <RefreshCw size={13} className={cn(channels.refresh.isPending && 'animate-spin')} />Refresh
            </Button>
            <a href={setup.connectUrl} target="_blank" rel="noreferrer"
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-[var(--hl)] px-2.5 py-1 text-[12px] font-medium transition-all hover:border-[var(--line-strong)] hover:bg-[var(--line)]">
              Connect a channel in Buffer<ExternalLink size={12} />
            </a>
          </div>)} />
      {!c.organizationId ? <p className="px-4 pb-4 text-[12.5px] text-muted">Pick a Buffer organization first.</p>
        : channels.isError ? <p className="mx-4 mb-4 rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">{(channels.error as Error).message}</p>
          : !list ? <SkeletonRows n={3} h="h-11" />
            : list.length === 0 ? (
              <p className="px-4 pb-4 text-[12.5px] text-muted">
                No social channels in this Buffer organization yet. Connect LinkedIn, X, Bluesky or others in Buffer, then click Refresh.
              </p>
            ) : (
              <>
                <div className="divide-y divide-line/60 border-t border-line">
                  {list.map((ch) => {
                    const st = channelState(ch);
                    const blocked = ch.disconnected || ch.locked;
                    return (
                      <label key={ch.id} className={cn('flex items-center gap-3 px-4 py-2.5 text-[13px]', setup.canManage && !blocked && 'cursor-pointer hover:bg-[var(--hl)]')}>
                        <input type="checkbox" className="shrink-0" checked={ch.selected || chosen.has(ch.id)}
                          disabled={!setup.canManage || pending !== null || (blocked && !chosen.has(ch.id))}
                          onChange={(e) => toggle(ch.id, e.target.checked)} />
                        <Avatar ch={ch} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{ch.displayName ?? ch.name}</span>
                          <span className="block truncate text-[11.5px] text-faint">
                            {ch.descriptor ?? serviceName(ch.service)}{ch.displayName && ch.name !== ch.displayName ? ` · ${ch.name}` : ''}
                          </span>
                        </span>
                        {st && <span className={cn('shrink-0 text-[12px]', st.bad ? 'text-bad' : 'text-muted')}>{st.text}</span>}
                        {ch.externalLink && (
                          <a href={ch.externalLink} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="shrink-0 rounded-md p-1.5 text-faint hover:bg-[var(--hl)] hover:text-fg" title={`Open on ${serviceName(ch.service)}`}>
                            <ExternalLink size={13} />
                          </a>
                        )}
                      </label>
                    );
                  })}
                </div>
                <p className="border-t border-line px-4 py-2.5 text-[12px] text-faint">
                  {usable === 0 ? 'No channel chosen yet: outreach has nowhere to post.' : `Outreach can post to ${usable} channel${usable === 1 ? '' : 's'}.`}
                  {' '}Buffer’s plan limits apply to every post WGO sends.
                </p>
              </>
            )}
    </Card>
  );
}

// ---------------------------------------------------------------- networks, before Buffer is connected

const NETWORK_ORDER = ['linkedin', 'twitter', 'bluesky', 'threads', 'mastodon', 'facebook', 'instagram', 'googlebusiness'];

function Networks({ setup }: { setup: OutreachSetup }) {
  const { project } = useProject();
  const toast = useToast();
  const save = useSaveOutreachSettings(project.id);
  const [pending, setPending] = useState<string | null>(null);
  const chosen = new Set(setup.settings.networks);
  const toggle = (n: string, on: boolean) => {
    setPending(n);
    save.mutate({ networks: NETWORK_ORDER.filter((x) => (x === n ? on : chosen.has(x))) }, {
      onError: (e) => toast({ title: 'Couldn’t save the networks', body: (e as Error).message, tone: 'bad' }),
      onSettled: () => setPending(null),
    });
  };
  return (
    <Card>
      <CardHeader title="Networks to write for"
        sub={setup.canManage
          ? 'You can write and review posts before Buffer is connected. Tick the networks you’ll post to: posts for them wait on the Posts tab, and once Buffer is connected each one goes to your chosen channel on its network.'
          : 'Until Buffer is connected, posts are written for these networks and wait for review. Owners choose them.'} />
      <div className="divide-y divide-line/60 border-t border-line">
        {NETWORK_ORDER.map((n) => (
          <label key={n} className={cn('flex flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-2.5 text-[13px]', setup.canManage && 'cursor-pointer hover:bg-[var(--hl)]')}>
            <input type="checkbox" className="shrink-0" checked={chosen.has(n)} disabled={!setup.canManage || pending !== null} onChange={(e) => toggle(n, e.target.checked)} />
            <span className="flex-fill font-medium">{serviceName(n)}</span>
            {NEEDS_IMAGE.has(n) && <span className="text-[12px] text-muted">Needs a picture with each post, and captions can’t have links</span>}
          </label>
        ))}
      </div>
      <p className="border-t border-line px-4 py-2.5 text-[12px] text-faint">
        {chosen.size === 0 ? 'No network chosen yet: outreach has nothing to write for.' : `Posts are written for ${chosen.size} network${chosen.size === 1 ? '' : 's'} until Buffer is connected.`}
      </p>
    </Card>
  );
}

// ---------------------------------------------------------------- publishing

const MODES: Array<{ value: OutreachPostMode; label: string; sub: string }> = [
  { value: 'draft', label: 'Save as drafts in Buffer', sub: 'Someone reviews each post in Buffer and schedules it. Nothing is published on its own.' },
  { value: 'queue', label: 'Add to the queue', sub: 'Posts go into each channel’s Buffer queue and are published at its next free time slot.' },
];

function Publishing({ setup }: { setup: OutreachSetup }) {
  const { project } = useProject();
  const toast = useToast();
  const save = useSaveOutreachSettings(project.id);
  const mode = setup.settings.postMode;
  return (
    <Card>
      <CardHeader title="Publishing" sub={setup.settings.updatedBy ? `Changed by ${setup.settings.updatedBy} ${relTime(setup.settings.updatedAt!)}` : 'What happens to the posts outreach writes'} />
      <div className="mx-4 mb-4 divide-y divide-line/60 rounded-lg border border-line">
        {MODES.map((m) => (
          <label key={m.value} className={cn('flex items-start gap-3 px-3 py-2.5 text-[13px]', setup.canManage && 'cursor-pointer hover:bg-[var(--hl)]')}>
            <input type="radio" name="outreach-mode" className="mt-1" checked={mode === m.value} disabled={!setup.canManage || save.isPending}
              onChange={() => save.mutate({ postMode: m.value }, {
                onSuccess: () => toast({ title: m.value === 'draft' ? 'Posts will be saved as drafts' : 'Posts will be added to the queue', tone: 'good' }),
                onError: (e) => toast({ title: 'Couldn’t save', body: (e as Error).message, tone: 'bad' }),
              })} />
            <span>
              <span className="font-medium">{m.label}</span>
              <span className="block text-[12px] text-muted">{m.sub}</span>
            </span>
          </label>
        ))}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- language

function Language({ setup }: { setup: OutreachSetup }) {
  const { project } = useProject();
  const toast = useToast();
  const save = useSaveOutreachSettings(project.id);
  return (
    <Card>
      <CardHeader title="Language" sub="What language the posts are written in, suggested posts and the post builder alike. The builder can pick another for one brief." />
      <div className="flex flex-wrap items-center gap-2 px-4 pb-4 text-[12.5px] text-muted">
        <span>Write posts in</span>
        <LanguageSelect value={setup.settings.language} disabled={!setup.canManage || save.isPending}
          onChange={(language) => save.mutate({ language }, {
            onSuccess: () => toast({ title: language ? `Posts will be written in ${languageLabel(language)}` : 'Posts will follow the language of your pages', tone: 'good' }),
            onError: (e) => toast({ title: 'Couldn’t save', body: (e as Error).message, tone: 'bad' }),
          })} />
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- tone of voice

const MAX_TONE = 600;
const TONE_EXAMPLES: Array<[string, string]> = [
  ['Warm and helpful', 'Warm, helpful and down to earth, like a knowledgeable friend. Plain words, short sentences, no jargon. At most one emoji, no exclamation marks.'],
  ['Expert and calm', 'Calm and expert. Confident without hype: facts first, then why they matter. Formal but not stiff. No emoji, no exclamation marks.'],
  ['Playful', 'Playful and upbeat, with a light sense of humour and the odd pun. Talk to people as "you". Emoji are fine, sparingly.'],
];

/**
 * Owners describe the tone here, or (when the company context has a tone of voice file in use, brand/voice.md) take
 * the company context's: posts then follow that file as it is when they're written. Without the file, the own tone.
 */
function Tone({ setup }: { setup: OutreachSetup }) {
  const { project } = useProject();
  const toast = useToast();
  const save = useSaveOutreachSettings(project.id);
  const saved = setup.settings.tone ?? '';
  const [text, setText] = useState(saved);
  useEffect(() => setText(saved), [saved]);
  const dirty = text.trim() !== saved;
  const fail = (e: unknown) => toast({ title: 'Couldn’t save', body: (e as Error).message, tone: 'bad' });
  const store = () => save.mutate({ tone: text.trim() || null }, {
    onSuccess: () => toast({ title: text.trim() ? 'Tone of voice saved' : 'Tone of voice removed', tone: 'good' }),
    onError: fail,
  });
  const voice = setup.contextVoice;
  const source = setup.settings.toneSource;
  const pick = (v: OutreachToneSource) => v !== source && !save.isPending && save.mutate({ toneSource: v }, {
    onSuccess: () => toast({ title: v === 'context' ? 'Posts will use the company context’s tone of voice' : 'Posts will use your own tone of voice', tone: 'good' }),
    onError: fail,
  });
  const contextLink = <a className="text-accent hover:underline" href={'#' + pageHref(project.id, 'company-context')}>Company context</a>;
  return (
    <Card>
      <CardHeader title="Tone of voice"
        sub="How your posts should sound: formal or casual, humour, emoji, how you address people, words to use or avoid. Suggested posts, the post builder and drawings all follow it." />
      <div className="space-y-2 px-4 pb-4">
        {voice && setup.canManage && (
          <Segmented value={source} onChange={pick} options={[{ value: 'context', label: 'From the company context' }, { value: 'own', label: 'Write my own' }]} />
        )}
        {voice && source === 'context' ? (
          <>
            <p className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-line bg-[var(--hl)] px-3 py-2 text-[12.5px] leading-relaxed text-muted">{voice.excerpt}</p>
            <p className="text-[12px] text-faint">
              Posts follow {voice.files.map((f) => f.rel).join(', ')} as it is in the company context when they’re written. Change it on the {contextLink} page.
            </p>
          </>
        ) : (
          <>
            {source === 'context' && (
              <p className="flex items-start gap-1.5 text-[12px] text-warn">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                <span className="flex-fill">The company context has no tone of voice file in use (brand/voice.md) any more, so posts follow the tone below. Add one on the {contextLink} page.</span>
              </p>
            )}
            {setup.canManage ? (
              <>
                <textarea className="field min-h-[84px] resize-y text-[13px] leading-relaxed" value={text} maxLength={MAX_TONE} rows={3} disabled={save.isPending} aria-label="Tone of voice"
                  placeholder="e.g. Warm and helpful, like a friend who knows the subject. Short sentences, no jargon, no exclamation marks."
                  onChange={(e) => setText(e.target.value)} />
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px]">
                  <Button size="sm" variant="primary" disabled={!dirty || save.isPending} onClick={store}>Save</Button>
                  {dirty && <Button size="sm" variant="ghost" disabled={save.isPending} onClick={() => setText(saved)}>Discard</Button>}
                  <span className="text-faint">
                    Start from an example:{' '}
                    {TONE_EXAMPLES.map(([label, t], i) => (
                      <span key={label}>{i > 0 && ', '}<button type="button" className="cursor-pointer text-accent hover:underline" onClick={() => setText(t)}>{label.toLowerCase()}</button></span>
                    ))}
                  </span>
                  <span className="tnum ml-auto text-faint">{text.trim().length} / {MAX_TONE}</span>
                </div>
              </>
            ) : <p className="whitespace-pre-wrap text-[12.5px] text-muted">{saved || 'No tone of voice set: posts follow the brand description.'}</p>}
          </>
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- images

function Images({ setup }: { setup: OutreachSetup }) {
  const { project } = useProject();
  const toast = useToast();
  const save = useSaveOutreachSettings(project.id);
  const on = setup.settings.images !== 'off';
  return (
    <Card>
      <CardHeader title="Images" right={<Switch checked={on} label="Add images"
        onChange={(v) => !save.isPending && setup.canManage && save.mutate({ images: v ? 'auto' : 'off' }, {
          onSuccess: () => toast({ title: v ? 'New posts will get an image' : 'New posts will be text only', tone: 'good' }),
          onError: (e) => toast({ title: 'Couldn’t save', body: (e as Error).message, tone: 'bad' }),
        })} />}
        sub="Each new idea gets a picture the AI chooses from the post: a card with a headline in your site’s fonts and colours next to a view of the page, a screenshot of the part of the page the post is about, or a drawing (a diagram or simple illustration) for what no page shows. You can make another, ask for a drawing in your own words, upload your own or remove it before sending. Instagram takes no post without one." />
      <p className="px-4 pb-4 text-[12px] text-faint">
        Buffer needs to accept the image: the Buffer API key must include the assets:write and assets:read permissions. Without them, sending a post with an image says so, and you can remove the image and send the text.
      </p>
    </Card>
  );
}

// ---------------------------------------------------------------- automatic posting

const AUTO: Array<{ value: OutreachAutoMode; label: string; sub: (queue: boolean) => string }> = [
  { value: 'off', label: 'Off', sub: () => 'Posts are written only when someone clicks Suggest posts.' },
  { value: 'review', label: 'Write posts for review', sub: () => 'After each AI search check, WGO writes posts about the new findings. They wait on the Posts tab for an owner.' },
  {
    value: 'buffer', label: 'Write posts and send them to Buffer',
    sub: (queue) => queue
      ? 'After each AI search check, WGO writes posts and adds them to each channel’s Buffer queue. They’re published without anyone reviewing them.'
      : 'After each AI search check, WGO writes posts and saves them as drafts in Buffer, where someone schedules them.',
  },
];
const PER_WEEK = [1, 2, 3, 5, 7, 10, 14];

function Automatic({ setup }: { setup: OutreachSetup }) {
  const { project } = useProject();
  const route = useRoute();
  const toast = useToast();
  const save = useSaveOutreachSettings(project.id);
  const { auto, perWeek, postMode } = setup.settings;
  const queue = postMode === 'queue';
  const fail = (e: unknown) => toast({ title: 'Couldn’t save', body: (e as Error).message, tone: 'bad' });
  return (
    <Card>
      <CardHeader title="Automatic posting"
        sub={<>Runs after each AI search check, so it follows the schedule in <a className="text-accent hover:underline" href={'#' + pageHref(project.id, 'ai-search', route.params)}>AI search</a> Setup.</>} />
      <div className="mx-4 mb-3 divide-y divide-line/60 rounded-lg border border-line">
        {AUTO.map((m) => (
          <label key={m.value} className={cn('flex items-start gap-3 px-3 py-2.5 text-[13px]', setup.canManage && 'cursor-pointer hover:bg-[var(--hl)]')}>
            <input type="radio" name="outreach-auto" className="mt-1" checked={auto === m.value} disabled={!setup.canManage || save.isPending}
              onChange={() => save.mutate({ auto: m.value }, {
                onSuccess: () => toast({ title: m.value === 'off' ? 'Automatic posting is off' : m.value === 'review' ? 'WGO will write posts for review' : queue ? 'WGO will queue posts in Buffer' : 'WGO will save posts as Buffer drafts', tone: 'good' }),
                onError: fail,
              })} />
            <span>
              <span className="font-medium">{m.label}</span>
              <span className="block text-[12px] text-muted">{m.sub(queue)}</span>
            </span>
          </label>
        ))}
      </div>
      {auto === 'buffer' && (
        <div className="flex flex-wrap items-center gap-2 px-4 pb-4 text-[12.5px] text-muted">
          <span>At most</span>
          <select className="field !w-auto !py-1" value={perWeek} disabled={!setup.canManage || save.isPending}
            onChange={(e) => save.mutate({ perWeek: Number(e.target.value) }, { onError: fail })}>
            {[...new Set([...PER_WEEK, perWeek])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <span>post{perWeek === 1 ? '' : 's'} per channel in any 7 days, counting posts sent by hand. Posts over the limit wait on the Posts tab.</span>
        </div>
      )}
      {auto === 'buffer' && !setup.connection && (
        <p className="px-4 pb-4 text-[12px] text-faint">Until Buffer is connected, the posts wait on the Posts tab instead.</p>
      )}
    </Card>
  );
}
