/**
 * robots.txt for the Instant Demo's simulated visitors (RFC 9309). They identify as PRODUCT_TOKEN in their user
 * agent, so a site can keep them out with `User-agent: WGO-InstantDemo` + `Disallow: /`; otherwise the `*` group
 * applies. The most specific matching rule wins (longest pattern; Allow on a tie); `*` and `$` work as in Google's
 * parser. A missing robots.txt (4xx) allows everything; a 5xx or no answer disallows everything (`robotsRules`).
 */

export const PRODUCT_TOKEN = 'WGO-InstantDemo';

interface Rule { allow: boolean; pattern: string; re: RegExp }
export interface RobotsRules { rules: Rule[]; all: 'allow' | 'disallow' | null }

/** A rule's path pattern: a prefix, with `*` for any characters and a final `$` for the end of the path. */
function toRegExp(pattern: string): RegExp {
  const end = pattern.endsWith('$');
  const body = (end ? pattern.slice(0, -1) : pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + body + (end ? '$' : ''));
}

/** The rules of the group for `token` (case-insensitive), else of `*`. */
export function parseRobotsFor(text: string, token = PRODUCT_TOKEN): RobotsRules {
  const groups: Array<{ agents: string[]; rules: Rule[] }> = [];
  let cur: { agents: string[]; rules: Rule[] } | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase(), value = m[2].trim();
    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) groups.push((cur = { agents: [], rules: [] }));
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur || (key !== 'allow' && key !== 'disallow')) continue;
    if (key === 'disallow' && !value) continue; // "Disallow:" allows everything
    cur.rules.push({ allow: key === 'allow', pattern: value, re: toRegExp(value) });
  }
  const t = token.toLowerCase();
  const mine = groups.filter((g) => g.agents.includes(t));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes('*'));
  return { rules: chosen.flatMap((g) => g.rules), all: null };
}

/**
 * The rules for a robots.txt response: 2xx is parsed, 4xx allows everything, and 5xx or no answer at all (status 0)
 * disallows everything.
 */
export function robotsRules(status: number, text: string | null): RobotsRules {
  if (status >= 200 && status < 300) return parseRobotsFor(text ?? '');
  if (status >= 500 || status === 0) return { rules: [], all: 'disallow' };
  return { rules: [], all: 'allow' };
}

/** Whether a path (with its query) may be visited. */
export function robotsAllows(r: RobotsRules, pathAndQuery: string): boolean {
  if (r.all) return r.all === 'allow';
  let best: Rule | null = null;
  for (const rule of r.rules) {
    if (!rule.re.test(pathAndQuery)) continue;
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) best = rule;
  }
  return !best || best.allow;
}
