import { SessionDetail } from './devSessions/Detail';
import { SessionList } from './devSessions/List';

/**
 * Agent workspace: development sessions that people and their AI assistants share (backend/src/lib/devSessions/). Most of
 * the work happens in the assistants, over MCP; here people see where things stand, answer questions and send a session
 * to the GitHub Agent.
 */
export function AgentWorkspacePage({ sub }: { sub?: string }) {
  return sub ? <SessionDetail key={sub} id={sub} /> : <SessionList />;
}
