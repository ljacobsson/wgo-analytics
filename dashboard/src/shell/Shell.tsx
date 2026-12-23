import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronsUpDown, Check, Plus, LayoutGrid, Search, RefreshCw, Sun, Moon, NotebookPen, BookOpen, LogOut, PanelLeft, History, Menu, X, UserRound, ChevronDown, Users } from 'lucide-react';
import { LogoLockup, LogoMark } from '../ui/Logo';
import { NAV_GROUPS, PAGES, useProject } from '../lib/project';
import { navigate, pageHref, useRoute } from '../lib/router';
import { resolveRange, TimeCtx, type TimeRange } from '../lib/time';
import { prefetchPage, useCollection, useMe, useNavBadges } from '../api/hooks';
import { CollectionPausedBanner } from '../pages/Budgets';
import { PageIcon } from './icons';
import { PullRequestCount } from '../pages/PullRequests';
import { NavBadge } from './NavBadge';
import { isNavBadgePage, markSeen, useSeenParams } from '../lib/navSeen';
import { TimePicker } from './TimePicker';
import { CommandPalette } from './CommandPalette';
import { UpdateNotice } from './UpdateNotice';
import { InstallNotice } from './InstallNotice';
import { projectsHref } from '../pages/Projects';
import { ProjectAvatar } from '../ui/ProjectAvatar';
import { ShowOnKioskButton } from '../kiosk/ShowOnKiosk';
import { signOut } from '../auth/cognito';
import { Kbd, Switch } from '../ui/kit';
import { cn } from '../lib/format';
import type { NavBadgePage } from '../api/contract';
import { useLive } from '../live/store';
import { recordVisit, useFrequentPages } from '../lib/frequentPages';
import { useGuideState } from '../lib/getStarted';
import { GetStartedNav } from '../pages/GetStarted';
import { ROLES, pageForRole, setNavRole, useNavRole } from '../lib/navRoles';
import { DemoCtx, isDemo, isDemoPage } from '../lib/demo';
import { FeatureCard } from '../demo/FeatureCard';
import { useProjectWorkspace, useWorkspaces, workspacesMode } from '../api/workspaces';
import { PausedNote, workspaceHref } from '../pages/Workspace';
import { useFeatures } from '../api/hooks';
import type { Project } from '../api/contract';

const DOCS_URL = 'https://wgo-analytics.com/docs/';

export function useTheme() {
  const [t, setT] = useState<'dark' | 'light'>(() => (document.documentElement.dataset.theme as 'dark' | 'light') || 'dark');
  const toggle = () => {
    const n = t === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = n; localStorage.setItem('wgo.theme', n); setT(n);
  };
  return [t, toggle] as const;
}

/** Projects by workspace (Workspaces mode), in the workspaces' order; one group of all of them otherwise. */
function useProjectGroups(projects: Project[]): Array<{ id: string | null; name: string; projects: Project[] }> {
  const workspaces = useWorkspaces();
  if (!workspacesMode() || !workspaces.length) return [{ id: null, name: '', projects }];
  const known = new Set(workspaces.map((w) => w.id));
  const groups = workspaces.map((w) => ({ id: w.id as string | null, name: w.name, projects: projects.filter((p) => p.workspaceId === w.id) })).filter((g) => g.projects.length);
  const rest = projects.filter((p) => !p.workspaceId || !known.has(p.workspaceId));
  return rest.length ? [...groups, { id: null, name: 'Shared with you', projects: rest }] : groups;
}

function ProjectSwitcher({ collapsed }: { collapsed: boolean }) {
  const { project, projects } = useProject();
  const groups = useProjectGroups(projects);
  const workspace = useProjectWorkspace();
  const route = useRoute();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', h); return () => document.removeEventListener('mousedown', h);
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-2.5 rounded-xl border border-line bg-[var(--hl)] p-2 text-left transition-colors hover:border-[var(--line-strong)] cursor-pointer">
        <ProjectAvatar project={project} size="sm" />
        {!collapsed && <><span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium">{project.name}</span><span className="block truncate text-[11px] text-faint">{workspace?.name ?? project.role}</span></span><ChevronsUpDown size={14} className="text-faint" /></>}
      </button>
      {open && (
        <div className="anim-pop absolute left-0 top-12 z-40 w-60 rounded-xl border border-line bg-[var(--raised)] p-1.5 shadow-2xl">
          <button onClick={() => { setOpen(false); navigate(projectsHref(route.params)); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-muted hover:bg-[var(--hl)] hover:text-fg cursor-pointer"><LayoutGrid size={14} />All projects</button>
          <button onClick={() => { setOpen(false); navigate('/scratchpad'); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-muted hover:bg-[var(--hl)] hover:text-fg cursor-pointer"><NotebookPen size={14} />Scratchpad</button>
          <div className="my-1 border-t border-line" />
          {groups.map((g, i) => (
            <div key={g.id ?? 'none'}>
              {groups.length > 1 && <div className={cn('px-2.5 pb-0.5 text-[11.5px] font-medium text-faint', i > 0 && 'mt-1.5')}>{g.name}</div>}
              {g.projects.map((p) => (
                <button key={p.id} onClick={() => { setOpen(false); navigate(`/p/${p.id}/overview`); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] hover:bg-[var(--hl)] cursor-pointer">
                  <span className="flex-1 truncate">{p.name}</span>{p.id === project.id && <Check size={14} className="text-accent" />}
                </button>
              ))}
            </div>
          ))}
          <div className="my-1 border-t border-line" />
          {workspace && <button onClick={() => { setOpen(false); navigate(workspaceHref(workspace.id)); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-muted hover:bg-[var(--hl)] hover:text-fg cursor-pointer"><Users size={14} />{workspace.name} settings</button>}
          <button onClick={() => { setOpen(false); navigate('/new'); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-muted hover:bg-[var(--hl)] hover:text-fg cursor-pointer"><Plus size={14} />New project…</button>
        </div>
      )}
    </div>
  );
}

/** The demo project in the menu: its name and site, nothing to switch to. */
function DemoProject({ collapsed }: { collapsed: boolean }) {
  const { project } = useProject();
  const host = useContext(DemoCtx)?.state?.host;
  return (
    <div title={collapsed ? project.name : undefined} className={cn('flex items-center gap-2.5 rounded-xl border border-line bg-[var(--hl)] p-2', collapsed && 'justify-center')}>
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg grad-bg text-[12px] font-bold text-white">{project.name.slice(0, 1).toUpperCase()}</span>
      {!collapsed && <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium">{project.name}</span><span className="block truncate text-[11px] text-faint">{host ?? 'Demo'}</span></span>}
    </div>
  );
}

/** Picks whose menu to show: a role keeps only the pages it uses (see navRoles). */
function RolePicker({ collapsed }: { collapsed: boolean }) {
  const role = useNavRole();
  const current = ROLES.find((r) => r.id === role) ?? ROLES[0];
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', h); document.addEventListener('keydown', k);
    return () => { document.removeEventListener('mousedown', h); document.removeEventListener('keydown', k); };
  }, [open]);
  const label = role === 'all' ? 'Menu: every page' : `Menu for: ${current.label}`;
  return (
    <div ref={ref} className="relative mt-2">
      <button onClick={() => setOpen(!open)} title={collapsed ? label : undefined} aria-label={label} aria-haspopup="listbox" aria-expanded={open}
        className={cn('flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors hover:bg-[var(--hl)] cursor-pointer', role === 'all' ? 'text-faint hover:text-muted' : 'text-muted hover:text-fg', collapsed && 'justify-center px-0')}>
        <UserRound size={14} className={cn('shrink-0', role !== 'all' && 'text-accent')} />
        {!collapsed && <><span className="min-w-0 flex-1 truncate">{current.label}</span><ChevronDown size={13} className="text-faint" /></>}
      </button>
      {open && (
        <div role="listbox" aria-label="Show the menu for" className="anim-pop absolute left-0 top-9 z-40 w-64 rounded-xl border border-line bg-[var(--raised)] p-1.5 shadow-2xl">
          <div className="px-2.5 pb-1 pt-1 text-[12px] font-medium text-faint">Show the menu for</div>
          {ROLES.map((r) => (
            <button key={r.id} role="option" aria-selected={r.id === role} onClick={() => { setNavRole(r.id); setOpen(false); }}
              className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--hl)] cursor-pointer">
              <span className="min-w-0 flex-1"><span className="block text-[13px]">{r.label}</span><span className="block text-[11.5px] text-faint">{r.hint}</span></span>
              {r.id === role && <Check size={14} className="mt-0.5 text-accent" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function LiveDot() {
  const live = useLive();
  const c = live.status === 'connected' ? 'bg-good' : 'bg-warn';
  return <i title={`Live: ${live.status}`} className={cn('ml-auto h-1.5 w-1.5 rounded-full', c, live.status !== 'connected' && 'pulse-dot')} />;
}

export function Shell({ page, children }: { page: string; children: ReactNode }) {
  const { project, email } = useProject();
  const me = useMe(); // Costs is for admins only
  const route = useRoute();
  const qc = useQueryClient();
  const collection = useCollection(project.id);
  const demo = isDemo();
  const demoRun = useContext(DemoCtx);
  const [theme, toggleTheme] = useTheme();
  const [cmdOpen, setCmdOpen] = useState(false);
  const [auto, setAuto] = useState(false);
  const [tick, setTick] = useState(0);
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 1180px)').matches);
  const [forceOpen, setForceOpen] = useState<boolean | null>(null);
  useEffect(() => {
    const m = window.matchMedia('(max-width: 1180px)');
    const h = () => { setNarrow(m.matches); setForceOpen(null); };
    m.addEventListener('change', h); return () => m.removeEventListener('change', h);
  }, []);
  // Phones get the sidebar as a slide-in menu instead of a permanent rail.
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 767px)').matches);
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => {
    const m = window.matchMedia('(max-width: 767px)');
    const h = () => { setMobile(m.matches); setNavOpen(false); };
    m.addEventListener('change', h); return () => m.removeEventListener('change', h);
  }, []);
  useEffect(() => { setNavOpen(false); }, [route.raw]);
  const collapsed = mobile ? false : forceOpen === null ? narrow : !forceOpen;

  const paramsKey = route.params.toString();
  const picked = useMemo(() => resolveRange(route.params, Date.now()), [paramsKey, tick, page]); // eslint-disable-line react-hooks/exhaustive-deps
  // a finished demo shows its run's window, a shared replay the run up to where the replay is (demo/replay.ts)
  const fixedRange = demoRun?.range;
  const range = fixedRange ?? picked;
  useEffect(() => { if (!auto) return; const t = setInterval(() => setTick((x) => x + 1), 15_000); return () => clearInterval(t); }, [auto]);
  const refresh = () => { setTick((x) => x + 1); void qc.invalidateQueries(); };
  const timeCtx = useMemo(() => ({ range, refresh, auto, setAuto }), [range, auto]); // eslint-disable-line react-hooks/exhaustive-deps

  // While the demo's visitors browse, the pages refetch every few seconds so their data shows up as it arrives. The
  // recording being watched is left alone: reloading it would restart the player.
  const demoActive = !!demoRun?.active;
  useEffect(() => {
    if (!demoActive) return;
    const t = setInterval(() => {
      setTick((x) => x + 1);
      void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'recording' && q.queryKey[0] !== 'demo-state' });
    }, 5000);
    return () => clearInterval(t);
  }, [demoActive, qc]);

  // keyboard: cmd+k, g <key>
  useEffect(() => {
    let gAt = 0;
    const h = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setCmdOpen((o) => !o); return; }
      const t = e.target as HTMLElement;
      if (t.closest('input,textarea,select,[contenteditable]') || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'g') { gAt = Date.now(); return; }
      if (gAt && Date.now() - gAt < 1200) {
        gAt = 0;
        const target = e.key === 's' && !demo ? 'settings' : PAGES.find((p) => p.key === e.key)?.id;
        if (target && (!demo || isDemoPage(target))) navigate(pageHref(project.id, target, route.params));
      }
    };
    window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h);
  }, [project.id, paramsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const title = page === 'report' ? 'Website Experience Report' : page === 'settings' ? 'Settings' : page === 'get-started' ? 'Get started' : page === 'widget' ? 'Mobile widget' : page === 'kiosks' ? 'Kiosks' : page === 'costs' ? 'Costs' : page === 'usage' ? 'Usage' : page === 'fix-agent' ? 'GitHub Agent' : page === 'pull-requests' ? 'Pull requests' : page === 'agent-activity' ? 'Agent activity' : page === 'agent-workspace' ? (route.segments[0] === 'scratchpad' ? 'Scratchpad' : 'Agent workspace') : page === 'mcp' ? 'AI assistants (MCP)' : page === 'workspaces' ? 'Workspaces' : PAGES.find((p) => p.id === page)?.label ?? '';
  // Pages outside PAGES that sit in the "Connect" section, after Triggers.
  const connectExtras: [string, string][] = [['mcp', 'AI assistants (MCP)'], ['kiosks', 'Kiosks'], ['widget', 'Mobile widget']];
  // The agents' pages, in their own section before Connect: the development sessions people and assistants share, and
  // the GitHub Agent's: what it did, its pull requests, its configuration (admins see that before it's on, to turn it on).
  const features = useFeatures(); // the install's switches and, in Workspaces mode, what the project's workspace allows
  const workspace = useProjectWorkspace();
  const agentOn = features.fixAgent || demo;
  const agentItems: [string, string][] = [
    ['agent-workspace', 'Workspace'],
    ...(agentOn ? [['agent-activity', 'Activity'], ['pull-requests', 'Pull requests']] as Array<[string, string]> : []),
    ...((agentOn || me.data?.admin) ? [['fix-agent', 'Configuration'] as [string, string]] : []),
  ];
  // Google Ads is in the menu even before the install has a Google app and a developer token: its Setup tab says how
  // to add them. Only a workspace whose plan leaves it out hides it.
  const allSections: Array<{ group: string; items: [string, string][] }> = NAV_GROUPS.flatMap((g) => [
    ...(g === 'Connect' && agentItems.length ? [{ group: 'Agents', items: agentItems }] : []),
    {
      group: g,
      items: [...PAGES.filter((p) => p.group === g && (demo || p.id !== 'site-review' || features.siteReview || (me.data?.admin && (!workspace || workspace.features.siteReview))) && (demo || p.id !== 'google-ads' || !workspace || workspace.limits.features.googleAds !== false)
        && (demo || !workspace || ((p.id !== 'outreach' || workspace.features.outreach) && (p.id !== 'recordings' || workspace.features.recordings)))).map((p) => [p.id, p.label] as [string, string]), ...(g === 'Connect' ? connectExtras : [])],
    },
  ]);
  // a demo's Website Experience Report, right after the overview
  if (demo) {
    const home = allSections.find((x) => x.group === 'Home');
    home?.items.splice(home.items.findIndex(([id]) => id === 'overview') + 1, 0, ['report', 'Experience report']);
  }
  // The chosen role's pages only; the open page stays in the menu even when the role doesn't use it.
  const role = useNavRole();
  const sections = allSections
    .map((s) => ({ ...s, items: s.items.filter(([id]) => demo || id === page || pageForRole(id, role)) }))
    .filter((s) => s.items.length > 0);
  // The most visited menu items, repeated at the top of the menu (they stay in their own section too). Overview is
  // left out: it's where a project opens, so it would always be on top, and it's already first in the menu.
  useEffect(() => { if (page !== 'overview') recordVisit(page); }, [page]);
  const menuItems = sections.flatMap((s) => s.items);
  const frequentIds = useFrequentPages(menuItems.map(([id]) => id).filter((id) => id !== 'overview'));
  // (not in a demo, where most of the menu is there to show what WGO has)
  const frequent = demo ? [] : menuItems.filter(([id]) => frequentIds.includes(id));
  // Get started sits on top of the menu, highlighted, until every step is done or skipped; then next to Settings
  const guideHandled = useGuideState(project.id).handled || demo;

  // The menu's indicators: what's new on a page since it was last opened (opening it and leaving it mark it seen;
  // the open page shows none), and uptime checks that are down now.
  const badges = useNavBadges(project.id, useSeenParams(project.id)).data;
  useEffect(() => {
    if (!isNavBadgePage(page)) return;
    const pid = project.id;
    markSeen(pid, page);
    return () => markSeen(pid, page);
  }, [page, project.id]);
  const badgeFor = (id: string): { n: number; label: string; tone?: 'bad' } | null => {
    if (!badges) return null;
    if (id === 'uptime') return { n: badges.uptimeDown, label: plural(badges.uptimeDown, 'uptime check', 'down'), tone: 'bad' };
    if (!isNavBadgePage(id) || id === page) return null;
    const n = badges.new[id];
    return { n, label: plural(n, NEW_LABELS[id][0], NEW_LABELS[id][1]) };
  };
  const anyBadge = menuItems.some(([id]) => (badgeFor(id)?.n ?? 0) > 0);

  // A demo shows every page in the menu; the ones it doesn't include are greyed out, and on hover (or tap) a card shows
  // the page and what it does (demo/FeatureCard.tsx)
  const [lockedTip, setLockedTip] = useState<{ id: string; anchor: DOMRect } | null>(null);
  const tipTimer = useRef<ReturnType<typeof setTimeout>>(undefined); // a tap's card goes away by itself
  const showLockedTip = (id: string, el: HTMLElement) => setLockedTip({ id, anchor: el.getBoundingClientRect() });
  const navItem = (id: string, label: string) => demo && !isDemoPage(id) ? (
    <span key={id} role="link" aria-disabled="true" tabIndex={0} aria-label={`${label}: not included in the demo`}
      onPointerEnter={(e) => e.pointerType === 'mouse' && showLockedTip(id, e.currentTarget)} onPointerLeave={(e) => e.pointerType === 'mouse' && setLockedTip(null)}
      onFocus={(e) => showLockedTip(id, e.currentTarget)} onBlur={() => setLockedTip(null)}
      onClick={(e) => { showLockedTip(id, e.currentTarget); clearTimeout(tipTimer.current); tipTimer.current = setTimeout(() => setLockedTip(null), 6000); }}
      className={cn('flex cursor-not-allowed select-none items-center gap-2.5 rounded-lg px-2.5 py-[7px] text-[13px] font-medium text-faint opacity-45', collapsed && 'justify-center px-0')}>
      <PageIcon id={id} />
      {!collapsed && <span>{label}</span>}
    </span>
  ) : (
    <a key={id} href={'#' + pageHref(project.id, id, route.params)} title={collapsed ? label : undefined}
      onMouseEnter={() => prefetchPage(qc, project.id, id, range)}
      className={cn('group relative flex items-center gap-2.5 rounded-lg px-2.5 py-[7px] text-[13px] font-medium transition-all duration-150', page === id ? 'bg-accent/14 text-fg' : 'text-muted hover:bg-[var(--hl)] hover:text-fg', collapsed && 'justify-center px-0')}>
      {page === id && <i className="absolute left-0 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r grad-bg" />}
      <span className={page === id ? 'text-accent' : 'text-faint group-hover:text-muted'}><PageIcon id={id} /></span>
      {!collapsed && <span>{label}</span>}
      {!collapsed && id === 'live' && <LiveDot />}
      {id === 'pull-requests' && <PullRequestCount collapsed={collapsed} />}
      {(() => { const b = badgeFor(id); return b && <NavBadge n={b.n} label={b.label} tone={b.tone === 'bad' ? 'bad' : 'new'} collapsed={collapsed} />; })()}
    </a>
  );

  return (
    <TimeCtx.Provider value={timeCtx}>
      <div className="bg-atmos flex h-full">
        {mobile && navOpen && <div className="anim-fade fixed inset-0 z-40 bg-black/50 backdrop-blur-[2px]" onClick={() => setNavOpen(false)} />}
        <aside className={cn('z-30 flex shrink-0 flex-col border-r border-line backdrop-blur-xl',
          mobile ? cn('fixed inset-y-0 left-0 z-50 w-[260px] max-w-[85vw] bg-[var(--raised)] p-3 shadow-2xl transition-transform duration-200', navOpen ? 'translate-x-0' : '-translate-x-full')
            : cn('relative bg-[color-mix(in_srgb,var(--bg)_88%,transparent)] transition-[width] duration-200', collapsed ? 'w-[60px] p-2' : 'w-[232px] p-3'))}>
          <div className={cn('mb-4 flex items-center px-1 pt-1', collapsed ? 'justify-center' : 'justify-between')}>
            {demo ? <span>{collapsed ? <LogoMark /> : <LogoLockup size={32} />}</span> : <a href={'#' + projectsHref(route.params)} title="All projects">{collapsed ? <LogoMark /> : <LogoLockup size={32} />}</a>}
            {mobile ? <button onClick={() => setNavOpen(false)} className="rounded-md p-1 text-faint hover:text-fg cursor-pointer" title="Close menu"><X size={17} /></button>
              : !collapsed && <button onClick={() => setForceOpen(false)} className="rounded-md p-1 text-faint hover:text-fg cursor-pointer" title="Collapse"><PanelLeft size={15} /></button>}
          </div>
          {demo ? <DemoProject collapsed={collapsed} /> : <><ProjectSwitcher collapsed={collapsed} /><RolePicker collapsed={collapsed} /></>}
          <nav className={cn('mt-3 flex-1 overflow-y-auto', collapsed ? 'space-y-2' : 'space-y-4')}>
            {!guideHandled && <GetStartedNav active={page === 'get-started'} collapsed={collapsed} href={'#' + pageHref(project.id, 'get-started', route.params)} />}
            {frequent.length > 0 && (
              <div>
                {!collapsed && <div className="mb-1 px-2.5 text-[12px] font-medium text-faint">Most visited</div>}
                <div className="space-y-0.5">{frequent.map(([id, label]) => navItem(id, label))}</div>
              </div>
            )}
            {sections.map(({ group, items }, i) => (
              <div key={group}>
                {(i > 0 || frequent.length > 0) && (collapsed
                  ? <div className="mx-auto mb-2 h-px w-6 bg-[var(--line-strong)]" />
                  : <div className="mb-1 px-2.5 text-[12px] font-medium text-faint">{group}</div>)}
                <div className="space-y-0.5">{items.map(([id, label]) => navItem(id, label))}</div>
              </div>
            ))}
          </nav>
          {!demo && <div className="space-y-1 border-t border-line pt-3">
            {guideHandled && navItem('get-started', 'Get started')}
            {workspace && navItem('usage', 'Usage')}
            {me.data?.admin && navItem('costs', 'Costs')}
            {me.data?.admin && workspacesMode() && navItem('workspaces', 'Workspaces')}
            {navItem('settings', 'Settings')}
            <div className={cn('flex items-center gap-2 rounded-lg px-2 py-1.5', collapsed && 'justify-center px-0')}>
              {collapsed ? (
                <button onClick={() => void signOut()} title={`Sign out (${email})`} className="text-faint hover:text-fg cursor-pointer"><LogOut size={15} /></button>
              ) : (<>
                <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-[var(--line-strong)] text-[11px] font-semibold">{email.slice(0, 1).toUpperCase()}</span>
                <span className="min-w-0 flex-1 truncate text-[12px] text-muted" title={email}>{email}</span>
                {mobile && <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" title="Docs" className="rounded-md p-1 text-faint hover:text-fg"><BookOpen size={14} /></a>}
                {mobile && <button onClick={toggleTheme} title="Toggle theme" className="rounded-md p-1 text-faint hover:text-fg cursor-pointer">{theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}</button>}
                <button onClick={() => void signOut()} title="Sign out" className="rounded-md p-1 text-faint hover:text-fg cursor-pointer"><LogOut size={14} /></button>
              </>)}
            </div>
            {collapsed && <button onClick={() => setForceOpen(true)} className="mx-auto mt-1 block rounded-md p-1 text-faint hover:text-fg cursor-pointer" title="Expand"><PanelLeft size={15} /></button>}
          </div>}
          {demo && <div className="space-y-1 border-t border-line pt-3">{navItem('get-started', 'Get started')}{navItem('settings', 'Settings')}</div>}
          {demo && collapsed && <button onClick={() => setForceOpen(true)} className="mx-auto mt-1 block rounded-md p-1 text-faint hover:text-fg cursor-pointer" title="Expand"><PanelLeft size={15} /></button>}
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="relative z-30 flex h-14 shrink-0 items-center justify-between gap-2 border-b border-line bg-[color-mix(in_srgb,var(--bg)_70%,transparent)] px-3 backdrop-blur-xl sm:gap-4 md:px-6">
            <div className="flex min-w-0 items-center gap-1.5">
              {mobile && <button onClick={() => setNavOpen(true)} title="Menu" className="relative -ml-1 grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted hover:text-fg cursor-pointer"><Menu size={19} />{anyBadge && <i className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-accent" aria-label="Something new in the menu" />}</button>}
              <h1 className="truncate text-[16px] font-semibold tracking-tight md:text-[17px]">{title}</h1>
            </div>
            <div className="flex shrink-0 items-center gap-2 md:gap-2.5">
              <button onClick={() => setCmdOpen(true)} className="hidden h-8 items-center gap-2 rounded-lg border border-line bg-[var(--hl)] pl-2.5 pr-1.5 text-[12.5px] text-faint transition-colors hover:border-[var(--line-strong)] hover:text-muted md:flex cursor-pointer">
                <Search size={14} />Jump to…<span className="ml-4 flex gap-1"><Kbd>⌘</Kbd><Kbd>K</Kbd></span>
              </button>
              {!mobile && !demo && <ShowOnKioskButton page={page} />}
              {!fixedRange && <TimePicker />}
              {!fixedRange && <div className="flex h-8 items-center gap-2 rounded-lg border border-line bg-[var(--hl)] px-1 sm:pr-2.5">
                <button onClick={refresh} title="Refresh now" className="rounded-md p-1.5 text-muted hover:text-fg cursor-pointer"><RefreshCw size={14} /></button>
                <span className="hidden sm:contents"><Switch checked={auto} onChange={setAuto} label="Auto" /></span>
              </div>}
              {!mobile && <button onClick={toggleTheme} title="Toggle theme" className="grid h-8 w-8 place-items-center rounded-lg border border-line bg-[var(--hl)] text-muted hover:text-fg cursor-pointer">{theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}</button>}
              {!mobile && <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" title="Docs" aria-label="Docs" className="grid h-8 w-8 place-items-center rounded-lg border border-line bg-[var(--hl)] text-muted hover:text-fg"><BookOpen size={15} /></a>}
            </div>
          </header>
          <main className="min-h-0 flex-1 overflow-y-auto"><div key={page} className="page-in mx-auto w-full max-w-[1680px] p-3 sm:p-4 md:p-6">{!demo && <InstallNotice admin={!!me.data?.admin} />}<RetentionNote page={page} range={range} />{workspace?.pausedReason ? <PausedNote w={workspace} compact /> : <CollectionPausedBanner pid={project.id} paused={!!collection.data?.paused} />}{children}</div></main>
        </div>
      </div>
      {lockedTip && <FeatureCard key={lockedTip.id} id={lockedTip.id} anchor={lockedTip.anchor} />}
      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} toggleTheme={toggleTheme} />
      {!demo && <UpdateNotice />}
    </TimeCtx.Provider>
  );
}

/** Each indicator's words: "3 new survey responses", "1 post to review". */
const NEW_LABELS: Record<NavBadgePage, [string, string]> = {
  'site-review': ['new site review report', ''],
  surveys: ['new survey response', ''],
  outreach: ['new post', 'to review'],
  'google-ads': ['proposed Google Ads change', 'to review'],
  'ai-search': ['new competitor suggestion', 'to review'],
  competitors: ['new competitor report', ''],
  'agent-workspace': ['development session', 'agents added to'],
};
const plural = (n: number, noun: string, after: string) => `${n > 99 ? '99+' : n} ${noun}${n === 1 ? '' : 's'}${after ? ' ' + after : ''}`;

const NO_HISTORY_PAGES = new Set(['settings', 'widget', 'live', 'mcp', 'retention', 'get-started', 'company-context', 'experiments', 'datasets', 'agent-workspace']);

/** Shown when the range reaches back past the project's raw data. */
function RetentionNote({ page, range }: { page: string; range: TimeRange }) {
  const { project } = useProject();
  const days = project.retention.days;
  if (NO_HISTORY_PAGES.has(page) || Date.parse(range.from) >= Date.now() - days * 86400e3) return null;
  const href = '#' + pageHref(project.id, 'settings', new URLSearchParams());
  return (
    <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-line bg-[var(--hl)] px-3 py-2 text-[12.5px] text-muted">
      <History size={15} className="mt-0.5 shrink-0 text-faint" />
      <p>Raw data is kept for {days} day{days === 1 ? '' : 's'}, so this range reaches past it.{' '}
        {page === 'overview'
          ? `KPIs, the events chart, top pages and breakdowns come from hourly aggregates (when no filters are set); the other panels show only the last ${days} day${days === 1 ? '' : 's'}.`
          : page === 'search'
            ? `Search Console’s numbers cover the whole range; visits, bounces and conversions only the last ${days} day${days === 1 ? '' : 's'}.`
            : `This page shows only the last ${days} day${days === 1 ? '' : 's'}.`}{' '}
        <a href={href} className="text-accent hover:underline">Retention settings</a></p>
    </div>
  );
}
