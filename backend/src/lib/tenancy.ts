/**
 * Workspaces mode (template parameter Workspaces, docs/workspaces.md): every project belongs to a workspace, people
 * are invited to a workspace rather than to single projects, each workspace brings its own AI keys and has its own
 * limits, and "admin" means the platform's operators (ADMIN_EMAILS) only. Off (the default), an install works as it
 * always has: projects with their own members, one set of install-wide settings.
 */
export const workspacesOn = (env = process.env.WORKSPACES): boolean => env === 'true';
