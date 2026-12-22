/**
 * What one AI assistant may reach for the person it acts for: the projects in the workspaces they approved it for on
 * the consent page (lib/mcpGrants.ts), on top of the person's own membership, which the tools check as before.
 */
export interface McpAccess {
  /** Whether project `pid`, which the person is a member of, may be used through this assistant. */
  project(pid: string): Promise<boolean>;
  /** Whether this assistant may create a project in workspace `wid` (null: outside Workspaces mode). */
  workspace(wid: string | null): Promise<boolean>;
  /** The assistant's name, for what it contributes to development sessions (agentName). */
  agent?: string;
}

/**
 * How an assistant shows in development sessions: the name its OAuth client registered with, which the person saw when
 * they approved it, without what clients append ("Claude Code (wgo)"). Registered names are free text, so one that
 * calls itself like WGO's own agent is told apart.
 */
export function agentName(registered: string | null | undefined): string {
  const name = (registered ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s*\([^()]*\)\s*$/, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!name) return 'AI assistant';
  return /^git\s*hub(\s*agent)?$/i.test(name) ? `${name} (MCP)` : name;
}

/** Local development, and tests: no consent, everything the person can see. */
export const FULL_ACCESS: McpAccess = { project: async () => true, workspace: async () => true };
