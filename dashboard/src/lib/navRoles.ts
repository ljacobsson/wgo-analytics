import { useSyncExternalStore } from 'react';

/**
 * The menu's role filter: someone picks what they do ("Developer", "Marketing", …) and the menu shows only the pages
 * that role uses. Kept per browser and across projects, since it describes the person rather than the project. Every
 * page stays reachable through ⌘K, and the page that's open always shows in the menu.
 */
export const ROLES = [
  { id: 'all', label: 'All roles', hint: 'Every page' },
  { id: 'developer', label: 'Developer', hint: 'Errors, releases, traces and logs' },
  { id: 'analyst', label: 'Product analyst', hint: 'Events, flows, goals and retention' },
  { id: 'marketing', label: 'Marketing', hint: 'Search, ads, outreach and goals' },
  { id: 'designer', label: 'UX designer', hint: 'Recordings, clicks, surveys and flows' },
] as const;
export type Role = (typeof ROLES)[number]['id'];
type Filtered = Exclude<Role, 'all'>;

/** The roles each menu page is for. A page that isn't listed is shown to every role. */
const PAGE_ROLES: Record<string, Filtered[]> = {
  events: ['developer', 'analyst'],
  clicks: ['analyst', 'marketing', 'designer'],
  recordings: ['developer', 'analyst', 'designer'],
  flows: ['analyst', 'marketing', 'designer'],
  goals: ['analyst', 'marketing'],
  search: ['marketing'],
  'google-ads': ['marketing'],
  'ai-search': ['marketing'],
  outreach: ['marketing'],
  'company-context': ['marketing'],
  competitors: ['marketing'],
  retention: ['analyst'],
  surveys: ['analyst', 'marketing', 'designer'],
  experiments: ['analyst', 'marketing', 'designer'],
  flags: ['developer', 'analyst'],
  'site-review': ['marketing', 'designer'],
  errors: ['developer'],
  network: ['developer'],
  releases: ['developer'],
  uptime: ['developer'],
  lighthouse: ['developer', 'marketing', 'designer'],
  architecture: ['developer'],
  traces: ['developer'],
  llm: ['developer', 'analyst'],
  logs: ['developer'],
  metrics: ['developer'],
  sql: ['developer', 'analyst'],
  datasets: ['developer', 'analyst'],
  triggers: ['developer', 'analyst'],
  mcp: ['developer', 'analyst'],
  'agent-workspace': ['developer', 'designer'],
  'agent-activity': ['developer'],
  'pull-requests': ['developer'],
  'fix-agent': ['developer'],
};

export const pageForRole = (id: string, role: Role): boolean => role === 'all' || !PAGE_ROLES[id] || PAGE_ROLES[id].includes(role);

const KEY = 'wgo.navRole';
const EVENT = 'wgo-nav-role';

function read(): Role {
  try {
    const v = localStorage.getItem(KEY);
    return ROLES.some((r) => r.id === v) ? (v as Role) : 'all';
  } catch { return 'all'; }
}

export function setNavRole(role: Role): void {
  try { localStorage.setItem(KEY, role); } catch { /* private mode: nothing to remember */ }
  window.dispatchEvent(new Event(EVENT));
}

const subscribe = (cb: () => void) => {
  window.addEventListener(EVENT, cb);
  window.addEventListener('storage', cb); // other tabs
  return () => { window.removeEventListener(EVENT, cb); window.removeEventListener('storage', cb); };
};

export const useNavRole = (): Role => useSyncExternalStore(subscribe, read);
