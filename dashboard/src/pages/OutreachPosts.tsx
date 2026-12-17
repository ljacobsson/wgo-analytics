import { useEffect, useMemo, useRef, useState } from 'react';
import { Camera, Check, ImageOff, ImagePlus, LayoutTemplate, Loader2, PenTool, Send, Sparkles, Upload, X } from 'lucide-react';
import type { BufferChannel, OutreachDropReason, OutreachImageRequest, OutreachPost, OutreachSetup, OutreachTopicSource } from '../api/contract';
import { useBufferChannels, useDismissPost, useEditPost, useOutreachImage, useOutreachPosts, useRemoveImage, useRequestImage, useSendPost, useSuggestPosts, useUploadImage } from '../api/outreach';
import { cn, relTime } from '../lib/format';
import { pageHref, useRoute } from '../lib/router';
import { useProject } from '../lib/project';
import { Button, Card, CardHeader, EmptyState, ErrorState, Skeleton, useToast } from '../ui/kit';

/** “, 2 left out: Too long for X (…)”: what a batch didn't keep and why ('' when it kept everything). */
export function leftOut(dropped: number, reasons: OutreachDropReason[] | undefined): string {
  if (!dropped) return '';
  const why = (reasons ?? []).map((r) => (r.count > 1 ? `${r.reason} (${r.count})` : r.reason)).join('; ');
  return `, ${dropped} left out${why ? `: ${why}` : ''}`;
}

const SERVICES: Record<string, string> = {
  twitter: 'X', linkedin: 'LinkedIn', facebook: 'Facebook', instagram: 'Instagram', threads: 'Threads', bluesky: 'Bluesky', mastodon: 'Mastodon',
  youtube: 'YouTube', tiktok: 'TikTok', pinterest: 'Pinterest', googlebusiness: 'Google Business Profile', substack: 'Substack',
};
/** Networks outreach writes text posts for (the rest need an image or video). */
export const TEXT_SERVICES = new Set(['twitter', 'linkedin', 'facebook', 'instagram', 'threads', 'bluesky', 'mastodon', 'googlebusiness']);
/** Networks that take no post without a picture. */
export const NEEDS_IMAGE = new Set(['instagram']);
export const serviceName = (s: string) => SERVICES[s.toLowerCase()] ?? s.charAt(0).toUpperCase() + s.slice(1);
const money = (n: number) => (n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`);
const chars = (s: string) => [...s].length;

/**
 * Suggested posts: start a batch, then edit, dismiss or send each post to Buffer. Before Buffer is connected, posts are
 * written for the chosen networks and wait here; a post for a network then goes to the chosen channel on it.
 */
export function Posts({ setup, onSettings, onBuilder, onPerformance }: { setup: OutreachSetup; onSettings: () => void; onBuilder: () => void; onPerformance: () => void }) {
  const { project } = useProject();
  const state = useOutreachPosts(project.id);
  const suggest = useSuggestPosts(project.id);
  const channels = useBufferChannels(project.id, !!setup.connection?.organizationId);
  const toast = useToast();
  const s = state.data;
  const groups = useMemo(() => {
    const open = (s?.posts ?? []).filter((p) => p.status === 'open' || p.status === 'sending');
    const by = new Map<string, OutreachPost[]>();
    for (const p of open) by.set(p.suggestionId, [...(by.get(p.suggestionId) ?? []), p]);
    return [...by.values()];
  }, [s?.posts]);
  const done = (s?.posts ?? []).filter((p) => p.status === 'sent' || p.status === 'dismissed');

  if (state.isError) return <ErrorState error={state.error} retry={() => void state.refetch()} />;
  if (!s) return <div className="space-y-4"><Skeleton className="h-28" /><Skeleton className="h-64" /></div>;
  // One batch runs at a time: the post builder's (angles, compose) also hold the button, but only this card's own says "Writing…"
  const busy = !!s.latest && (s.latest.status === 'queued' || s.latest.status === 'running');
  const running = busy && s.latest!.kind === 'findings';
  const builderBusy = busy && !running;
  const blocked = s.channels === 0
    ? (setup.connection
      ? 'Choose at least one channel outreach writes for (X, LinkedIn, Bluesky, Threads, Mastodon, Facebook, Instagram or Google Business Profile) in Settings.'
      : 'Connect Buffer in Settings, or pick the networks to write for there: you can write and review posts before Buffer is connected.')
    : s.findings === 0 ? 'Nothing to write about right now. Every AI search finding, Google Search query and Google Ads campaign worth a post had one in the last 30 days, or none were found yet.' : null;
  const start = () => suggest.mutate(undefined, { onError: (e) => toast({ title: 'Couldn’t start', body: (e as Error).message, tone: 'bad' }) });

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="Suggested posts"
          sub={`Written from what WGO finds: questions where ${project.name} doesn’t come up in AI answers, Google searches that are rising or nearly rank on top, and Google Ads campaigns that convert or run out of budget.`}
          right={<Button variant="primary" disabled={!!blocked || busy || suggest.isPending} title={builderBusy ? 'Wait for the post builder to finish' : undefined} onClick={start}>
            {running ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}{running ? 'Writing…' : 'Suggest posts'}
          </Button>} />
        <div className="space-y-2 px-4 pb-4 text-[12.5px] text-muted">
          {blocked
            ? <p>{blocked}{s.channels === 0 && <> <button className="cursor-pointer text-accent hover:underline" onClick={onSettings}>Open Settings</button></>}</p>
            : !busy && <p>{setup.settings.auto !== 'off' && <>{setup.settings.auto === 'buffer' ? `Automatic: posts are written and ${setup.settings.postMode === 'queue' ? 'queued' : 'saved as drafts'} in Buffer after each AI search check.` : 'Automatic: posts are written for review after each AI search check.'} </>}{topicsLine(s.sources)}, for {s.channels} {setup.connection ? 'channel' : 'network'}{s.channels === 1 ? '' : 's'}. One batch costs about {s.estimateUsd != null ? money(s.estimateUsd) : 'a few cents'} with {s.model}.</p>}
          {!setup.connection && s.channels > 0 && <p>Buffer isn’t connected yet: posts wait here for review, and you send them once it is. <button className="cursor-pointer text-accent hover:underline" onClick={onSettings}>Connect Buffer</button></p>}
          {running && <p className="flex items-center gap-2"><Loader2 size={13} className="animate-spin" />Writing posts with {s.latest!.model ?? s.model}. This takes a minute or two.</p>}
          {builderBusy && !blocked && <p>The post builder is writing{s.latest!.requestedBy ? ` for ${s.latest!.requestedBy}` : ''}. You can suggest posts when it’s done.</p>}
          {s.latest?.status === 'failed' && <p className="rounded-lg bg-bad/10 px-3 py-2 text-bad">The last batch failed: {s.latest.error}</p>}
          {s.latest?.status === 'done' && (
            <p className="text-faint">
              Last batch {relTime(s.latest.finishedAt ?? s.latest.createdAt)}{s.latest.trigger === 'auto' ? ', written automatically after an AI search check' : s.latest.requestedBy ? ` by ${s.latest.requestedBy}` : ''}: {s.latest.posts} post{s.latest.posts === 1 ? '' : 's'}
              {leftOut(s.latest.dropped, s.latest.dropReasons)}{s.latest.costUsd != null ? `, ${money(s.latest.costUsd)}` : ''}.
            </p>
          )}
        </div>
      </Card>

      {groups.length === 0 && !running ? (
        <EmptyState icon={<Send size={18} />} title="No posts waiting" action={<Button onClick={onBuilder}>Open the post builder</Button>}>
          {!setup.connection
            ? 'Suggested posts show up here, and those you write in the post builder. Review and edit them now, and send them once Buffer is connected.'
            : setup.settings.postMode === 'draft'
            ? 'Suggested posts show up here, and those you write in the post builder. Sending one saves it as a draft in Buffer, where you schedule it.'
            : 'Suggested posts show up here, and those you write in the post builder. Sending one adds it to the channel’s Buffer queue.'}
        </EmptyState>
      ) : groups.map((g) => <Idea key={g[0].suggestionId} posts={g} setup={setup} channels={channels.data ?? []} />)}

      {done.length > 0 && <History posts={done} onPerformance={onPerformance} />}
    </div>
  );
}

const SOURCE: Record<OutreachTopicSource, { from: string; page: string; one: string; many: string }> = {
  ai_search: { from: 'From the AI search finding', page: 'ai-search', one: 'AI search finding', many: 'AI search findings' },
  google_search: { from: 'From Google Search:', page: 'search', one: 'Google Search topic', many: 'Google Search topics' },
  google_ads: { from: 'From Google Ads:', page: 'google-ads', one: 'Google Ads campaign', many: 'Google Ads campaigns' },
};

/** "2 AI search findings and 1 Google Search topic to write about" */
function topicsLine(sources: Record<OutreachTopicSource, number>): string {
  const parts = (Object.keys(SOURCE) as OutreachTopicSource[]).filter((k) => sources[k] > 0).map((k) => `${sources[k]} ${sources[k] === 1 ? SOURCE[k].one : SOURCE[k].many}`);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? 'Nothing';
  return `${list} to write about`;
}

function Idea({ posts, setup, channels }: { posts: OutreachPost[]; setup: OutreachSetup; channels: BufferChannel[] }) {
  const { project } = useProject();
  const route = useRoute();
  const first = posts[0];
  return (
    <Card>
      <div className="px-4 pt-3.5 pb-2">
        <h3 className="text-[14px] font-semibold tracking-tight">{first.angle || 'Post'}</h3>
        {first.rationale && <p className="mt-0.5 text-[12.5px] text-muted">{first.rationale}</p>}
        {!first.finding && <p className="mt-1 text-[12px] text-faint">From the post builder</p>}
        {first.finding && (
          <p className="mt-1 text-[12px] text-faint">
            {SOURCE[first.finding.source].from} <a className="text-accent hover:underline" href={'#' + pageHref(project.id, SOURCE[first.finding.source].page, route.params)}>{first.finding.title}</a>
          </p>
        )}
      </div>
      <div className="divide-y divide-line/60 border-t border-line">
        {posts.map((p) => <PostEditor key={p.id} p={p} setup={setup} channels={channels} />)}
      </div>
    </Card>
  );
}

/** A post written for a network before Buffer was connected: it goes to a chosen channel on that network. */
const forNetwork = (p: OutreachPost) => p.channelId.startsWith('network:');

function PostEditor({ p, setup, channels }: { p: OutreachPost; setup: OutreachSetup; channels: BufferChannel[] }) {
  const { project } = useProject();
  const toast = useToast();
  const edit = useEditPost(project.id);
  const send = useSendPost(project.id);
  const dismiss = useDismissPost(project.id);
  const [text, setText] = useState(p.text);
  useEffect(() => setText(p.text), [p.text]);
  const used = chars(text.trim()) + p.linkLength;
  const over = used > p.maxLength;
  const dirty = text.trim() !== p.text;
  const busy = edit.isPending || send.isPending || dismiss.isPending || p.status === 'sending';
  const rendering = p.imageStatus === 'rendering';
  const noPicture = NEEDS_IMAGE.has(p.service.toLowerCase()) && !p.image;
  const owner = setup.canManage;
  const fail = (title: string) => (e: unknown) => toast({ title, body: (e as Error).message, tone: 'bad' });
  const connected = !!setup.connection;
  const net = forNetwork(p);
  // a network's post goes to a chosen channel on it: picked here when there's more than one
  const targets = net && connected ? channels.filter((c) => c.selected && !c.disconnected && !c.locked && c.service.toLowerCase() === p.service.toLowerCase()) : [];
  const [target, setTarget] = useState('');
  const to = targets.find((c) => c.id === target) ?? targets[0];
  const noTarget = net && connected && !targets.length;
  const cantSend = !connected || noTarget;

  const save = async () => { if (dirty && !over && text.trim()) await edit.mutateAsync({ id: p.id, text: text.trim() }); };
  const doSend = async () => {
    try {
      await save();
      const r = await send.mutateAsync({ id: p.id, channelId: net ? to?.id : undefined });
      toast({ title: r.sentAs === 'draft' ? `Saved as a draft in Buffer (${serviceName(p.service)})` : `Added to the ${serviceName(p.service)} queue in Buffer`, tone: 'good' });
    } catch (e) { fail('Couldn’t send to Buffer')(e); }
  };

  return (
    <div className="px-4 py-3">
      <div className="mb-1.5 flex items-center justify-between gap-3 text-[12.5px]">
        <span><span className="font-medium">{serviceName(p.service)}</span> {!net && <span className="text-muted">{p.channelName}</span>}</span>
        <span className={cn('tnum text-[12px]', over ? 'text-bad' : 'text-faint')}>{used} / {p.maxLength}</span>
      </div>
      {owner ? (
        <textarea className="field min-h-[84px] resize-y text-[13px] leading-relaxed" value={text} disabled={busy}
          rows={Math.min(10, Math.max(3, Math.ceil(chars(text) / 90) + text.split('\n').length - 1))}
          onChange={(e) => setText(e.target.value)} onBlur={() => void save().catch(fail('Couldn’t save the edit'))} />
      ) : <p className="whitespace-pre-wrap rounded-lg border border-line bg-[var(--hl)] px-3 py-2 text-[13px] leading-relaxed">{p.text}</p>}
      {p.link && <p className="mt-1 truncate font-mono text-[11.5px] text-faint" title={p.link}>+ {p.link}</p>}
      <PostImage p={p} owner={owner} busy={busy} />
      {p.error && <p className="mt-2 rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">{p.error}</p>}
      {owner && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {targets.length > 1 && (
            <select className="field !w-auto !py-1 text-[12.5px]" value={to?.id ?? ''} disabled={busy} aria-label={`${serviceName(p.service)} channel to send to`} onChange={(e) => setTarget(e.target.value)}>
              {targets.map((c) => <option key={c.id} value={c.id}>{c.displayName ?? c.name}</option>)}
            </select>
          )}
          <Button size="sm" variant="primary" disabled={busy || over || !text.trim() || rendering || noPicture || cantSend}
            title={!connected ? 'Connect Buffer in Settings to send posts' : noTarget ? `Choose a channel on ${serviceName(p.service)} in Settings` : rendering ? 'Wait for the image' : noPicture ? `${serviceName(p.service)} needs a picture` : undefined} onClick={() => void doSend()}>
            {send.isPending || p.status === 'sending' ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
            {setup.settings.postMode === 'draft' ? 'Save as draft in Buffer' : 'Add to Buffer queue'}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => dismiss.mutate(p.id, { onError: fail('Couldn’t dismiss') })}><X size={13} />Dismiss</Button>
          {p.editedBy && !dirty && <span className="text-[11.5px] text-faint">Edited by {p.editedBy}</span>}
          {over && <span className="text-[11.5px] text-bad">Too long for {serviceName(p.service)}</span>}
          {!over && noPicture && !rendering && <span className="text-[11.5px] text-muted">{serviceName(p.service)} takes no post without a picture: add one first</span>}
          {!connected && <span className="text-[11.5px] text-muted">Send it once Buffer is connected</span>}
          {noTarget && <span className="text-[11.5px] text-muted">Choose a channel on {serviceName(p.service)} in Settings to send it</span>}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the image

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_IMAGE = 4 * 1024 * 1024;
const readDataUrl = (f: File) => new Promise<string>((ok, bad) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result));
  r.onerror = () => bad(r.error ?? new Error('Couldn’t read the file'));
  r.readAsDataURL(f);
});

function imageLine(p: OutreachPost): string {
  const i = p.image!;
  if (i.kind === 'upload') {
    if (!i.source) return 'Your image';
    try { return `An image from ${new URL(i.source).hostname.replace(/^www\./, '')}`; } catch { return 'An image from the web'; }
  }
  if (i.kind === 'screenshot') return i.focus ? `A screenshot of the page at “${i.focus}”` : 'A screenshot of the top of the page';
  if (i.kind === 'drawing') return i.ask ? `A drawing of “${i.ask}”` : 'A drawing in your site’s colours';
  return 'A card in your site’s look';
}

/** The picture sent with a post: a preview, its alt text, and (owners) another card or screenshot, an upload, or none. */
function PostImage({ p, owner, busy }: { p: OutreachPost; owner: boolean; busy: boolean }) {
  const { project } = useProject();
  const toast = useToast();
  const data = useOutreachImage(project.id, p.id, p.image?.key ?? null);
  const request = useRequestImage(project.id);
  const upload = useUploadImage(project.id);
  const remove = useRemoveImage(project.id);
  const edit = useEditPost(project.id);
  const file = useRef<HTMLInputElement>(null);
  const [form, setForm] = useState<null | 'card' | 'screenshot' | 'drawing'>(null);
  const [asked, setAsked] = useState<string | null>(null); // the kind last asked for, while it's made
  const [headline, setHeadline] = useState(''), [subline, setSubline] = useState(''), [focus, setFocus] = useState(''), [ask, setAsk] = useState('');
  const [alt, setAlt] = useState(p.image?.alt ?? '');
  useEffect(() => setAlt(p.image?.alt ?? ''), [p.image?.alt]);
  const rendering = p.imageStatus === 'rendering';
  const working = busy || rendering || request.isPending || upload.isPending || remove.isPending;
  const fail = (title: string) => (e: unknown) => toast({ title, body: (e as Error).message, tone: 'bad' });

  const open = (k: 'card' | 'screenshot' | 'drawing') => {
    setHeadline(p.image?.headline ?? ''); setSubline(p.image?.subline ?? ''); setFocus(p.image?.focus ?? ''); setAsk(p.image?.ask ?? '');
    setForm(k);
  };
  const make = () => {
    const body: OutreachImageRequest = form === 'card' ? { kind: 'card', headline: headline.trim(), subline: subline.trim() }
      : form === 'drawing' ? { kind: 'drawing', ask: ask.trim() } : { kind: 'screenshot', focus: focus.trim() };
    request.mutate({ id: p.id, ...body }, { onSuccess: () => { setAsked(body.kind); setForm(null); }, onError: fail('Couldn’t make the image') });
  };
  const pick = async (f: File | undefined) => {
    if (file.current) file.current.value = '';
    if (!f) return;
    if (!IMAGE_TYPES.includes(f.type)) return toast({ title: 'Use a PNG, JPEG, GIF or WebP image', tone: 'bad' });
    if (f.size > MAX_IMAGE) return toast({ title: 'That image is over 4 MB', body: 'Make it smaller and try again.', tone: 'bad' });
    try {
      await upload.mutateAsync({ id: p.id, data: await readDataUrl(f), ...(alt.trim() ? {} : { alt: f.name.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ') }) });
    } catch (e) { fail('Couldn’t upload the image')(e); }
  };
  const saveAlt = () => {
    const a = alt.trim();
    if (!p.image || !a || a === p.image.alt) return;
    edit.mutate({ id: p.id, alt: a }, { onError: fail('Couldn’t save the alt text') });
  };

  if (!p.image && !rendering && !p.imageError && !owner) return null;
  return (
    <div className="mt-2.5 flex flex-wrap items-start gap-3">
      {(p.image || rendering) && (
        <div className="relative aspect-[16/9] w-[240px] shrink-0 overflow-hidden rounded-lg border border-line bg-[var(--hl)]">
          {data.data && <img src={data.data} alt={p.image?.alt ?? ''} className={cn('h-full w-full object-cover', rendering && 'opacity-40')} />}
          {(rendering || (p.image && data.isLoading)) && (
            <span className="absolute inset-0 flex items-center justify-center gap-2 text-[12px] text-muted">
              <Loader2 size={14} className="animate-spin" />{rendering ? (asked === 'drawing' ? 'Drawing…' : 'Making the image…') : null}
            </span>
          )}
        </div>
      )}
      <div className="min-w-[220px] flex-1 space-y-1.5 text-[12.5px]">
        {p.image ? <p className="text-muted">{imageLine(p)}{p.image.width && p.image.height ? <span className="text-faint">, {p.image.width}×{p.image.height}</span> : null}</p>
          : !rendering && <p className="text-faint">No image: the post goes out as text.</p>}
        {p.image && (owner
          ? <input className="field h-8 text-[12.5px]" value={alt} maxLength={250} disabled={working} placeholder="Alt text: what the image shows"
              aria-label="Alt text" onChange={(e) => setAlt(e.target.value)} onBlur={saveAlt} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
          : <p className="text-faint">Alt text: {p.image.alt || 'none'}</p>)}
        {p.imageStatus === 'failed' && p.imageError && <p className="text-bad">{p.imageError}</p>}
        {owner && form && (
          <div className="space-y-1.5 rounded-lg border border-line p-2.5">
            {form === 'card' ? (
              <>
                <input className="field h-8 text-[12.5px]" value={headline} maxLength={70} autoFocus placeholder="Headline, 3 to 70 characters" aria-label="Headline" onChange={(e) => setHeadline(e.target.value)} />
                <input className="field h-8 text-[12.5px]" value={subline} maxLength={110} placeholder="Second line (optional)" aria-label="Second line" onChange={(e) => setSubline(e.target.value)} />
              </>
            ) : form === 'drawing' ? (
              <textarea className="field min-h-[60px] resize-y text-[12.5px]" value={ask} maxLength={400} autoFocus rows={2} aria-label="What to draw"
                placeholder="What to draw, e.g. a diagram of Claude writing the questions and the family playing them on the TV" onChange={(e) => setAsk(e.target.value)} />
            ) : (
              <input className="field h-8 text-[12.5px]" value={focus} maxLength={120} autoFocus placeholder="A heading on the page to scroll to (empty: the top)" aria-label="Heading to show" onChange={(e) => setFocus(e.target.value)} />
            )}
            <div className="flex items-center gap-2">
              <Button size="sm" variant="primary" disabled={working || (form === 'card' && headline.trim().length < 3) || (form === 'drawing' && ask.trim().length < 3)} onClick={make}>
                {request.isPending ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}{form === 'card' ? 'Make the card' : form === 'drawing' ? 'Draw it' : 'Take the screenshot'}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setForm(null)}>Cancel</Button>
              <span className="text-[11.5px] text-faint">
                {form === 'drawing' ? 'The AI draws it in your site’s colours and fonts, for this post only. It takes a minute.' : `Of ${p.link ? new URL(p.link).pathname : 'the home page'}; this post only.`}
              </span>
            </div>
          </div>
        )}
        {owner && !form && (
          <div className="flex flex-wrap items-center gap-1">
            <Button size="sm" variant="ghost" disabled={working} onClick={() => open('card')}>{p.image ? <LayoutTemplate size={13} /> : <ImagePlus size={13} />}{p.image ? 'New card' : 'Add a card'}</Button>
            <Button size="sm" variant="ghost" disabled={working} onClick={() => open('screenshot')}><Camera size={13} />Screenshot</Button>
            <Button size="sm" variant="ghost" disabled={working} onClick={() => open('drawing')}><PenTool size={13} />Draw</Button>
            <Button size="sm" variant="ghost" disabled={working} onClick={() => file.current?.click()}>
              {upload.isPending ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}Upload
            </Button>
            {p.image && <Button size="sm" variant="ghost" disabled={working} onClick={() => remove.mutate(p.id, { onError: fail('Couldn’t remove the image') })}><ImageOff size={13} />Remove</Button>}
            <input ref={file} type="file" accept={IMAGE_TYPES.join(',')} className="hidden" onChange={(e) => void pick(e.target.files?.[0])} />
          </div>
        )}
      </div>
    </div>
  );
}

function History({ posts, onPerformance }: { posts: OutreachPost[]; onPerformance: () => void }) {
  const [open, setOpen] = useState(false);
  const sent = posts.filter((p) => p.status === 'sent').length;
  return (
    <Card>
      <CardHeader title="Sent and dismissed" sub={`The last 30 days: ${sent} sent to Buffer, ${posts.length - sent} dismissed`}
        right={<div className="flex items-center gap-1">
          {sent > 0 && <Button size="sm" variant="ghost" onClick={onPerformance}>See how they did</Button>}
          <Button size="sm" variant="ghost" onClick={() => setOpen((x) => !x)}>{open ? 'Hide' : 'Show'}</Button>
        </div>} />
      {open && (
        <div className="divide-y divide-line/60 border-t border-line">
          {posts.map((p) => (
            <div key={p.id} className="flex items-start gap-3 px-4 py-2.5 text-[12.5px]">
              {p.status === 'sent' ? <Check size={14} className="mt-0.5 shrink-0 text-good" /> : <X size={14} className="mt-0.5 shrink-0 text-faint" />}
              <span className="min-w-0 flex-1">
                <span className="block truncate"><span className="font-medium">{serviceName(p.service)}</span> <span className="text-muted">{p.text}</span></span>
                <span className="block text-[11.5px] text-faint">
                  {p.status === 'sent'
                    ? `${p.sentAs === 'draft' ? 'Saved as a draft in Buffer' : 'Added to the Buffer queue'} ${p.sentBy ? `by ${p.sentBy}` : 'automatically'} ${relTime(p.sentAt!)}`
                    : `Dismissed${p.sentBy ? ` by ${p.sentBy}` : ''}`}
                </span>
              </span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
