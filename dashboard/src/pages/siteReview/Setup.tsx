import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import type { SiteCrawl, SiteCrawlPage, SiteFindingCategory, SiteReviewSettings, SiteReviewSettingsInput, SiteSchedule } from '../../api/contract';
import { SITE_FINDING_CATEGORIES } from '../../api/contract';
import { useSaveSiteReviewSettings, useSiteCrawl, useStartCrawl } from '../../api/hooks';
import { fmtNum, relTime } from '../../lib/format';
import { useProject } from '../../lib/project';
import { compileGlobs, excluded, MAX_EXCLUDES, validGlobs } from '../../lib/siteGlob';
import { Button, Card, CardHeader, Field, Segmented, Skeleton, useToast } from '../../ui/kit';
import { CATEGORY_HINT, CATEGORY_LABEL } from './shared';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const browserTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
const hhmm = (h: number) => `${String(h).padStart(2, '0')}:00`;
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// ---------------------------------------------------------------- the crawled pages, grouped by first path segment

interface Group { key: string; label: string; pages: SiteCrawlPage[]; views: number; group: boolean; seg: string | null }

function groupPages(pages: SiteCrawlPage[]): Group[] {
  const by = new Map<string, SiteCrawlPage[]>();
  for (const p of pages) {
    const segs = p.path.split('?')[0].split('/').filter(Boolean);
    const k = segs[0] ?? '';
    by.set(k, [...(by.get(k) ?? []), p]);
  }
  const out: Group[] = [];
  for (const [k, ps] of by) {
    const deep = ps.some((p) => p.path.split('?')[0].split('/').filter(Boolean).length > 1);
    const views = ps.reduce((a, p) => a + p.views, 0);
    if (k === '' || (!deep && ps.length === 1)) { for (const p of ps) out.push({ key: p.path, label: p.path, pages: [p], views: p.views, group: false, seg: null }); }
    else out.push({ key: k, label: `/${k}/*`, pages: ps, views, group: true, seg: k });
  }
  return out.sort((a, b) => b.views - a.views);
}

/** Behind a sign-in: it redirected the (signed-out) crawler, or showed a sign-in form. Reviews skip it. */
const walled = (p: SiteCrawlPage) => !!p.redirect || p.signIn;

function PageRow({ p, off, indent, onExclude }: { p: SiteCrawlPage; off: boolean; indent?: boolean; onExclude?: () => void }) {
  const wall = walled(p);
  return (
    <li className={`group/row flex items-center gap-3 px-4 py-1.5 text-[12.5px] ${indent ? 'pl-11' : ''} ${off ? 'text-faint' : wall ? 'text-faint' : ''}`}>
      <span className={`min-w-0 flex-1 truncate ${off ? 'line-through opacity-60' : ''}`}>
        <span className="font-mono text-[11.5px]">{p.path}</span>
        {wall
          ? <span className="ml-2 text-faint" title="WGO crawls as a signed-out visitor, so reviews skip this page">{p.redirect ? <>redirects to <span className="font-mono text-[11.5px]">{p.redirect}</span></> : 'shows a sign-in form'}, skipped</span>
          : p.title && <span className="ml-2 text-faint">{p.title}</span>}
      </span>
      <span className="w-20 shrink-0 text-right text-muted tnum">{fmtNum(p.views)} views</span>
      <span className={`w-9 shrink-0 text-right tnum ${p.status === 200 ? 'text-faint' : 'text-bad'}`} title={p.status === 0 ? 'The page did not load' : `HTTP ${p.status}`}>{p.status === 0 ? 'none' : p.status}</span>
      <span className="w-28 shrink-0 text-right">
        {onExclude && !off && <button className="cursor-pointer text-[12px] text-accent opacity-0 hover:underline focus-visible:opacity-100 group-hover/row:opacity-100" onClick={onExclude} title={`Add ${p.path} to the exclude patterns`}>Exclude</button>}
      </span>
    </li>
  );
}

function PageTree({ pages, globs, patterns, canEdit, addPattern }: { pages: SiteCrawlPage[]; globs: RegExp[]; patterns: string[]; canEdit: boolean; addPattern: (p: string) => void }) {
  const groups = useMemo(() => groupPages(pages), [pages]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const exclude = (path: string) => (canEdit && !patterns.includes(path) ? () => addPattern(path) : undefined);
  const flip = (k: string) => setOpen((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  return (
    <ul className="divide-y divide-line/60 border-t border-line/60">
      {groups.map((g) => {
        if (!g.group) return <PageRow key={g.key} p={g.pages[0]} off={excluded(g.pages[0].path, globs)} onExclude={exclude(g.pages[0].path)} />;
        const off = g.pages.filter((p) => excluded(p.path, globs)).length;
        const pattern = `/${g.seg}/**`;
        const all = off === g.pages.length;
        const on = open.has(g.key);
        return (
          <li key={g.key}>
            <div className={`flex items-center gap-3 px-4 py-1.5 text-[12.5px] ${all ? 'text-faint' : ''}`}>
              <button className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left" onClick={() => flip(g.key)} aria-expanded={on}>
                {on ? <ChevronDown size={13} className="shrink-0 text-faint" /> : <ChevronRight size={13} className="shrink-0 text-faint" />}
                <span className={`font-mono text-[11.5px] ${all ? 'line-through opacity-60' : ''}`}>{g.label}</span>
                <span className="text-faint tnum">{g.pages.length} page{g.pages.length === 1 ? '' : 's'}{off > 0 && !all ? `, ${off} excluded` : all ? ', all excluded' : ''}{!all && g.pages.every(walled) ? ', all behind a sign-in' : ''}</span>
              </button>
              <span className="w-20 shrink-0 text-right text-muted tnum">{fmtNum(g.views)} views</span>
              <span className="w-9 shrink-0" />
              <span className="w-28 shrink-0 text-right">
                {canEdit && !all && !patterns.includes(pattern) && <button className="cursor-pointer text-[12px] text-accent hover:underline" onClick={() => addPattern(pattern)}>Exclude {pattern}</button>}
              </span>
            </div>
            {on && <ul className="pb-1">{g.pages.map((p) => <PageRow key={p.path} p={p} off={excluded(p.path, globs)} indent onExclude={exclude(p.path)} />)}</ul>}
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- the crawl bar

function CrawlBar({ crawl, pending, error, onStart }: { crawl: SiteCrawl | null | undefined; pending: boolean; error: string | null; onStart: (force: boolean) => void }) {
  const live = crawl?.status === 'queued' || crawl?.status === 'running';
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 pb-3 text-[12.5px]">
      {live || pending ? (
        <span className="flex items-center gap-2 font-medium"><Loader2 size={14} className="animate-spin text-accent" />Crawling the site… <span className="font-normal text-muted tnum">{fmtNum(crawl?.pages.length ?? 0)} pages found so far</span></span>
      ) : !crawl ? (
        <>
          <span className="text-muted">Crawl the site to see its pages and choose which to leave out. Takes a few minutes and doesn’t use the AI model.</span>
          <Button size="sm" variant="primary" onClick={() => onStart(false)}>Crawl site</Button>
        </>
      ) : crawl.status === 'failed' ? (
        <>
          <span className="text-bad">The crawl failed{crawl.error ? `: ${crawl.error}` : '.'}</span>
          <Button size="sm" variant="secondary" onClick={() => onStart(true)}>Crawl again</Button>
        </>
      ) : (
        <>
          <span className="text-muted tnum">Crawled {relTime(crawl.finishedAt ?? crawl.createdAt)} · cached until {clock(crawl.expiresAt)}</span>
          <Button size="sm" variant="secondary" onClick={() => onStart(true)}>Crawl again</Button>
        </>
      )}
      {error && <span className="basis-full text-bad">{error}</span>}
    </div>
  );
}

// ---------------------------------------------------------------- the form

interface Draft { schedule: SiteSchedule; weekday: number; monthday: number; hour: number; exclude: string; maxPages: string; maxFindings: string; categories: SiteFindingCategory[]; instructions: string }
const draftOf = (s: SiteReviewSettings): Draft => ({
  schedule: s.schedule, weekday: s.weekday, monthday: s.monthday, hour: s.hour, exclude: s.exclude.join('\n'), maxPages: String(s.maxPages),
  maxFindings: s.maxFindings === null ? '' : String(s.maxFindings), categories: s.categories, instructions: s.instructions ?? '',
});
const lines = (t: string) => t.split('\n').map((l) => l.trim()).filter(Boolean);

function SetupForm({ settings }: { settings: SiteReviewSettings }) {
  const { project } = useProject();
  const owner = project.role === 'owner';
  const toast = useToast();
  const save = useSaveSiteReviewSettings(project.id);
  const crawl = useSiteCrawl(project.id);
  const start = useStartCrawl(project.id);
  const [x, setX] = useState<Draft>(() => draftOf(settings));
  const set = (p: Partial<Draft>) => setX({ ...x, ...p });
  const tz = browserTz();

  const patterns = useMemo(() => lines(x.exclude), [x.exclude]);
  const patternError = useMemo(() => { try { validGlobs(patterns); return null; } catch (e) { return (e as Error).message; } }, [patterns]);
  const globs = useMemo(() => { try { return compileGlobs(patterns); } catch { return []; } }, [patterns]);
  const pages = crawl.data?.pages ?? [];
  const included = pages.filter((p) => !excluded(p.path, globs) && !walled(p)).length;
  const walledCount = pages.filter((p) => !excluded(p.path, globs) && walled(p)).length;

  const maxPages = Number(x.maxPages);
  const maxOk = Number.isInteger(maxPages) && maxPages >= 5 && maxPages <= 100;
  const maxFindings = x.maxFindings.trim() === '' ? null : Number(x.maxFindings);
  const findingsOk = maxFindings === null || (Number.isInteger(maxFindings) && maxFindings >= 1 && maxFindings <= 100);
  const problem = patternError ?? (!maxOk ? 'Max pages is a whole number from 5 to 100' : !findingsOk ? 'New findings per review is a whole number from 1 to 100, or empty for no limit' : !x.categories.length ? 'Pick at least one category' : x.instructions.length > 4000 ? 'Instructions are at most 4000 characters' : null);
  const base = draftOf(settings);
  const dirty = JSON.stringify({ ...x, exclude: patterns }) !== JSON.stringify({ ...base, exclude: lines(base.exclude) }) || (x.schedule !== 'off' && settings.tz !== tz);

  const addPattern = (p: string) => setX((d) => ({ ...d, exclude: lines(d.exclude).includes(p) ? d.exclude : [...lines(d.exclude), p].join('\n') }));
  const submit = () => {
    const body: Partial<SiteReviewSettingsInput> = {
      schedule: x.schedule, weekday: x.weekday, monthday: x.monthday, hour: x.hour, tz, exclude: validGlobs(patterns), maxPages, maxFindings, categories: x.categories, instructions: x.instructions.trim() || null,
    };
    save.mutate(body, {
      onSuccess: () => toast({ title: 'Site review settings saved', tone: 'good' }),
      onError: (er) => toast({ title: 'Couldn’t save', body: (er as Error).message, tone: 'bad' }),
    });
  };
  const ro = !owner;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="Site" sub="WGO picks the project’s public site every day: the public address with the most pageviews." />
        <p className="px-4 pb-4 text-[12.5px] text-muted">
          Reviews open <span className="font-mono text-[11.5px] text-fg">{settings.origin}</span> and run on {settings.model.label}, the model the GitHub Agent uses.
          {settings.nextRunAt ? <> The next scheduled review is {new Date(settings.nextRunAt).toLocaleString([], { weekday: 'long', hour: '2-digit', minute: '2-digit' })}.</> : x.schedule === 'off' ? ' No reviews are scheduled.' : null}
        </p>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader title="Pages to leave out" sub="Left out of crawls and reviews. Add patterns below, or use “Exclude” on a group of pages." />
        <CrawlBar crawl={crawl.data} pending={start.isPending} error={start.isError ? (start.error as Error).message : crawl.isError ? (crawl.error as Error).message : null} onStart={(force) => start.mutate(force)} />
        <div className="grid gap-4 px-4 pb-4 md:grid-cols-[minmax(0,20rem)_1fr]">
          <div className="space-y-1.5">
            <Field label="Exclude patterns, one per line">
              <textarea className="field min-h-[7rem] font-mono text-[12px]" spellCheck={false} placeholder={'/tag/**\n/search?*\n*?page=*'} value={x.exclude} readOnly={ro} onChange={(e) => set({ exclude: e.target.value })} />
            </Field>
            {patternError ? <p className="text-[12px] text-bad">{patternError}</p> : patterns.length > MAX_EXCLUDES - 5 ? <p className="text-[12px] text-faint">{patterns.length} of {MAX_EXCLUDES} patterns.</p> : null}
          </div>
          <div className="space-y-1 text-[12px] leading-relaxed text-muted">
            <p><span className="font-mono text-[11.5px] text-fg">*</span> matches one path segment, <span className="font-mono text-[11.5px] text-fg">**</span> matches anything.</p>
            <p><span className="font-mono text-[11.5px] text-fg">/blog/**</span> leaves out <span className="font-mono text-[11.5px]">/blog</span> and everything below it.</p>
            <p>A pattern that doesn’t start with <span className="font-mono text-[11.5px] text-fg">/</span> matches anywhere in the path and query, e.g. <span className="font-mono text-[11.5px] text-fg">*?page=*</span> leaves out <span className="font-mono text-[11.5px]">/blog?page=2</span>.</p>
          </div>
        </div>
        {crawl.isPending ? <div className="p-4"><Skeleton className="h-24" /></div>
          : pages.length > 0 && (
            <>
              <div className="flex items-center gap-3 border-t border-line/60 px-4 py-2 text-[12px] text-muted">
                <span className="font-medium text-fg tnum">{included} of {pages.length} pages included</span>
                <span className="text-faint">Most visited first, views over 14 days.</span>
              </div>
              {walledCount > 0 && (
                <p className="border-t border-line/60 px-4 py-2 text-[12px] leading-relaxed text-muted">
                  {walledCount} page{walledCount === 1 ? '' : 's'} sent the crawler to sign in. WGO reviews the site as a signed-out visitor sees it, so reviews skip {walledCount === 1 ? 'it' : 'them'}.
                  Excluding the signed-in part of the site (for example <span className="font-mono text-[11.5px] text-fg">/app/**</span>) keeps it out of crawls too.
                </p>
              )}
              <PageTree pages={pages} globs={globs} patterns={patterns} canEdit={!ro} addPattern={addPattern} />
            </>
          )}
      </Card>

      <Card>
        <CardHeader title="Schedule" sub={`Times are in your time zone (${tz}).`} />
        <div className="flex flex-wrap items-end gap-3 px-4 pb-4">
          <Segmented<SiteSchedule> value={x.schedule} onChange={(v) => !ro && set({ schedule: v })} options={[{ value: 'off', label: 'Off' }, { value: 'daily', label: 'Daily' }, { value: 'weekly', label: 'Weekly' }, { value: 'monthly', label: 'Monthly' }]} />
          {x.schedule === 'weekly' && (
            <Field label="Day"><select className="field !w-auto" disabled={ro} value={x.weekday} onChange={(e) => set({ weekday: Number(e.target.value) })}>{WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</select></Field>
          )}
          {x.schedule === 'monthly' && (
            <Field label="Day of the month"><select className="field !w-auto" disabled={ro} value={x.monthday} onChange={(e) => set({ monthday: Number(e.target.value) })}>{Array.from({ length: 28 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}</option>)}</select></Field>
          )}
          {x.schedule !== 'off' && (
            <Field label="Time"><select className="field !w-auto" disabled={ro} value={x.hour} onChange={(e) => set({ hour: Number(e.target.value) })}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hhmm(h)}</option>)}</select></Field>
          )}
        </div>
        <p className="border-t border-line/60 px-4 py-2.5 text-[12px] text-muted">
          To hear when a review is done, in Slack or at a webhook, <a className="text-accent hover:underline" href={`#/p/${project.id}/triggers?new=1&kind=site_review`}>create a trigger</a> that fires when a site review finishes.
        </p>
      </Card>

      <Card>
        <CardHeader title="What a review covers" />
        <div className="space-y-4 px-4 pb-4">
          <div className="grid max-w-[36rem] gap-4 sm:grid-cols-2">
            <Field label="Pages per review" hint="5 to 100, most visited first. More pages cost more.">
              <input className="field tnum" type="number" min={5} max={100} value={x.maxPages} readOnly={ro} onChange={(e) => set({ maxPages: e.target.value })} />
            </Field>
            <Field label="New findings per review" hint="1 to 100, the most important first; empty for no limit. Earlier findings seen again don’t count.">
              <input className="field tnum" type="number" min={1} max={100} placeholder="No limit" value={x.maxFindings} readOnly={ro} onChange={(e) => set({ maxFindings: e.target.value })} />
            </Field>
          </div>
          <fieldset className="space-y-1.5">
            <legend className="mb-1 text-[11.5px] font-medium text-muted">Report on</legend>
            {SITE_FINDING_CATEGORIES.map((c) => (
              <label key={c} className="flex items-baseline gap-2 text-[12.5px]">
                <input type="checkbox" className="h-3.5 w-3.5 translate-y-[2px] cursor-pointer accent-[var(--accent)]" disabled={ro} checked={x.categories.includes(c)}
                  onChange={(e) => set({ categories: e.target.checked ? SITE_FINDING_CATEGORIES.filter((k) => k === c || x.categories.includes(k)) : x.categories.filter((k) => k !== c) })} />
                <span className="font-medium">{CATEGORY_LABEL[c]}</span><span className="text-faint">{CATEGORY_HINT[c]}</span>
              </label>
            ))}
          </fieldset>
          <Field label="Instructions for the agent" hint={`House style, spelling, things to ignore. ${x.instructions.length} of 4000 characters.`}>
            <textarea className="field min-h-[5.5rem] text-[12.5px]" maxLength={4000} readOnly={ro} placeholder={'Use British English. Our product is called "Acme Shop", never "ACME".'} value={x.instructions} onChange={(e) => set({ instructions: e.target.value })} />
          </Field>
        </div>
      </Card>

      <div className="flex flex-wrap items-center gap-3">
        {owner ? (
          <>
            <Button variant="primary" disabled={!dirty || !!problem || save.isPending} onClick={submit}>{save.isPending ? 'Saving…' : 'Save'}</Button>
            {dirty && <Button variant="ghost" onClick={() => setX(draftOf(settings))}>Discard changes</Button>}
            {problem && dirty && <span className="text-[12px] text-bad">{problem}</span>}
            {settings.updatedBy && !dirty && <span className="text-[12px] text-faint">Last saved by {settings.updatedBy}{settings.updatedAt ? ` ${relTime(settings.updatedAt)}` : ''}.</span>}
          </>
        ) : <span className="text-[12.5px] text-muted">Only project owners can change these settings.</span>}
      </div>
    </div>
  );
}

/** Setup tab. Remounts after a save, so the form starts from what's stored. */
export function Setup({ settings }: { settings: SiteReviewSettings }) {
  return <SetupForm key={settings.updatedAt ?? 'none'} settings={settings} />;
}
