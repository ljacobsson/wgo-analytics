import { useState } from 'react';
import { useFeatures } from '../api/hooks';
import { useMcpGrants, useRevokeMcpGrant, useSetWorkspaceMcp } from '../api/mcp';
import { useProjectWorkspace, useWorkspaces, workspacesMode } from '../api/workspaces';
import type { McpGrant, Workspace } from '../api/contract';
import { McpSwitchCard } from './InstallAdmin';
import { KeyRound, Lock, PlugZap, ShieldCheck, Sparkles } from 'lucide-react';
import { getConfig } from '../api/config';
import { relTime } from '../lib/format';
import { MCP_TOOLS } from '../lib/mcpTools';
import { useProject } from '../lib/project';
import { CodeBlock } from '../ui/CodeBlock';
import { Button, Card, CardHeader, CopyButton, EmptyState, Mono, Segmented, Switch, useToast } from '../ui/kit';

type Client = 'claude-code' | 'claude' | 'vscode' | 'cursor' | 'other';
const CLIENTS: Array<{ value: Client; label: string }> = [
  { value: 'claude-code', label: 'Claude Code' }, { value: 'claude', label: 'Claude app' }, { value: 'vscode', label: 'VS Code' },
  { value: 'cursor', label: 'Cursor' }, { value: 'other', label: 'Other' },
];


export function Steps({ items }: { items: React.ReactNode[] }) {
  return (
    <ol className="space-y-3">
      {items.map((item, i) => (
        <li key={i} className="flex gap-3 text-[13px] leading-relaxed text-muted">
          <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full grad-bg text-[11.5px] font-bold text-white">{i + 1}</span>
          <div className="min-w-0 flex-1 space-y-2 pt-0.5">{item}</div>
        </li>))}
    </ol>
  );
}

function Instructions({ client, url, local }: { client: Client; url: string; local: boolean }) {
  const signIn = local
    ? <>The local dev server doesn’t ask you to sign in: the assistant acts as the dev user.</>
    : <>Your browser opens WGO, where you approve the assistant{workspacesMode() ? ' for the workspaces it may use' : ''}, then sign in with your WGO account and you’re connected.</>;
  switch (client) {
    case 'claude-code':
      return <Steps items={[
        <>Add the server from a terminal:<CodeBlock lang="sh" code={`claude mcp add --transport http wgo ${url}`} /></>,
        <>In Claude Code, run <Mono>/mcp</Mono>, pick <b className="text-fg">wgo</b> and choose <b className="text-fg">Authenticate</b>. {signIn}</>,
        <>Ask away. Add <Mono>--scope user</Mono> to the command to use WGO in every project, not just this directory.</>,
      ]} />;
    case 'claude':
      return <Steps items={[
        <>In Claude (web or desktop), open <b className="text-fg">Settings → Connectors</b> and click <b className="text-fg">Add custom connector</b>.</>,
        <>Name it <b className="text-fg">WGO</b> and paste this URL:<UrlBox url={url} /></>,
        <>Click <b className="text-fg">Connect</b>. {signIn}</>,
        <>In a chat, turn WGO on from the tools menu.{local && <span className="block text-[12px] text-warn">Claude connects from the internet, so it can’t reach a server on localhost. Use Claude Code or VS Code for local development.</span>}</>,
      ]} />;
    case 'vscode':
      return <Steps items={[
        <>Add this to <Mono>.vscode/mcp.json</Mono> in your workspace (or run <b className="text-fg">MCP: Add Server…</b> from the Command Palette, choose HTTP and paste the URL):
          <CodeBlock lang="js" wrap={false} code={`{\n  "servers": {\n    "wgo": {\n      "type": "http",\n      "url": "${url}"\n    }\n  }\n}`} /></>,
        <>Click <b className="text-fg">Start</b> above the server in <Mono>mcp.json</Mono>. {signIn}</>,
        <>Open Copilot Chat in <b className="text-fg">Agent</b> mode; WGO’s tools are listed under the tools button.</>,
      ]} />;
    case 'cursor':
      return <Steps items={[
        <>Add this to <Mono>~/.cursor/mcp.json</Mono> (every project) or <Mono>.cursor/mcp.json</Mono> (this project):
          <CodeBlock lang="js" wrap={false} code={`{\n  "mcpServers": {\n    "wgo": {\n      "url": "${url}"\n    }\n  }\n}`} /></>,
        <>Open <b className="text-fg">Cursor Settings → MCP</b> and click <b className="text-fg">Connect</b> next to wgo. {signIn}</>,
        <>Ask in the Agent chat.</>,
      ]} />;
    case 'other':
      return <Steps items={[
        <>WGO is a remote MCP server over <b className="text-fg">Streamable HTTP</b>:<UrlBox url={url} /></>,
        local
          ? <>Locally there is no authentication: any client can connect.</>
          : <>It uses <b className="text-fg">OAuth 2.1</b> with dynamic client registration: clients that support MCP authorization discover the sign-in page from the URL themselves. There’s no API key to configure.</>,
        <>The assistant acts as you: it reads data and can change settings such as goals, dashboards and flags where you can.</>,
      ]} />;
  }
}

function UrlBox({ url }: { url: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-line bg-[var(--hl)] px-3 py-2">
      <Mono className="min-w-0 flex-1 truncate text-fg">{url}</Mono>
      <CopyButton text={url} />
    </div>
  );
}

/** In Workspaces mode: the workspace's own switch (owners and admins flip it; everyone sees it). */
function WorkspaceMcpCard({ w }: { w: Workspace }) {
  const set = useSetWorkspaceMcp(w.id);
  const toast = useToast();
  const admin = w.role !== 'member';
  const inPlan = w.features.mcp !== false;
  const flip = (on: boolean) => set.mutate(on, {
    onSuccess: () => toast({ title: on ? `AI assistants can use ${w.name}` : `AI assistants are off for ${w.name}`, body: on ? 'Members approve each assistant themselves.' : 'Approved assistants can’t reach its projects any more.', tone: 'good' }),
    onError: (er) => toast({ title: 'Couldn’t change it', body: (er as Error).message, tone: 'bad' }),
  });
  return (
    <Card>
      <CardHeader title={`AI assistants in ${w.name}`} sub={admin ? 'Workspace owners and admins can change this.' : 'A workspace owner or admin can change this.'}
        right={admin && inPlan ? <Switch checked={w.mcpEnabled} onChange={(v) => !set.isPending && flip(v)} label={<span className="text-[12.5px] text-fg">{set.isPending ? 'Changing…' : w.mcpEnabled ? 'On' : 'Off'}</span>} />
          : <span className="text-[12.5px] text-muted">{inPlan && w.mcpEnabled ? 'On' : 'Off'}</span>} />
      <div className="flex gap-2.5 px-4 pb-4 text-[12.5px] leading-relaxed text-muted">
        <ShieldCheck size={15} className="mt-0.5 shrink-0 text-accent" />
        <p>
          {inPlan
            ? <>While it’s on, members can connect AI assistants to this workspace’s projects. Each person approves each assistant on a WGO page that names it, and picks the workspaces it may use. Turning it off cuts every assistant off from this workspace at once.</>
            : <>This workspace’s plan doesn’t include AI assistants. An owner can change the plan.</>}
        </p>
      </div>
    </Card>
  );
}

function GrantRow({ g, names, onRevoke, busy, who }: { g: McpGrant; names: Map<string, string>; onRevoke: () => void; busy: boolean; who?: boolean }) {
  const where = g.workspaceIds === null ? 'All your projects' : g.workspaceIds.map((id) => names.get(id) ?? 'A workspace').join(', ');
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
      <div className="flex-fill">
        <div className="break-words text-[13px] font-medium text-fg">{g.clientName}{who && <span className="font-normal text-muted"> · {g.email}</span>}</div>
        <div className="mt-0.5 break-words text-[12px] text-muted">
          {g.redirectHost === 'localhost' ? `On ${who ? 'their' : 'your'} computer` : g.redirectHost} · {where} · approved {relTime(g.createdAt)}{g.lastUsedAt ? `, last used ${relTime(g.lastUsedAt)}` : ', not used yet'}
        </div>
      </div>
      <Button size="sm" disabled={busy} onClick={onRevoke}>{who ? 'Remove access' : 'Disconnect'}</Button>
    </li>
  );
}

/** The assistants you approved, and (workspace owners and admins) everyone's in this workspace. */
function ConnectedApps({ w }: { w: Workspace | null }) {
  const mine = useMcpGrants();
  const admin = !!w && w.role !== 'member';
  const theirs = useMcpGrants(w?.id, admin);
  const revoke = useRevokeMcpGrant();
  const toast = useToast();
  const names = new Map(useWorkspaces().map((x) => [x.id, x.name]));
  const run = (g: McpGrant, opts: { workspace?: string; email?: string }, done: string) =>
    revoke.mutate({ clientId: g.clientId, ...opts }, {
      onSuccess: () => toast({ title: done, body: 'It can’t reach this data any more (within a minute).', tone: 'good' }),
      onError: (er) => toast({ title: 'Couldn’t do that', body: (er as Error).message, tone: 'bad' }),
    });
  const others = (theirs.data ?? []).filter((g) => !(mine.data ?? []).some((m) => m.clientId === g.clientId && m.email === g.email));
  return (
    <Card>
      <CardHeader title="Connected apps" sub="AI assistants you approved. Disconnecting one cuts it off; to use it again, approve it again." />
      {mine.isLoading ? <p className="px-4 pb-4 text-[12.5px] text-muted">Loading…</p>
        : !mine.data?.length ? <p className="px-4 pb-4 text-[12.5px] text-muted">None yet. When you connect an assistant, WGO asks you to approve it, and it shows up here.</p>
        : <ul className="divide-y divide-line border-t border-line">{mine.data.map((g) => <GrantRow key={g.clientId} g={g} names={names} busy={revoke.isPending} onRevoke={() => run(g, {}, `${g.clientName} is disconnected`)} />)}</ul>}
      {admin && others.length > 0 && (
        <>
          <div className="border-t border-line px-4 pb-2 pt-4 text-[12.5px] font-medium text-fg">Others in {w!.name}</div>
          <ul className="divide-y divide-line border-t border-line">
            {others.map((g) => <GrantRow key={`${g.clientId}|${g.email}`} g={g} names={names} who busy={revoke.isPending}
              onRevoke={() => run(g, { workspace: w!.id, email: g.email }, `${g.clientName} can’t use ${w!.name} any more`)} />)}
          </ul>
        </>
      )}
    </Card>
  );
}

export function McpPage() {
  const { project } = useProject();
  const config = getConfig();
  const url = config.mcpUrl;
  const features = useFeatures();
  const w = useProjectWorkspace();
  const local = !!config.devEmail;
  const [client, setClient] = useState<Client>(() => (localStorage.getItem('wgo.mcpClient') as Client) || 'claude-code');
  const pick = (c: Client) => { setClient(c); localStorage.setItem('wgo.mcpClient', c); };

  if (!url || !features.mcp) {
    return (
      <div className="space-y-4">
        <McpSwitchCard />
        <Card>
          <EmptyState icon={<Sparkles size={22} />} title="MCP is turned off on this WGO">
            {!url ? <>This WGO was deployed without an MCP address. Deploy it again to get one.</>
              : workspacesMode() ? <>The people who run this WGO turn it on for everyone. AI assistants then connect at <Mono>/mcp</Mono> on the dashboard’s address.</>
              : <>An admin turns it on on this page. AI assistants then connect at <Mono>/mcp</Mono> on the dashboard’s address.</>}
          </EmptyState>
        </Card>
      </div>
    );
  }
  if (w && !(w.mcpEnabled && w.features.mcp !== false)) {
    return (
      <div className="space-y-4">
        <McpSwitchCard />
        <WorkspaceMcpCard w={w} />
        <ConnectedApps w={w} />
      </div>
    );
  }

  const examples = [
    `How did traffic to ${project.name} this week compare with last week?`,
    `Which JavaScript errors in ${project.name} hit the most sessions today, and on which pages?`,
    `How are the conversion goals in ${project.name} doing over the last 7 days?`,
    'Find the slowest traces from the last hour and explain where the time goes.',
  ];

  return (
    <div className="space-y-4">
      <McpSwitchCard />
      {w && <WorkspaceMcpCard w={w} />}
      <p className="max-w-[860px] text-[13px] leading-relaxed text-muted">
        Connect Claude, VS Code, Cursor or any other MCP client to WGO and ask about traffic, conversions, errors, traces and metrics in plain
        language. The assistant looks up the numbers itself, so there are no screenshots to paste.
      </p>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <Card>
          <CardHeader title="Connect your assistant" sub={<span className="inline-flex items-center gap-1.5">Server URL <Mono className="text-muted">{url}</Mono></span>}
            right={<CopyButton text={url} />} />
          <div className="space-y-4 px-4 pb-5">
            <div className="overflow-x-auto"><Segmented value={client} onChange={pick} options={CLIENTS} /></div>
            <Instructions client={client} url={url} local={local} />
          </div>
        </Card>
        <div className="space-y-4">
          <Card>
            <CardHeader title="What it can see" />
            <ul className="space-y-2.5 px-4 pb-4 text-[12.5px] leading-relaxed text-muted">
              <li className="flex gap-2.5"><KeyRound size={15} className="mt-0.5 shrink-0 text-accent" />You approve each assistant on a WGO page that names it, then sign in with your WGO account. There’s no API key to copy or leak.</li>
              <li className="flex gap-2.5"><Lock size={15} className="mt-0.5 shrink-0 text-accent" />Only projects you’re a member of{workspacesMode() ? ', in the workspaces you approved it for' : ''}: the same data you see here, and it can change what you can change.</li>
              <li className="flex gap-2.5"><PlugZap size={15} className="mt-0.5 shrink-0 text-accent" />To disconnect, use Connected apps below.</li>
            </ul>
          </Card>
          <Card>
            <CardHeader title="Try asking" />
            <ul className="space-y-1.5 px-4 pb-4">
              {examples.map((e) => (
                <li key={e} className="group flex items-start gap-2 rounded-lg border border-line bg-[var(--hl)] px-3 py-2 text-[12.5px]">
                  <span className="min-w-0 flex-1">{e}</span>
                  <span className="opacity-0 transition-opacity group-hover:opacity-100"><CopyButton text={e} /></span>
                </li>))}
            </ul>
          </Card>
        </div>
      </div>
      <Card>
        <CardHeader title="Tools" sub={`${MCP_TOOLS.reduce((n, g) => n + g.tools.length, 0)} tools; the assistant picks which to call`} />
        <div className="grid grid-cols-1 gap-x-8 gap-y-4 px-4 pb-4 md:grid-cols-2">
          {MCP_TOOLS.map((g) => (
            <div key={g.group}>
              <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-faint">{g.group}</div>
              <div className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
                {g.tools.map(([name, what]) => <div key={name} className="contents"><Mono className="text-[12px] text-fg">{name}</Mono><span className="text-[12.5px] text-muted">{what}</span></div>)}
              </div>
            </div>))}
        </div>
      </Card>
      <ConnectedApps w={w} />
    </div>
  );
}
