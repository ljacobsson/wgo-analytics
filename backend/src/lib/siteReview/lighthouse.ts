import type { LighthouseAudit, LighthouseReport, SiteFindingCategory, SiteFindingSeverity } from '../../contract';
import type { FindingDraft } from './checks';

/**
 * Lighthouse's failing audits as site review findings (fixed checks: no model tokens). They come from the latest
 * Lighthouse report of each page the review crawled (lib/lighthouse.ts), when it is recent. Keys are
 * `lh:<audit>:<path>`; they are only resolved on pages that have a recent report, so turning Lighthouse off or a
 * missed audit doesn't mark them fixed.
 */

/** A report older than this says little about the page now (weekly audits plus a day). */
export const FRESH_MS = 8 * 86_400_000;
const PER_PAGE = 3;
/** Below this performance score the page's performance audits are worth a finding. */
const PERF_SCORE = 90;

const CATEGORY: Partial<Record<LighthouseAudit['category'], SiteFindingCategory>> = {
  performance: 'performance', accessibility: 'accessibility', seo: 'seo_geo',
};

/** Audits the crawl's own checks already report (checks.ts), with what they see on every page. */
const COVERED = new Set([
  'image-alt', 'input-image-alt', 'label', 'document-title', 'meta-description', 'is-crawlable', 'viewport', 'meta-viewport',
  'structured-data', 'total-byte-weight', 'http-status-code',
]);

export type LighthousePageReport = LighthouseReport & { url: string; path: string };

const KIB = 1024;

function severity(a: LighthouseAudit): SiteFindingSeverity {
  if (a.category === 'performance') {
    const ms = a.savingsMs ?? 0, bytes = a.savingsBytes ?? 0;
    if (ms >= 1000 || bytes >= 500 * KIB) return 'high';
    return ms >= 300 || bytes >= 100 * KIB ? 'medium' : 'low';
  }
  if (a.category === 'accessibility') return a.weight >= 10 ? 'high' : a.weight >= 7 ? 'medium' : 'low';
  return a.id === 'canonical' || a.id === 'hreflang' ? 'medium' : 'low';
}

/** Lighthouse descriptions end in "[Learn more about …](url)." links: plain text plus the link, for a suggestion. */
export function plainDescription(md: string): { text: string; link: string | null } {
  let link: string | null = null;
  const text = md.replace(/\[([^\]]*)\]\((https?:[^)\s]+)\)/g, (_m, label: string, url: string) => {
    link ??= url;
    return /^learn\b/i.test(label) ? '' : label;
  }).replace(/`/g, '').replace(/\s+\./g, '.').replace(/\.{2,}/g, '.').replace(/\s{2,}/g, ' ').trim();
  return { text, link };
}

const SCORE_NAME: Record<string, string> = { performance: 'performance', accessibility: 'accessibility', seo: 'SEO' };

/**
 * Findings for the reports of the crawled `paths` on `origin` that ran since `now - FRESH_MS`, mobile preferred.
 * Also returns the paths that had such a report: only their earlier Lighthouse findings may be resolved.
 */
export function lighthouseChecks(reports: LighthousePageReport[], origin: string, paths: string[], categories: SiteFindingCategory[], now = Date.now()): { findings: FindingDraft[]; paths: string[] } {
  const crawled = new Set(paths);
  const on = new Set(categories);
  const best = new Map<string, LighthousePageReport>();
  for (const r of reports) {
    if (r.error || Date.parse(r.ranAt) < now - FRESH_MS) continue;
    let sameSite = false;
    try {
      sameSite = new URL(r.url).origin === new URL(origin).origin;
    } catch { /* not a URL */ }
    if (!sameSite || !crawled.has(r.path)) continue;
    const cur = best.get(r.path);
    if (!cur || (cur.formFactor !== 'mobile' && r.formFactor === 'mobile')) best.set(r.path, r);
  }
  const findings: FindingDraft[] = [];
  for (const [path, r] of best) {
    const perCategory = new Map<SiteFindingCategory, number>();
    for (const a of r.audits) {
      const category = CATEGORY[a.category];
      if (!category || !on.has(category) || COVERED.has(a.id)) continue;
      if (a.category === 'performance' && (r.scores.performance ?? 0) >= PERF_SCORE) continue;
      const n = perCategory.get(category) ?? 0;
      if (n >= PER_PAGE) continue;
      perCategory.set(category, n + 1);
      const score = r.scores[a.category === 'seo' ? 'seo' : a.category as 'performance' | 'accessibility'];
      const where = a.items.slice(0, 3).map((i) => i.label ?? i.url ?? i.snippet).filter(Boolean).map((x) => `“${x}”`).join(', ');
      const { text, link } = plainDescription(a.description);
      findings.push({
        key: `lh:${a.id}:${path}`, category, severity: severity(a), path, source: 'check', before: null, after: null,
        title: `${a.title} on ${path}`,
        evidence: [
          `Lighthouse (${r.formFactor}, ${r.ranAt.slice(0, 10)})${a.displayValue ? `: ${a.displayValue}` : ''}; the page's ${SCORE_NAME[a.category]} score is ${score ?? '–'}.`,
          where ? `Affected: ${where}${a.items.length > 3 ? ' and more' : ''}.` : '',
        ].filter(Boolean).join(' '),
        suggestion: [text, link ? `How to fix it: ${link}` : ''].filter(Boolean).join(' '),
      });
    }
  }
  return { findings, paths: [...best.keys()] };
}
