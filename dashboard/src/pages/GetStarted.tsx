import { useEffect, useMemo, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Brain, Check, Code2, FileCode2, PartyPopper, Undo2, Users } from 'lucide-react';
import type { ServiceRow, StatsResponse } from '../api/contract';
import { api } from '../api/client';
import { useAdsSetup, useAiSearchSettings, useFixSettings, useGoals, useMe, useMembers, useRecordingSettings, useSearchSetup, useSlackSetup, useTriggers, useUptime } from '../api/hooks';
import { markStep, setHandled, skipStep, undoStep, useGuideState } from '../lib/getStarted';
import { useProject } from '../lib/project';
import { pageHref, useRoute } from '../lib/router';
import { resolveRange } from '../lib/time';
import { cn } from '../lib/format';
import { PageIcon } from '../shell/icons';
import { Button, Card, Skeleton } from '../ui/kit';

/**
 * Get started: what to set up to get the most out of WGO, one step per feature that needs something from you, each
 * written as "If you want …, then …" with a link to where it's set up. Steps check themselves off when WGO can see
 * they're done; the rest can be skipped or marked as done (lib/getStarted). Until every step is handled, the menu
 * shows Get started on top with the number of steps left.
 */

type Group = 'Start here' | 'Know when something breaks' | 'Let AI do the work' | 'Go deeper';
const GROUPS: Group[] = ['Start here', 'Know when something breaks', 'Let AI do the work', 'Go deeper'];

export interface Step {
  id: string;
  group: Group;
  icon: ReactNode;
  /** completes "If you want …," */
  want: string;
  /** completes "then …." (the link) */
  then: string;
  detail: string;
  action: string;
  href: string;
  external?: boolean;
  /** true/false: WGO checked; null: it can't tell, so it can be marked as done; undefined: still loading */
  done: boolean | null | undefined;
  /** false: needs a project owner or an admin (`who`) */
  canAct: boolean;
  who?: string;
  /** half-way there, e.g. Slack is connected but no trigger uses it */
  note?: string;
}

const icon = (id: string) => <PageIcon id={id} size={17} />;
/** Waits for a query: undefined while it loads, false when it failed (it's then shown as not done). */
const check = <T,>(q: { data?: T; isError: boolean; isPending: boolean; fetchStatus?: string }, f: (d: T) => boolean): boolean | undefined =>
  q.data !== undefined ? f(q.data) : q.isError ? false : q.isPending && q.fetchStatus === 'idle' ? false : undefined;

/** Has the project received anything in the last 30 days: browser events of any kind (bots and localhost too), or spans. */
function useReceived(pid: string, enabled: boolean) {
  return useQuery({
    queryKey: ['get-started', 'received', pid] as const,
    enabled,
    queryFn: async ({ signal }) => {
      // the window ends now on every fetch: the menu mounts this before the snippet is installed, and a window fixed
      // then would never contain the first event, however often it's asked again
      const r = resolveRange(new URLSearchParams('range=30d'), Date.now());
      const p = { from: r.from, to: r.to };
      const [stats, services] = await Promise.all([
        api<StatsResponse>(`/api/projects/${pid}/stats`, { params: { ...p, compare: '0', bots: '1', dev: '1' }, signal }),
        api<ServiceRow[]>(`/api/projects/${pid}/services`, { params: p, signal }).catch(() => [] as ServiceRow[]),
      ]);
      return { events: stats.totals.events, services: services.length };
    },
    staleTime: 60_000,
    // a new project: look again until the first event arrives, so the first step checks itself off
    refetchInterval: (q) => (q.state.data?.events ? false : 30_000),
  });
}

/** The steps that apply to this project and to you (admins also see the ones only they can turn on). */
export function useGetStartedSteps(enabled = true): Step[] {
  const { project } = useProject();
  const pid = project.id;
  const route = useRoute();
  const me = useMe();
  const admin = !!me.data?.admin;
  const f = me.data?.features;
  const owner = project.role === 'owner';
  const href = (page: string, extra: Record<string, string> = {}) => '#' + pageHref(pid, page, route.params, extra);
  const range30 = useMemo(() => resolveRange(new URLSearchParams('range=30d'), Date.now()), [pid]); // eslint-disable-line react-hooks/exhaustive-deps

  // the hooks below can't all be switched off, so the menu only mounts this while the guide isn't handled
  const received = useReceived(pid, enabled);
  const goals = useGoals(pid);
  const members = useMembers(pid);
  const triggers = useTriggers(pid);
  const slack = useSlackSetup(pid);
  const uptime = useUptime(pid, range30, enabled);
  const recordings = useRecordingSettings(pid);
  const search = useSearchSetup(pid);
  const showAgent = !!f?.fixAgent || admin;
  const fix = useFixSettings(pid, enabled && !!f?.fixAgent);
  const showAi = !!f?.aiSearch || admin;
  const ai = useAiSearchSettings(pid, enabled && !!f?.aiSearch);
  const showAds = !!f?.googleAds || admin;
  const ads = useAdsSetup(pid, enabled && showAds);
  const showMcp = !!f?.mcp || admin;

  if (!me.data) return [];
  const slackOn = !!slack.data?.workspaces.length;
  const steps: Array<Step | false> = [
    {
      id: 'snippet', group: 'Start here', icon: <Code2 size={17} strokeWidth={1.8} />,
      want: 'to see who visits your site and what they do',
      then: 'add the WGO snippet to your site',
      detail: 'One script tag in your <head>. Pageviews, clicks, errors and Web Vitals show up within seconds of the next visit.',
      action: 'Get the snippet', href: href('settings', { section: 'install' }),
      done: check(received, (d) => d.events > 0 || d.services > 0), canAct: true,
    },
    {
      id: 'goals', group: 'Start here', icon: icon('goals'),
      want: 'to know how many visitors sign up, buy or book',
      then: 'define a conversion goal',
      detail: 'Pick the page, click or custom event that counts as a conversion. Every report then shows conversion rates, and you can see where people drop off.',
      action: 'Create a goal', href: href('goals'),
      done: check(goals, (d) => d.length > 0), canAct: true,
    },
    {
      id: 'team', group: 'Start here', icon: <Users size={17} strokeWidth={1.8} />,
      want: 'your team to see the same numbers',
      then: 'invite them to this project',
      detail: 'They get access the next time they sign in with that email address.',
      action: 'Invite people', href: href('settings', { section: 'members' }),
      done: check(members, (d) => d.length > 1), canAct: owner, who: 'a project owner',
    },
    {
      id: 'alerts', group: 'Know when something breaks', icon: icon('triggers'),
      want: 'a Slack message when something breaks or a number moves',
      then: 'connect Slack and create a trigger',
      detail: 'Triggers fire on new errors, when a number crosses a line ("no pageviews in 30 minutes") or when it’s unusual for the time of day. Webhooks work too.',
      action: slackOn ? 'Create a trigger' : 'Connect Slack', href: href('triggers'),
      done: check(triggers, (d) => d.length > 0), canAct: true,
      note: slackOn && triggers.data?.length === 0 ? 'Slack is connected. Create a trigger that sends to it.' : undefined,
    },
    {
      id: 'uptime', group: 'Know when something breaks', icon: icon('uptime'),
      want: 'to know the moment your site goes down',
      then: 'add an uptime check',
      detail: 'WGO calls your URL every minute from the cloud, and a trigger can tell you when it fails.',
      action: 'Add a check', href: href('uptime'),
      done: check(uptime, (d) => d.length > 0), canAct: true,
    },
    {
      id: 'sourcemaps', group: 'Know when something breaks', icon: <FileCode2 size={17} strokeWidth={1.8} />,
      want: 'error stack traces that point at your own code, not minified bundles',
      then: 'upload source maps from your build',
      detail: 'One command in CI after each deploy. WGO can’t see whether your build does this, so mark it as done when it does.',
      action: 'Set up uploads', href: href('settings', { section: 'sourcemaps' }),
      done: null, canAct: owner, who: 'a project owner',
    },
    showAgent && {
      id: 'github-agent', group: 'Let AI do the work', icon: icon('fix-agent'),
      want: 'AI to fix errors and open pull requests for you',
      then: f?.fixAgent ? 'connect the GitHub Agent to your repository' : 'turn on the GitHub Agent and connect your repository',
      detail: 'The agent reads the error, the trace and your code, makes the fix and opens a pull request for you to review. It can run by itself on new errors.',
      action: f?.fixAgent ? 'Connect GitHub' : 'Turn it on', href: href('fix-agent'),
      done: f?.fixAgent ? check(fix, (d) => d.installed && d.enabled && d.repos.length > 0) : false,
      canAct: f?.fixAgent ? owner : admin, who: f?.fixAgent ? 'a project owner' : 'an admin',
      note: f?.fixAgent && fix.data?.installed && !fix.data.repos.length ? 'The GitHub App is installed. Pick the repository to fix.' : undefined,
    },
    showAi && {
      id: 'ai-search', group: 'Let AI do the work', icon: icon('ai-search'),
      want: 'to know what ChatGPT, Claude and Gemini tell people about your brand',
      then: f?.aiSearch ? 'set up AI search with your brand and the questions to ask' : 'add your AI provider keys and turn on AI search',
      detail: f?.aiSearch
        ? 'WGO asks the assistants your questions on a schedule and shows how often you’re mentioned, next to which competitors, and what to change.'
        : 'Add an OpenAI, Anthropic or Gemini API key with a monthly budget. Projects then choose the questions the assistants are asked.',
      action: f?.aiSearch ? 'Set up AI search' : 'Add keys', href: href('ai-search', { tab: 'setup' }),
      done: f?.aiSearch ? check(ai, (d) => d.enabled && d.available.length > 0) : false,
      canAct: f?.aiSearch ? owner : admin, who: f?.aiSearch ? 'a project owner' : 'an admin',
      note: f?.aiSearch && ai.data && !ai.data.available.length ? 'No AI provider has a key yet. An admin adds them on the same page.' : undefined,
    },
    showMcp && {
      id: 'mcp', group: 'Let AI do the work', icon: icon('mcp'),
      want: 'to ask Claude, ChatGPT or Cursor about your analytics in plain words',
      then: f?.mcp ? 'connect your AI assistant over MCP' : 'turn on MCP and connect your AI assistant',
      detail: '“Why did signups drop yesterday?” Your assistant then reads errors, traces and goals itself. WGO can’t see which assistants you connected, so mark it as done.',
      action: f?.mcp ? 'Connect an assistant' : 'Turn it on', href: href('mcp'),
      done: f?.mcp ? null : false, canAct: f?.mcp ? true : admin, who: 'an admin',
    },
    {
      id: 'recordings', group: 'Go deeper', icon: icon('recordings'),
      want: 'to watch how real visitors use your site',
      then: 'turn on session recordings',
      detail: 'Replays of visits, with form values never recorded. Choose the share of sessions and a daily limit.',
      action: 'Turn on recordings', href: href('recordings'),
      done: check(recordings, (d) => d.settings.enabled), canAct: owner, who: 'a project owner',
    },
    {
      id: 'search-console', group: 'Go deeper', icon: icon('search'),
      want: 'to see which Google searches bring you visitors',
      then: 'connect Google Search Console',
      detail: 'Queries, impressions and positions next to the visits and conversions they bring.',
      action: 'Connect', href: href('search'),
      done: check(search, (d) => !!d.connection), canAct: search.data ? search.data.canManage : owner, who: 'a project owner',
    },
    showAds && {
      id: 'google-ads', group: 'Go deeper', icon: icon('google-ads'),
      want: 'to see what your Google Ads spend brings in',
      then: 'connect Google Ads',
      detail: 'Cost per campaign next to the visits and conversions WGO measured, and suggestions on where to move budget.',
      action: 'Connect', href: href('google-ads'),
      done: check(ads, (d) => !!d.connection), canAct: ads.data ? ads.data.canManage : owner, who: 'a project owner',
    },
    {
      id: 'otel', group: 'Go deeper', icon: icon('traces'),
      want: 'to follow a click from the browser down to your database',
      then: 'send OpenTelemetry traces from your backend',
      detail: 'Point any OpenTelemetry exporter at WGO with your write key. Traces, logs and metrics join up with the page and visitor that started them.',
      action: 'Read the guide', href: '#/docs/opentelemetry', external: true,
      done: check(received, (d) => d.services > 0), canAct: true,
    },
    {
      id: 'llm', group: 'Go deeper', icon: <Brain size={17} strokeWidth={1.8} />,
      want: 'to see what your LLM calls cost, which users and pages cause them, and what was said',
      then: 'send LLM telemetry from your app',
      detail: 'Spend, tokens, latency and conversations for the AI SDK, Convex and Strands Agents, by model, user and the click that started the call. WGO can’t tell your LLM spans from other traces here, so mark it as done.',
      action: 'Read the guide', href: '#/docs/llm', external: true,
      done: null, canAct: true,
    },
  ];
  return steps.filter((s): s is Step => !!s);
}

/** Done, skipped or marked as done. */
const isHandled = (s: Step, skipped: string[], marked: string[]) => s.done === true || skipped.includes(s.id) || marked.includes(s.id);
/** Steps you could do yourself (and ones that are done anyway). */
const counted = (s: Step) => s.canAct || s.done === true;

export function useGuideProgress(steps: Step[]) {
  const { project } = useProject();
  const g = useGuideState(project.id);
  const mine = steps.filter(counted);
  const handled = mine.filter((s) => isHandled(s, g.skipped, g.marked)).length;
  const loaded = steps.length > 0 && steps.every((s) => s.done !== undefined);
  return { total: mine.length, handled, left: mine.length - handled, loaded, state: g };
}

/**
 * The menu's Get started item, on top while the guide isn't handled: highlighted, with the steps left. It marks the
 * guide handled once nothing is left, which moves the item down next to Settings.
 */
export function GetStartedNav({ active, collapsed, href }: { active: boolean; collapsed: boolean; href: string }) {
  const { project } = useProject();
  const steps = useGetStartedSteps();
  const p = useGuideProgress(steps);
  useEffect(() => { if (p.loaded && p.total > 0 && p.left === 0) setHandled(project.id, true); }, [p.loaded, p.left, p.total, project.id]);
  const label = p.loaded ? `Get started: ${p.left} step${p.left === 1 ? '' : 's'} left` : 'Get started';
  return (
    <a href={href} title={collapsed ? label : undefined} aria-label={label}
      className={cn('group relative flex items-center gap-2.5 rounded-lg border px-2.5 py-[7px] text-[13px] font-medium transition-all duration-150',
        active ? 'border-accent/45 bg-accent/18 text-fg' : 'border-accent/30 bg-accent/10 text-fg hover:border-accent/50 hover:bg-accent/15',
        collapsed && 'justify-center px-0')}>
      <span className="text-accent"><PageIcon id="get-started" /></span>
      {!collapsed && <span>Get started</span>}
      {!collapsed && p.loaded && <span className="ml-auto flex items-center gap-1.5 text-[11.5px] text-muted tnum"><ProgressRing value={p.total ? p.handled / p.total : 0} />{p.left} left</span>}
      {collapsed && <i className="pulse-dot absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-accent" />}
    </a>
  );
}

function ProgressRing({ value, size = 14 }: { value: number; size?: number }) {
  const r = (size - 3) / 2, c = 2 * Math.PI * r;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--line-strong)" strokeWidth={2} />
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinecap="round" strokeDasharray={`${c * value} ${c}`} />
    </svg>
  );
}

export function GetStartedPage() {
  const { project } = useProject();
  const steps = useGetStartedSteps();
  const p = useGuideProgress(steps);
  const { skipped, marked, handled } = p.state;
  const pct = p.total ? Math.round((p.handled / p.total) * 100) : 0;
  const allSet = p.loaded && p.left === 0;

  return (
    <div className="mx-auto max-w-[920px] space-y-6">
      <Card className="p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 max-w-[600px]">
            <h2 className="text-[20px] font-semibold tracking-tight">{allSet ? 'You’re all set' : 'Get the most out of WGO'}</h2>
            <p className="mt-1.5 text-[13.5px] leading-relaxed text-muted">
              {allSet
                ? 'Every step is done or skipped, so this page has left the top of the menu. It stays next to Settings if you want to come back.'
                : 'Each step turns on another part of WGO. Do the ones that matter to you and skip the rest. Steps check themselves off when WGO sees they’re set up.'}
            </p>
          </div>
          {allSet && <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-good/15 text-good"><PartyPopper size={20} /></span>}
        </div>
        <div className="mt-5 flex items-center gap-3">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--line)]">
            <div className="h-full rounded-full grad-bg transition-[width] duration-500" style={{ width: `${p.loaded ? pct : 0}%` }} />
          </div>
          <span className="shrink-0 text-[12.5px] text-muted tnum">{p.loaded ? `${p.handled} of ${p.total} done` : 'Checking…'}</span>
        </div>
        {p.loaded && !allSet && (
          <div className="mt-3 text-[12px] text-faint">
            {handled
              ? <>Hidden from the top of the menu. <button className="text-accent hover:underline cursor-pointer" onClick={() => setHandled(project.id, false)}>Show it there again</button></>
              : <>Shown at the top of the menu until every step is done or skipped. <button className="text-muted underline decoration-dotted underline-offset-2 hover:text-fg cursor-pointer" onClick={() => setHandled(project.id, true)}>Hide it from there now</button></>}
          </div>
        )}
      </Card>

      {GROUPS.map((group) => {
        const rows = steps.filter((s) => s.group === group);
        if (!rows.length) return null;
        return (
          <section key={group} className="space-y-2">
            <h3 className="px-1 text-[13px] font-medium text-muted">{group}</h3>
            <Card className="divide-y divide-line/70 overflow-hidden">
              {rows.map((s) => <StepRow key={s.id} s={s} skipped={skipped.includes(s.id)} marked={marked.includes(s.id)} />)}
            </Card>
          </section>
        );
      })}
      {!steps.length && <div className="space-y-3">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>}
    </div>
  );
}

function StepRow({ s, skipped, marked }: { s: Step; skipped: boolean; marked: boolean }) {
  const { project } = useProject();
  const done = s.done === true;
  const settled = done || skipped || marked;
  const link = { href: s.href, ...(s.external ? { target: '_blank', rel: 'noreferrer' } : {}) };
  return (
    <div className={cn('flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-start sm:gap-4 sm:px-5', settled && 'bg-[color-mix(in_srgb,var(--hl)_50%,transparent)]')}>
      <div className="flex min-w-0 flex-1 items-start gap-3.5">
        <span className={cn('mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-full transition-colors',
          done || marked ? 'bg-good/15 text-good' : skipped ? 'bg-[var(--hl)] text-faint' : 'bg-accent/12 text-accent')}>
          {done || marked ? <Check size={17} strokeWidth={2.2} /> : s.icon}
        </span>
        <div className={cn('min-w-0 flex-1', skipped && 'opacity-60')}>
          <p className="text-[14px] leading-snug text-fg">If you want {s.want},</p>
          <p className="text-[14px] leading-snug text-fg">then <a {...link} className="font-medium text-accent hover:underline">{s.then}</a>.</p>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">{s.detail}</p>
          {s.note && !done && <p className="mt-1.5 text-[12.5px] text-fg">{s.note}</p>}
          {!s.canAct && !done && <p className="mt-1.5 text-[12px] text-faint">Only {s.who} can set this up. Send them this page, or skip it.</p>}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2 pl-[50px] sm:pl-0 sm:pt-0.5">
        {s.done === undefined ? <Skeleton className="h-8 w-28" />
          : done ? <span className="flex items-center gap-1.5 px-1 text-[12.5px] font-medium text-good"><Check size={14} />Done</span>
            : settled ? <>
              <span className="text-[12.5px] text-faint">{marked ? 'Marked as done' : 'Skipped'}</span>
              <Button variant="ghost" size="sm" onClick={() => undoStep(project.id, s.id)}><Undo2 size={13} />Undo</Button>
            </> : <>
              <Button variant="ghost" size="sm" onClick={() => skipStep(project.id, s.id)}>Not now</Button>
              {s.done === null && s.canAct && <Button variant="ghost" size="sm" onClick={() => markStep(project.id, s.id)}><Check size={13} />Mark as done</Button>}
              <a {...link} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-[var(--hl)] px-3 py-1.5 text-[12.5px] font-medium transition-colors hover:border-[var(--line-strong)] hover:bg-[var(--line)]">{s.action}<ArrowRight size={13} /></a>
            </>}
      </div>
    </div>
  );
}
