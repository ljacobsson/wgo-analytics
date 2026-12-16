/** Path globs (`/pricing`, `/docs/*`) as surveys and feature flags use them: `*` matches anything. */
export const glob = (p: string) => new RegExp('^' + p.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
/** No globs: every page. */
export const pathMatches = (paths: string[], path: string) => !paths.length || paths.some((p) => glob(p).test(path))
