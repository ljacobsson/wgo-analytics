import { createContext, useContext } from 'react';
import type { Project } from '../api/contract';

export const ProjectCtx = createContext<{ project: Project; projects: Project[]; email: string }>(null as never);
export const useProject = () => useContext(ProjectCtx);

/** Sidebar sections, in order. The first one has no heading. */
export const NAV_GROUPS = ['Home', 'Behavior', 'Conversion', 'Reliability', 'Observability', 'Connect'] as const;
export type NavGroup = (typeof NAV_GROUPS)[number];
export interface PageDef { id: string; label: string; group: NavGroup; key: string; icon: string } // key: '' for no g-shortcut
export const PAGES: PageDef[] = [
  { id: 'overview', label: 'Overview', group: 'Home', key: 'o', icon: 'overview' },
  { id: 'live', label: 'Live', group: 'Home', key: 'l', icon: 'live' },
  { id: 'dashboards', label: 'Dashboards', group: 'Home', key: 'h', icon: 'dashboards' },
  { id: 'summaries', label: 'Executive summaries', group: 'Home', key: '', icon: 'summaries' },
  { id: 'events', label: 'Events', group: 'Behavior', key: 'v', icon: 'events' },
  { id: 'clicks', label: 'Clicks', group: 'Behavior', key: 'c', icon: 'clicks' },
  { id: 'recordings', label: 'Recordings', group: 'Behavior', key: 'p', icon: 'recordings' },
  { id: 'flows', label: 'User flows', group: 'Behavior', key: 'f', icon: 'flows' },
  { id: 'goals', label: 'Goals', group: 'Conversion', key: 'r', icon: 'goals' },
  { id: 'search', label: 'Google Search', group: 'Conversion', key: 'k', icon: 'search' },
  { id: 'google-ads', label: 'Google Ads', group: 'Conversion', key: 'i', icon: 'google-ads' },
  { id: 'ai-search', label: 'AI search', group: 'Conversion', key: 'j', icon: 'ai-search' },
  { id: 'outreach', label: 'Outreach', group: 'Conversion', key: '', icon: 'outreach' }, // every letter is taken: no g-shortcut
  { id: 'competitors', label: 'Competitors', group: 'Conversion', key: '', icon: 'competitors' },
  { id: 'company-context', label: 'Company context', group: 'Conversion', key: '', icon: 'company-context' },
  { id: 'retention', label: 'Retention', group: 'Conversion', key: 'b', icon: 'retention' },
  { id: 'surveys', label: 'Surveys', group: 'Conversion', key: 'y', icon: 'surveys' },
  { id: 'experiments', label: 'Experiments', group: 'Conversion', key: '', icon: 'experiments' },
  { id: 'flags', label: 'Feature flags', group: 'Conversion', key: '', icon: 'flags' },
  { id: 'site-review', label: 'Site review', group: 'Conversion', key: 'w', icon: 'site-review' },
  { id: 'errors', label: 'Errors', group: 'Reliability', key: 'e', icon: 'errors' },
  { id: 'network', label: 'Network', group: 'Reliability', key: 'n', icon: 'network' },
  { id: 'releases', label: 'Releases', group: 'Reliability', key: 'd', icon: 'releases' },
  { id: 'uptime', label: 'Uptime', group: 'Reliability', key: 'u', icon: 'uptime' },
  { id: 'lighthouse', label: 'Lighthouse', group: 'Reliability', key: 'x', icon: 'lighthouse' },
  { id: 'architecture', label: 'Architecture', group: 'Observability', key: 'z', icon: 'architecture' },
  { id: 'traces', label: 'Traces', group: 'Observability', key: 't', icon: 'traces' },
  { id: 'llm', label: 'LLM', group: 'Observability', key: '', icon: 'llm' }, // no letter left for a g-shortcut
  { id: 'logs', label: 'Logs', group: 'Observability', key: 'g', icon: 'logs' },
  { id: 'metrics', label: 'Metrics', group: 'Observability', key: 'm', icon: 'metrics' },
  { id: 'sql', label: 'SQL', group: 'Observability', key: 'q', icon: 'sql' },
  { id: 'datasets', label: 'Datasets', group: 'Observability', key: '', icon: 'datasets' },
  { id: 'triggers', label: 'Triggers', group: 'Connect', key: 'a', icon: 'triggers' },
];
