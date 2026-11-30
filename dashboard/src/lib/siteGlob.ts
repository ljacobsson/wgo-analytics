/**
 * Path globs for leaving pages out of site crawls and reviews (SiteReviewSettings.exclude). A verbatim copy of
 * backend/src/lib/siteReview/glob.ts, for the live preview on the setup tab — keep them in sync.
 *
 * Matched against a page's path with its query, e.g. "/blog/2024/hello" or "/search?q=shoes".
 * - `*` matches within one path segment (anything but "/" and "?"), `**` matches anything.
 * - A pattern ending in "/**" also matches the folder itself: "/blog/**" matches "/blog" and "/blog/a/b".
 * - A pattern that starts with "/" is matched from the start of the path; otherwise it may match anywhere,
 *   e.g. "*?page=*" matches "/blog?page=2". Patterns always run to the end of the path.
 */

export const MAX_EXCLUDES = 50;
const MAX_LEN = 200;

export function globSource(pattern: string): string {
  let p = pattern.trim();
  let tail = '';
  if (p.endsWith('/**')) {
    p = p.slice(0, -3);
    tail = '(?:/.*)?';
  }
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        re += '.*';
        i++;
      } else re += '[^/?]*';
    } else re += c.replace(/[.+^${}()|[\]\\?]/g, '\\$&');
  }
  return `${pattern.trim().startsWith('/') ? '^' : ''}${re}${tail}$`;
}

export function compileGlobs(patterns: string[]): RegExp[] {
  return patterns.filter((p) => p.trim()).map((p) => new RegExp(globSource(p)));
}

export function excluded(path: string, globs: RegExp[]): boolean {
  return globs.some((g) => g.test(path));
}

/** Clean up and check a list of patterns from settings; throws a message for the first bad one. */
export function validGlobs(v: unknown): string[] {
  if (!Array.isArray(v)) throw new Error('exclude must be a list of path patterns');
  const out = [...new Set(v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean))];
  if (out.length > MAX_EXCLUDES) throw new Error(`At most ${MAX_EXCLUDES} exclude patterns`);
  for (const p of out) {
    if (p.length > MAX_LEN) throw new Error(`Exclude patterns are at most ${MAX_LEN} characters`);
    if (/\s/.test(p)) throw new Error(`"${p}" has a space in it`);
    if (p === '/**' || p === '**' || p === '*') throw new Error(`"${p}" would leave out every page`);
  }
  return out;
}
