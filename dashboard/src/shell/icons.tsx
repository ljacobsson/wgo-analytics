import { Bot, GitPullRequest, LayoutDashboard, PanelsTopLeft, Radio, MousePointerClick, Bug, Globe, ListTree, Waypoints, ScrollText, LineChart, Settings, Smartphone, BellRing, Tv, Target, Sparkles, MonitorPlay, Rocket, Activity, Wallet, Repeat2, Split, Database, MessageSquareText, ScanSearch, Search, BotMessageSquare, Megaphone, Gauge } from 'lucide-react';
const MAP = { overview: LayoutDashboard, dashboards: PanelsTopLeft, live: Radio, clicks: MousePointerClick, errors: Bug, network: Globe, events: ListTree, goals: Target, triggers: BellRing, traces: Waypoints, logs: ScrollText, metrics: LineChart, settings: Settings, widget: Smartphone, kiosks: Tv, mcp: Sparkles, recordings: MonitorPlay, releases: Rocket, uptime: Activity, costs: Wallet, 'fix-agent': Bot, 'pull-requests': GitPullRequest, retention: Repeat2, flows: Split, sql: Database, surveys: MessageSquareText, 'site-review': ScanSearch, search: Search, 'google-ads': Megaphone, 'ai-search': BotMessageSquare, lighthouse: Gauge } as const;
export function PageIcon({ id, size = 16 }: { id: string; size?: number }) {
  const I = MAP[id as keyof typeof MAP] ?? LayoutDashboard;
  return <I size={size} strokeWidth={1.8} />;
}
