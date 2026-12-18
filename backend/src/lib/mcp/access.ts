/**
 * What one AI assistant may reach for the person it acts for: the projects in the workspaces they approved it for on
 * the consent page (lib/mcpGrants.ts), on top of the person's own membership, which the tools check as before.
 */
export interface McpAccess {
  /** Whether project `pid`, which the person is a member of, may be used through this assistant. */
  project(pid: string): Promise<boolean>;
  /** Whether this assistant may create a project in workspace `wid` (null: outside Workspaces mode). */
  workspace(wid: string | null): Promise<boolean>;
}

/** Local development, and tests: no consent, everything the person can see. */
export const FULL_ACCESS: McpAccess = { project: async () => true, workspace: async () => true };
