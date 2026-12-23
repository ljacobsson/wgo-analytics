import { ArrowLeft } from 'lucide-react';
import type { Project } from '../api/contract';
import { SCRATCHPAD } from '../api/contract';
import { ProjectCtx } from '../lib/project';
import { SessionDetail } from './devSessions/Detail';
import { SessionList } from './devSessions/List';
import { Frame } from './Workspace';

/**
 * Agent workspace: development sessions that people and their AI assistants share (backend/src/lib/devSessions/). Most of
 * the work happens in the assistants, over MCP; here people see where things stand, answer questions and send a session
 * to the GitHub Agent.
 */
export function AgentWorkspacePage({ sub }: { sub?: string }) {
  return sub ? <SessionDetail key={sub} id={sub} /> : <SessionList />;
}

/**
 * The Scratchpad (#/scratchpad): the signed-in person's sessions that belong to no project. The same pages, with the
 * Scratchpad in the place of a project. `home` is the project whose menu is around it.
 */
export function ScratchpadPage({ sub, home, projects, email }: { sub?: string; home: Project | null; projects: Project[]; email: string }) {
  const project = { ...home, id: SCRATCHPAD.id, name: SCRATCHPAD.name, role: 'owner', workspaceId: null } as Project;
  return <ProjectCtx.Provider value={{ project, projects, email, home }}><AgentWorkspacePage sub={sub} /></ProjectCtx.Provider>;
}

/** The Scratchpad for someone without a project: there is no menu to put around it. */
export function ScratchpadAlone({ sub, email }: { sub?: string; email: string }) {
  return (
    <Frame email={email} back={<a href="#/" className="flex items-center gap-1.5 text-[12.5px] text-muted hover:text-fg"><ArrowLeft size={14} />Set up a project</a>}>
      <h1 className="mb-4 text-[22px] font-semibold tracking-tight">{SCRATCHPAD.name}</h1>
      <ScratchpadPage sub={sub} home={null} projects={[]} email={email} />
    </Frame>
  );
}
