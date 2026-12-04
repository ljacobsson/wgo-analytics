import type { AiCompetitor } from '../../contract';
import type { SearchCitation } from './providers';

/**
 * Deterministic facts about one answer: whether it mentions the brand, cites the project's domains, and where it
 * ranks the brand in an ordered list; the same for each competitor (from analysis_version 2); and which citations are
 * the project's own or a competitor's. Observed, not interpreted: whether the answer recommends the brand comes with
 * model-assisted analysis.
 *
 * - **Mentioned**: the brand or an alias as a whole word or phrase (any letters or digits on either side break it,
 *   so "Pingis" isn't found in "Pingisbord"), or one of the project's domains, case-insensitive, anywhere in the text
 *   except links: the citation markers providers put in the text ("([pingis.net](https://…))") and URLs are a
 *   citation, not a mention; a link's text ("[Pingis](https://…)") is.
 * - **Cited**: a URL on one of the project's domains (or a subdomain) is cited in the text. Only consulting it
 *   doesn't count, but the citation is stored as the project's own.
 * - **Rank**: the brand's position in the first ordered (numbered) list of the answer that mentions it; null when no
 *   ordered list does, since a bulleted list or prose has no order to speak of.
 */

/**
 * 1: the brand's facts; 2: also each competitor's (`entities`). An answer analysed again (analysis.ts) gets the next
 * number after its latest, so for one answer a higher version is always the newer analysis.
 */
export const ANALYSIS_VERSION = 2;

export interface Subject {
  brand: string;
  aliases: string[];
  domains: string[];
  competitors: AiCompetitor[];
}

export interface Facts {
  mentioned: boolean;
  cited: boolean;
  rank: number | null;
}

/** One entity's facts in an answer, as stored in ai_responses.entities: the brand ('brand') or a competitor (its id). */
export interface EntityFacts extends Facts {
  id: string;
  method: 'match';
}

export interface CitationFacts {
  own: boolean;
  competitorId: string | null;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A whole-word, case-insensitive pattern for any of the terms; spaces in a term match any whitespace. */
function termsPattern(terms: string[]): RegExp | null {
  const parts = [...new Set(terms.map((t) => t.normalize('NFC').trim()).filter((t) => t.length >= 2))]
    .sort((a, b) => b.length - a.length)
    .map((t) => escape(t).replace(/\s+/g, '\\s+'));
  if (!parts.length) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${parts.join('|')})(?![\\p{L}\\p{N}_])`, 'iu');
}

/** A domain as written in text: optionally after www., not inside a longer host name. */
function domainsPattern(domains: string[]): RegExp | null {
  const parts = [...new Set(domains.map((d) => d.toLowerCase().replace(/^www\./, '')).filter(Boolean))].map(escape);
  if (!parts.length) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}_.-])(?:www\\.)?(?:${parts.join('|')})(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'iu');
}

/** The text without links: citation markers ("([label](url))") and bare URLs go, a link's own text stays. */
export function withoutLinks(text: string): string {
  return text.normalize('NFC')
    .replace(/\(\s*\[[^\]\n]*\]\([^)\s]*\)\s*\)/g, ' ')
    .replace(/\[([^\]\n]*)\]\([^)\s]*\)/g, '$1')
    .replace(/https?:\/\/[^\s)\]>"']+/gi, ' ');
}

/** Whether `host` is one of `domains` or a subdomain of one. */
export function onDomain(host: string, domains: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  return domains.some((d) => {
    const x = d.toLowerCase().replace(/^www\./, '');
    return !!x && (h === x || h.endsWith(`.${x}`));
  });
}

const hostOf = (url: string) => {
  try { return new URL(url).hostname; } catch { return ''; }
};

/** Whether `text` mentions a brand (its name, aliases or domains) outside links. */
export function mentions(text: string, s: Pick<Subject, 'brand' | 'aliases' | 'domains'>): boolean {
  const plain = withoutLinks(text);
  const names = termsPattern([s.brand, ...s.aliases]);
  const sites = domainsPattern(s.domains);
  return !!(names?.test(plain) || sites?.test(plain));
}

/**
 * The items of each ordered list: lines starting "1." or "1)" (optionally bold or a heading), with the lines that
 * follow until the next item or the end of the list (a blank line followed by unindented text that isn't an item).
 */
export function orderedLists(text: string): string[][] {
  const lists: string[][] = [];
  let cur: string[] | null = null;
  let blank = false;
  for (const line of text.split(/\r?\n/)) {
    const item = /^\s{0,3}(?:#{1,6}\s+)?(?:\*\*)?\d{1,3}[.)]\s+/.test(line);
    if (item) {
      if (!cur) lists.push((cur = []));
      cur.push(line);
      blank = false;
    } else if (!line.trim()) {
      blank = true;
    } else if (cur && (!blank || /^\s+/.test(line))) {
      cur[cur.length - 1] += `\n${line}`;
      blank = false;
    } else {
      cur = null;
      blank = false;
    }
  }
  return lists.filter((l) => l.length >= 2);
}

type Named = Pick<Subject, 'brand' | 'aliases' | 'domains'>;

/** The brand's facts (`s` may be a competitor named as a brand). */
export function analyze(text: string, citations: Pick<SearchCitation, 'url' | 'inline'>[], s: Named): Facts {
  const mentioned = mentions(text, s);
  const cited = citations.some((c) => c.inline && onDomain(hostOf(c.url), s.domains));
  let rank: number | null = null;
  if (mentioned) {
    for (const list of orderedLists(text)) {
      const i = list.findIndex((item) => mentions(item, s));
      if (i >= 0) { rank = i + 1; break; }
    }
  }
  return { mentioned, cited, rank };
}

/** The brand's facts and every competitor's, the brand first. */
export function analyzeEntities(text: string, citations: Pick<SearchCitation, 'url' | 'inline'>[], s: Subject): EntityFacts[] {
  return [
    { id: 'brand', ...analyze(text, citations, s), method: 'match' },
    ...s.competitors.map((c): EntityFacts => ({ id: c.id, ...analyze(text, citations, { brand: c.name, aliases: c.aliases, domains: c.domains }), method: 'match' })),
  ];
}

/** Whose a cited URL is: the project's own domains, else the first competitor with a matching domain. */
export function classifyCitation(url: string, s: Pick<Subject, 'domains' | 'competitors'>): CitationFacts {
  const host = hostOf(url);
  if (onDomain(host, s.domains)) return { own: true, competitorId: null };
  const c = s.competitors.find((x) => onDomain(host, x.domains));
  return { own: false, competitorId: c?.id ?? null };
}
