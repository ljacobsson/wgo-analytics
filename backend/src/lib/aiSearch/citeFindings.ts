import type { AiCiteReason, AiCompetitor, AiCompetitorCrawl, AiCrawledPage, SiteFinding } from '../../contract';
import { query } from '../db';
import { HttpError } from '../http';
import type { FindingDraft } from '../siteReview/checks';
import { pagePath } from '../siteReview/crawl';
import { listFindings, recordFinding, siteOrigin } from '../siteReviews';

/**
 * "Fix with GitHub Agent" on a reason why answers cite a competitor (competitorCrawl.ts). When someone hands a reason
 * over, it becomes an AI visibility finding (source ai_search, keyed by crawl and reason, so it's made once and also
 * shows on the Opportunities tab), and the agent implements it like any other finding (lib/fixes.ts startRun, kind
 * 'site'). Only reasons the brand doesn't fully do yet, and that come with a suggestion, can be handed over. No check
 * judges these findings again: they stay open until someone marks them done or dismisses them, or their pull
 * request is merged.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PROMPTS = 20;

export const citeKey = (crawlId: string, index: number) => `ai:cite:${crawlId}:${index}`;
/** Whether a reason has something for the brand's site to change. */
export const citeFixable = (r: AiCiteReason) => r.brand !== 'yes' && !!r.suggestion?.trim();

const BRAND: Record<Exclude<AiCiteReason['brand'], 'yes'>, string> = {
  no: 'Your site doesn’t do this yet',
  partly: 'Your site partly does this',
  unknown: 'It couldn’t be told whether your site does this',
};
const day = (iso: string) => iso.slice(0, 10);
const quote = (s: string, max = 300) => `“${s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s}”`;

type CrawlPart = Pick<AiCompetitorCrawl, 'id' | 'from' | 'to' | 'pages' | 'questions'>;

/** The finding a reason becomes. */
export function citeDraft(c: CrawlPart, index: number, r: AiCiteReason, competitor: string, origin: string): { draft: FindingDraft; impact: number } {
  const byRef = new Map(c.pages.map((p) => [p.ref, p]));
  const theirs = r.pages.map((ref) => byRef.get(ref)).filter((p): p is AiCrawledPage => !!p);
  const ours = r.brandPages.map((ref) => byRef.get(ref)).filter((p): p is AiCrawledPage => !!p);
  const path = ours.map((p) => pagePath(p.url, origin)).find((p): p is string => !!p) ?? '/';
  const impact = theirs.reduce((n, p) => n + p.answers, 0);
  const prompts = [...new Set(theirs.flatMap((p) => p.promptIds))];
  const quoted = r.quote ? byRef.get(r.quote.page) : undefined;
  const brand = r.brand === 'yes' ? '' : BRAND[r.brand];
  const evidence = [
    `AI answers from ${day(c.from)} to ${day(c.to)} cite ${competitor}'s pages, and reading them gave this reason: ${r.detail}`,
    theirs.length ? `Their pages: ${theirs.map((p) => `${p.url} (cited in ${p.answers} answer${p.answers === 1 ? '' : 's'})`).join(', ')}.` : '',
    r.quote ? `On ${quoted?.url ?? 'their page'}: ${quote(r.quote.text)}` : '',
    `${brand}${r.brandNote ? `: ${r.brandNote}` : '.'}${ours.length ? ` Your pages compared: ${ours.map((p) => p.url).join(', ')}.` : ''}`,
  ].filter(Boolean).join('\n');
  return {
    impact,
    draft: {
      key: citeKey(c.id, index),
      category: 'ai_visibility',
      source: 'ai_search',
      severity: r.brand === 'no' ? 'medium' : 'low',
      path,
      title: `Answers cite ${competitor} for this: ${r.title}`.slice(0, 200),
      evidence,
      suggestion: r.suggestion!.trim(),
      before: null,
      after: null,
      refs: {
        responses: [],
        prompts: (prompts.length ? prompts : c.questions.map((q) => q.promptId)).slice(0, MAX_PROMPTS),
        metrics: { competitorCitations: impact },
      },
    },
  };
}

interface CrawlRow {
  competitor_id: string; status: AiCompetitorCrawl['status']; window_from: Date; window_to: Date;
  result: Pick<AiCompetitorCrawl, 'questions' | 'pages' | 'reasons'> | null;
}

/** The open finding for reason `index` of crawl `crawlId`, made now if there is none; for lib/fixes.ts startRun. */
export async function citeReasonFinding(pid: string, crawlId: unknown, index: unknown): Promise<string> {
  if (typeof crawlId !== 'string' || !UUID.test(crawlId) || typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
    throw new HttpError(400, 'A cite reason needs its crawlId and reason (its index)');
  }
  const [c] = await query<CrawlRow>(
    'SELECT competitor_id, status, window_from, window_to, result FROM ai_search_competitor_crawls WHERE project_id = $1 AND id = $2', [pid, crawlId]);
  if (!c) throw new HttpError(404, 'Crawl not found');
  const reason = c.status === 'done' ? c.result?.reasons?.[index] : undefined;
  if (!reason) throw new HttpError(404, 'That reason doesn’t exist');
  if (!citeFixable(reason)) throw new HttpError(409, 'There is nothing for your site to change for this reason');

  const key = citeKey(crawlId, index);
  const [prev] = await query<{ id: string; status: SiteFinding['status'] }>(
    'SELECT id, status FROM site_findings WHERE project_id = $1 AND key = $2 ORDER BY created_at DESC LIMIT 1', [pid, key]);
  if (prev?.status === 'open') return prev.id;
  if (prev?.status === 'dismissed') throw new HttpError(409, 'It was dismissed on the Opportunities tab: reopen it there first');
  if (prev) throw new HttpError(409, 'It’s done already');

  const [[s], origin] = await Promise.all([
    query<{ competitors: AiCompetitor[] | null }>('SELECT competitors FROM ai_search_settings WHERE project_id = $1', [pid]),
    siteOrigin(pid),
  ]);
  if (!origin) throw new HttpError(409, 'Set the project’s site first: the GitHub Agent changes its pages');
  const name = (s?.competitors ?? []).find((x) => x.id === c.competitor_id)?.name ?? 'a competitor';
  const crawl: CrawlPart = {
    id: crawlId, from: c.window_from.toISOString(), to: c.window_to.toISOString(), pages: c.result?.pages ?? [], questions: c.result?.questions ?? [],
  };
  const { draft, impact } = citeDraft(crawl, index, reason, name, origin);
  const id = await recordFinding(pid, crawlId, draft, impact, { found: 0, stillOpen: 0, resolved: 0 });
  if (!id) throw new HttpError(409, 'It was dismissed on the Opportunities tab: reopen it there first');
  return id;
}

/** On each reason of the listed crawls: whether it can be handed to the GitHub Agent, and its finding once it was. */
export async function attachCiteFindings(pid: string, crawls: AiCompetitorCrawl[]): Promise<void> {
  const keys = crawls.flatMap((c) => (c.status === 'done' ? (c.reasons ?? []).map((_, i) => citeKey(c.id, i)) : []));
  if (!keys.length) return;
  let origin: string | null = null;
  const byKey = new Map<string, SiteFinding>();
  try {
    const [rows, o] = await Promise.all([
      query<{ id: string; key: string }>('SELECT id, key FROM site_findings WHERE project_id = $1 AND key = ANY($2::text[]) ORDER BY created_at', [pid, keys]),
      siteOrigin(pid),
    ]);
    origin = o;
    const found = new Map<string, SiteFinding>();
    for (let i = 0; i < rows.length; i += 100) {
      for (const f of await listFindings(pid, { ids: rows.slice(i, i + 100).map((r) => r.id) })) found.set(f.id, f);
    }
    for (const r of rows) if (found.has(r.id)) byKey.set(r.key, found.get(r.id)!);
  } catch (err) {
    // the crawls must show even when this can't (e.g. a deploy whose schema migration hasn't run)
    console.warn(JSON.stringify({ msg: 'reading cite reason findings failed', projectId: pid, error: String(err) }));
    return;
  }
  for (const c of crawls) {
    if (c.status !== 'done' || !c.reasons) continue;
    c.reasons = c.reasons.map((r, i) => ({ ...r, fixable: !!origin && citeFixable(r), finding: byKey.get(citeKey(c.id, i)) ?? null }));
  }
}
