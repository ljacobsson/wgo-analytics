import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, ExternalLink, Lightbulb, Loader2, PenLine, Search } from 'lucide-react';
import type { OutreachGoal, OutreachPageInfo, OutreachSetup } from '../api/contract';
import { useBufferChannels, useOutreachBatch, useOutreachPages, useStartBuilder } from '../api/outreach';
import { Sparkline } from '../charts/Sparkline';
import { cn, fmtNum, relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { Button, Card, CardHeader, ErrorState, Segmented, SkeletonRows, useToast } from '../ui/kit';
import { LanguageSelect } from './OutreachLanguage';
import { leftOut, serviceName, TEXT_SERVICES } from './OutreachPosts';

const MAX_PICK = 5;
const GOALS: Array<{ value: OutreachGoal; label: string; sub: string }> = [
  { value: 'visits', label: 'Drive visits', sub: 'A concrete reason to open the page now' },
  { value: 'teach', label: 'Teach something', sub: 'A tip or fact from the page, worth reading on its own' },
  { value: 'announce', label: 'Announce', sub: 'Present it as new, updated or worth a fresh look' },
  { value: 'compare', label: 'Why choose us', sub: 'What sets the offer apart and who it suits' },
  { value: 'conversation', label: 'Start a conversation', sub: 'Ask followers a question the page helps answer' },
];

const pct = (cur: number, prev: number) => (prev === 0 ? (cur ? 'new' : null) : Math.round(((cur - prev) / prev) * 100));
function Change({ cur, prev }: { cur: number; prev: number }) {
  const p = pct(cur, prev);
  if (p === null) return null;
  if (p === 'new') return <span className="text-good">new</span>;
  return <span className={cn('tnum', p > 5 ? 'text-good' : p < -5 ? 'text-bad' : 'text-faint')}>{p > 0 ? '+' : ''}{p}%</span>;
}
const rising = (p: OutreachPageInfo) => (p.viewsPrev ? (p.views - p.viewsPrev) / p.viewsPrev : p.views ? 1 : 0);

/** "/new-page" or "https://site/new-page" → "/new-page"; null when it isn't a path on the site. */
function typedPath(text: string, origin: string | null): string | null {
  const t = text.trim();
  if (t.startsWith('/')) return t.length > 1 && t.length <= 500 && !/\s/.test(t) ? t : null;
  if (!/^https?:\/\//i.test(t)) return null;
  try {
    const u = new URL(t);
    if (origin && u.host !== new URL(origin).host) return null;
    return u.pathname + u.search;
  } catch { return null; }
}

/** The post builder: pick pages, a goal and notes; get angles; write posts for one. */
export function Builder({ setup, onPosts }: { setup: OutreachSetup; onPosts: () => void }) {
  const { project } = useProject();
  const toast = useToast();
  const pages = useOutreachPages(project.id);
  // before Buffer is connected, the chosen networks stand in for channels
  const channels = useBufferChannels(project.id, !setup.connection || !!setup.connection.organizationId);
  const usable = (channels.data ?? []).filter((c) => c.selected && TEXT_SERVICES.has(c.service.toLowerCase()) && !c.locked && !c.disconnected);
  const [picked, setPicked] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<'views' | 'rising' | 'search'>('views');
  const [showAll, setShowAll] = useState(false);
  const [goal, setGoal] = useState<OutreachGoal>('visits');
  const [notes, setNotes] = useState('');
  const [language, setLanguage] = useState<string | null>(setup.settings.language);
  const [skip, setSkip] = useState<string[]>([]); // channels left out of this brief
  const [anglesId, setAnglesId] = useState<string | null>(null);
  const [angle, setAngle] = useState<string | null>(null); // an angle id, or 'notes'
  const [composeId, setComposeId] = useState<string | null>(null);
  const startAngles = useStartBuilder(project.id, 'angles');
  const startCompose = useStartBuilder(project.id, 'compose');
  const angles = useOutreachBatch(project.id, anglesId);
  const compose = useOutreachBatch(project.id, composeId);
  const qc = useQueryClient();
  // the posts list picks up what was written
  useEffect(() => { if (compose.data?.status === 'done') void qc.invalidateQueries({ queryKey: ['outreach-posts', project.id] }); }, [compose.data?.status, project.id, qc]);

  const list = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const l = (pages.data?.pages ?? []).filter((p) => !q || p.path.toLowerCase().includes(q) || (p.title ?? '').toLowerCase().includes(q));
    const by = sort === 'rising' ? (p: OutreachPageInfo) => rising(p) * Math.log10(10 + p.views) : sort === 'search' ? (p: OutreachPageInfo) => p.impressions : (p: OutreachPageInfo) => p.views;
    return [...l].sort((a, b) => by(b) - by(a));
  }, [pages.data, filter, sort]);
  const shown = showAll || filter ? list : list.slice(0, 15);
  // a page the list doesn't have yet (new, no visits, not crawled): typed as a path or a URL on the site
  const known = useMemo(() => new Set((pages.data?.pages ?? []).map((p) => p.path)), [pages.data]);
  const typed = typedPath(filter, pages.data?.origin ?? null);
  const extra = [...picked.filter((p) => !known.has(p)), ...(typed && !known.has(typed) && !picked.includes(typed) ? [typed] : [])];

  const channelIds = usable.map((c) => c.id).filter((id) => !skip.includes(id));
  const brief = { paths: picked, goal, notes: notes.trim(), channelIds, language };
  const ready = picked.length > 0 && channelIds.length > 0;
  const anglesRunning = !!angles.data && (angles.data.status === 'queued' || angles.data.status === 'running');
  const composeRunning = !!compose.data && (compose.data.status === 'queued' || compose.data.status === 'running');
  const chosen = angles.data?.angles?.find((a) => a.id === angle) ?? null;
  const fail = (title: string) => (e: unknown) => toast({ title, body: (e as Error).message, tone: 'bad' });

  const toggle = (path: string) => setPicked((cur) => (cur.includes(path) ? cur.filter((p) => p !== path) : cur.length >= MAX_PICK ? cur : [...cur, path]));
  const suggest = () => startAngles.mutate(brief, { onSuccess: (b) => { setAnglesId(b.id); setAngle(null); setComposeId(null); }, onError: fail('Couldn’t suggest angles') });
  const write = () => startCompose.mutate(
    { ...brief, paths: chosen?.paths.length ? chosen.paths : picked, angle: chosen ? { title: chosen.title, hook: chosen.hook } : null },
    { onSuccess: (b) => setComposeId(b.id), onError: fail('Couldn’t write posts') },
  );

  if (!setup.connection && !setup.settings.networks.length) {
    return <Card className="p-5 text-[13px] text-muted">Connect Buffer in Settings first, or pick the networks to write for there: the builder writes posts for the channels (or networks) you choose.</Card>;
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="1. Pages to promote" sub={`Pick up to ${MAX_PICK}. Numbers cover the last 28 days, compared with the 28 days before.`}
          right={(
            <div className="flex items-center gap-2">
              <div className="relative">
                <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
                <input className="field !w-52 !py-1 pl-7 text-[12.5px]" placeholder="Find a page, or type /path" value={filter} onChange={(e) => setFilter(e.target.value)} />
              </div>
              <Segmented value={sort} onChange={setSort} options={[{ value: 'views', label: 'Most viewed' }, { value: 'rising', label: 'Rising' }, { value: 'search', label: 'Search' }]} />
            </div>)} />
        {pages.data && extra.length > 0 && (
          <div className="divide-y divide-line/60 border-t border-line">
            {extra.map((path) => {
              const on = picked.includes(path);
              const full = !on && picked.length >= MAX_PICK;
              return (
                <label key={path} className={cn('flex items-center gap-x-4 px-4 py-2 text-[12.5px]', full ? 'opacity-50' : 'cursor-pointer hover:bg-[var(--hl)]', on && 'bg-accent/8')}>
                  <input type="checkbox" checked={on} disabled={full} onChange={() => toggle(path)} className="w-6 shrink-0" />
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-[13px]">{path}</span>
                    <span className="block text-[11.5px] text-faint">No visits, search data or crawl for it yet: say what the page is about in the notes.</span>
                  </span>
                </label>
              );
            })}
          </div>
        )}
        {pages.isError ? <div className="px-4 pb-4"><ErrorState error={pages.error} retry={() => void pages.refetch()} /></div>
          : !pages.data ? <SkeletonRows n={6} h="h-12" />
            : list.length === 0 ? (extra.length ? null : <p className="px-4 pb-4 text-[12.5px] text-muted">{filter ? 'No page matches. Type a path that starts with /, or the page’s URL, to use a new page.' : 'No pages yet: they show up once the site has traffic, Search Console data or a site crawl. Type a path that starts with / to use a page anyway.'}</p>)
              : (
                <>
                  <div className="grid grid-cols-[24px_minmax(0,1fr)_120px_110px_170px] items-center gap-x-4 border-y border-line px-4 py-1.5 text-[11.5px] text-faint">
                    <span /><span>Page</span><span>Views, daily</span><span className="text-right">Views</span><span>Google Search</span>
                  </div>
                  <div className="divide-y divide-line/60">
                    {shown.map((p) => {
                      const on = picked.includes(p.path);
                      const full = !on && picked.length >= MAX_PICK;
                      const up = p.views >= p.viewsPrev;
                      return (
                        <label key={p.path} className={cn('grid grid-cols-[24px_minmax(0,1fr)_120px_110px_170px] items-center gap-x-4 px-4 py-2 text-[12.5px]', full ? 'opacity-50' : 'cursor-pointer hover:bg-[var(--hl)]', on && 'bg-accent/8')}>
                          <input type="checkbox" checked={on} disabled={full} onChange={() => toggle(p.path)} />
                          <span className="min-w-0">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate font-medium text-[13px]">{p.title ?? p.path}</span>
                              {p.url && <a href={p.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="shrink-0 text-faint hover:text-fg" title="Open the page"><ExternalLink size={12} /></a>}
                            </span>
                            <span className="block truncate text-[11.5px] text-faint">
                              {p.title ? p.path : ''}{p.openFindings ? `${p.title ? ' · ' : ''}${p.openFindings} AI search finding${p.openFindings === 1 ? '' : 's'}` : ''}
                              {p.lastPromotedAt ? `${p.title || p.openFindings ? ' · ' : ''}promoted ${relTime(p.lastPromotedAt)}` : ''}
                            </span>
                          </span>
                          <span className="h-8"><Sparkline data={p.daily} height={32} color={p.views === 0 ? 'var(--line-strong)' : up ? 'var(--s2)' : 'var(--s4)'} /></span>
                          <span className="text-right"><span className="tnum">{fmtNum(p.views)}</span> <span className="text-[11.5px]"><Change cur={p.views} prev={p.viewsPrev} /></span></span>
                          <span className="min-w-0 text-[11.5px]">
                            {p.impressions ? (
                              <>
                                <span className="block"><span className="tnum">{fmtNum(p.searchClicks)}</span> clicks <Change cur={p.searchClicks} prev={p.searchClicksPrev} />, <span className="tnum">{fmtNum(p.impressions)}</span> shown</span>
                                <span className="block truncate text-faint" title={p.topQueries.join(', ')}>{p.position != null ? `pos. ${p.position}` : ''}{p.topQueries[0] ? ` · “${p.topQueries[0]}”` : ''}</span>
                              </>
                            ) : <span className="text-faint">No search data</span>}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  <div className="flex items-center justify-between border-t border-line px-4 py-2 text-[12px] text-faint">
                    <span>{picked.length ? `Picked: ${picked.join(', ')}` : 'Nothing picked yet'}</span>
                    {!filter && list.length > 15 && <button className="cursor-pointer text-accent hover:underline" onClick={() => setShowAll((x) => !x)}>{showAll ? 'Show fewer' : `Show all ${list.length}`}</button>}
                  </div>
                </>
              )}
      </Card>

      <Card>
        <CardHeader title="2. How to promote them" />
        <div className="space-y-4 px-4 pb-4">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {GOALS.map((g) => (
              <label key={g.value} className={cn('flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-[13px]', goal === g.value ? 'border-accent/50 bg-accent/8' : 'border-line hover:bg-[var(--hl)]')}>
                <input type="radio" name="outreach-goal" className="mt-1" checked={goal === g.value} onChange={() => setGoal(g.value)} />
                <span><span className="font-medium">{g.label}</span><span className="block text-[11.5px] text-muted">{g.sub}</span></span>
              </label>
            ))}
          </div>
          <div>
            <p className="mb-1 text-[11.5px] font-medium text-muted">Channels</p>
            {channels.isPending ? <SkeletonRows n={1} h="h-6" />
              : usable.length === 0 ? <p className="text-[12.5px] text-muted">{setup.connection ? 'No channel outreach writes for is chosen. Pick channels in Settings.' : 'No network outreach writes for is chosen. Pick networks in Settings.'}</p>
                : (
                  <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-[13px]">
                    {usable.map((c) => (
                      <label key={c.id} className="flex cursor-pointer items-center gap-2">
                        <input type="checkbox" checked={!skip.includes(c.id)} onChange={(e) => setSkip((s) => (e.target.checked ? s.filter((x) => x !== c.id) : [...s, c.id]))} />
                        <span>{serviceName(c.service)} {!c.id.startsWith('network:') && <span className="text-muted">{c.displayName ?? c.name}</span>}</span>
                      </label>
                    ))}
                  </div>
                )}
          </div>
          <div>
            <p className="mb-1 text-[11.5px] font-medium text-muted">Language</p>
            <LanguageSelect value={language} onChange={setLanguage} />
          </div>
          <label className="block">
            <span className="mb-1 block text-[11.5px] font-medium text-muted">Your notes (optional)</span>
            <textarea className="field min-h-[84px] resize-y text-[13px]" maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)}
              placeholder="What to say, stress or avoid: an offer, a date, a tone. Or paste a draft and the posts will keep its meaning and voice." />
          </label>
        </div>
      </Card>

      <Card>
        <CardHeader title="3. Angle"
          sub="Suggested from the pages’ content and numbers, the goal and your notes. Or skip it and write from your notes."
          right={<Button variant="secondary" disabled={!ready || anglesRunning || startAngles.isPending || composeRunning} onClick={suggest}>
            {anglesRunning ? <Loader2 size={14} className="animate-spin" /> : <Lightbulb size={14} />}{anglesRunning ? 'Thinking…' : angles.data ? 'Suggest again' : 'Suggest angles'}
          </Button>} />
        <div className="space-y-3 px-4 pb-4">
          {!ready && <p className="text-[12.5px] text-muted">{picked.length ? 'Pick at least one channel.' : 'Pick at least one page.'}</p>}
          {anglesRunning && <p className="flex items-center gap-2 text-[12.5px] text-muted"><Loader2 size={13} className="animate-spin" />Reading the pages and their numbers. This takes a minute or so.</p>}
          {angles.data?.status === 'failed' && <p className="rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">{angles.data.error}</p>}
          {(angles.data?.angles?.length || notes.trim()) ? (
            <div className="divide-y divide-line/60 rounded-lg border border-line">
              {(angles.data?.angles ?? []).map((a) => (
                <label key={a.id} className={cn('flex cursor-pointer items-start gap-3 px-3 py-2.5 text-[13px] hover:bg-[var(--hl)]', angle === a.id && 'bg-accent/8')}>
                  <input type="radio" name="outreach-angle" className="mt-1" checked={angle === a.id} onChange={() => setAngle(a.id)} />
                  <span className="min-w-0">
                    <span className="font-medium">{a.title}</span>
                    {a.hook && <span className="block text-fg/90">{a.hook}</span>}
                    <span className="block text-[12px] text-muted">{a.why}</span>
                    {picked.length > 1 && <span className="block text-[11.5px] text-faint">{a.paths.join(', ')}</span>}
                  </span>
                </label>
              ))}
              {notes.trim() && (
                <label className={cn('flex cursor-pointer items-start gap-3 px-3 py-2.5 text-[13px] hover:bg-[var(--hl)]', angle === 'notes' && 'bg-accent/8')}>
                  <input type="radio" name="outreach-angle" className="mt-1" checked={angle === 'notes'} onChange={() => setAngle('notes')} />
                  <span><span className="font-medium">Just my notes</span><span className="block text-[12px] text-muted">No angle: the posts follow what you wrote.</span></span>
                </label>
              )}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="primary" disabled={!ready || !angle || composeRunning || startCompose.isPending || anglesRunning} onClick={write}>
              {composeRunning ? <Loader2 size={14} className="animate-spin" /> : <PenLine size={14} />}{composeRunning ? 'Writing…' : 'Write posts'}
            </Button>
            {!angle && ready && <span className="text-[12px] text-faint">{notes.trim() ? 'Pick an angle or “Just my notes”.' : 'Suggest angles and pick one, or write notes.'}</span>}
            {compose.data?.status === 'done' && (
              <span className="text-[12.5px] text-muted">
                {compose.data.posts} post{compose.data.posts === 1 ? '' : 's'} written{leftOut(compose.data.dropped, compose.data.dropReasons)}.{' '}
                <button className="inline-flex cursor-pointer items-center gap-1 text-accent hover:underline" onClick={onPosts}>Review them<ArrowRight size={12} /></button>
              </span>
            )}
            {compose.data?.status === 'failed' && <span className="text-[12.5px] text-bad">{compose.data.error}</span>}
          </div>
        </div>
      </Card>
    </div>
  );
}
