import type {
  CompetitorChange, CompetitorDigest, SummaryChart, SummaryCompetitorBrief, SummaryMatrixChart, SummaryRadarChart, TopicCoverage, TopicStanding,
} from '../../contract';
import { query } from '../db';
import { NotConnected } from './errors';
import type { KpiInput } from './trend';

/**
 * The executive summary's competitors section, from competitor watch (lib/competitors/): what the competitors changed
 * in the period's reports against the previous period's, where the brand stands on the topics (the latest comparison
 * done by the end of the period, against the one done by the end of the previous period), the topics as a spider and a
 * matrix, and the latest competitor report's digest with its screenshots.
 */

interface Win { from: Date; to: Date }
export interface CompetitorsBuilt {
  status: 'ok' | 'no_data';
  note: string | null;
  kpis: Record<string, KpiInput>;
  charts: Record<string, SummaryChart | null>;
  brief: SummaryCompetitorBrief | null;
}

/** At most this many competitors get a column in the matrix, and two (the closest) a shape of their own in the spider. */
const MATRIX_COLUMNS = 8;
const SPIDER_OWN = 2;

const covered = (c: TopicCoverage | undefined) => c === 'yes' || c === 'partly';
const SCORE: Record<TopicCoverage, number | null> = { yes: 1, partly: 0.5, no: 0, unknown: null };
const dateLabel = (t: Date, tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short', year: 'numeric' }).format(t);

interface CheckRow { competitor_id: string; baseline: boolean; changes: { changes?: CompetitorChange[]; newPages?: unknown[] } | null }
interface ComparisonRow { id: string; standings: TopicStanding[] | null; ledgers: Record<string, string> | null; finished_at: Date }
interface ReportRow { id: string; digest: CompetitorDigest | null; finished_at: Date }

/** The changes of the checks that finished in the window (a first look describes, it changes nothing). */
async function changesIn(pid: string, w: Win) {
  const rows = await query<CheckRow>(
    `SELECT competitor_id, baseline, changes FROM competitor_checks WHERE project_id = $1 AND status = 'done' AND finished_at >= $2 AND finished_at < $3`,
    [pid, w.from, w.to]);
  const later = rows.filter((r) => !r.baseline);
  const changes = later.flatMap((r) => r.changes?.changes ?? []);
  return {
    checks: rows.length,
    changes: changes.length,
    important: changes.filter((c) => c.importance === 'high').length,
    newPages: later.reduce((n, r) => n + (r.changes?.newPages?.length ?? 0), 0),
  };
}

const comparisonBy = (pid: string, t: Date) => query<ComparisonRow>(
  `SELECT id, standings, ledgers, finished_at FROM competitor_comparisons WHERE project_id = $1 AND status = 'done' AND finished_at < $2 ORDER BY finished_at DESC LIMIT 1`,
  [pid, t]).then((r) => r[0] ?? null);

/** Where the brand stands in a comparison: the topics judged, the share it covers, and its gaps. */
function standing(c: ComparisonRow | null, topicIds: Set<string>) {
  const judged = (c?.standings ?? []).filter((s) => topicIds.has(s.topicId));
  const theirs = (s: TopicStanding) => s.competitors.map((x) => x.coverage);
  return {
    judged,
    covered: judged.length ? judged.filter((s) => covered(s.you.coverage)).length / judged.length : null,
    gaps: judged.filter((s) => !covered(s.you.coverage) && theirs(s).includes('yes')).length,
  };
}

/** The radar: you, the competitors' average and the closest ones (the most of whose topics you cover too). Null under 3 topics. */
export function spiderOf(judged: TopicStanding[], names: Map<string, string>, ids: string[], topics: Map<string, string>): SummaryRadarChart | null {
  if (judged.length < 3 || !ids.length) return null;
  const cov = (s: TopicStanding, id: string) => s.competitors.find((x) => x.competitorId === id)?.coverage ?? 'unknown';
  const share = (id: string) => {
    const theirs = judged.filter((s) => covered(cov(s, id)));
    return theirs.length ? theirs.filter((s) => covered(s.you.coverage)).length / theirs.length : -1;
  };
  const closest = [...ids].sort((a, b) => share(b) - share(a) || (names.get(a) ?? '').localeCompare(names.get(b) ?? '')).slice(0, SPIDER_OWN);
  const series: SummaryRadarChart['series'] = [{ label: 'You', role: 'you', values: judged.map((s) => SCORE[s.you.coverage]) }];
  if (ids.length > 1) {
    series.push({
      label: 'Competitors’ average', role: 'average',
      values: judged.map((s) => {
        const xs = ids.map((id) => SCORE[cov(s, id)]).filter((v): v is number => v != null);
        return xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 1000) / 1000 : null;
      }),
    });
  }
  for (const id of closest) series.push({ label: names.get(id) ?? 'A competitor', role: 'competitor', values: judged.map((s) => SCORE[cov(s, id)]) });
  return { id: 'spider', title: 'Topic by topic, at a glance', kind: 'radar', axes: judged.map((s) => topics.get(s.topicId)!), series };
}

/** The matrix: every topic, you and each competitor compared. */
export function matrixOf(judged: TopicStanding[], names: Map<string, string>, ids: string[], topics: Map<string, string>): SummaryMatrixChart | null {
  if (!judged.length) return null;
  const cols = [...ids].sort((a, b) => (names.get(a) ?? '').localeCompare(names.get(b) ?? '')).slice(0, MATRIX_COLUMNS);
  const cov = (s: TopicStanding, id: string): TopicCoverage => s.competitors.find((x) => x.competitorId === id)?.coverage ?? 'unknown';
  return {
    id: 'matrix', title: 'Who covers what', kind: 'matrix',
    columns: ['You', ...cols.map((id) => names.get(id) ?? 'A competitor')],
    rows: judged.map((s) => {
      const them = ids.map((id) => cov(s, id));
      const mark = !covered(s.you.coverage) && them.includes('yes') ? 'gap' : covered(s.you.coverage) && !them.some(covered) ? 'lead' : null;
      return { label: topics.get(s.topicId)!, cells: [s.you.coverage, ...cols.map((id) => cov(s, id))], mark };
    }),
  };
}

export async function competitorsSection(pid: string, tz: string, W: Win, P: Win, now: number, want: { charts: string[] }): Promise<CompetitorsBuilt> {
  const end = new Date(Math.min(W.to.getTime(), now));
  const [comps, topicRows, cur, prev, cmp, cmpBefore, [report]] = await Promise.all([
    query<{ id: string; name: string; status: string }>('SELECT id, name, status FROM competitors WHERE project_id = $1', [pid]),
    query<{ id: string; name: string }>('SELECT id, name FROM competitor_topics WHERE project_id = $1 ORDER BY position, created_at', [pid]),
    changesIn(pid, W), changesIn(pid, P),
    comparisonBy(pid, end), comparisonBy(pid, P.to),
    want.charts.includes('report')
      ? query<ReportRow>(`SELECT id, digest, finished_at FROM competitor_reports WHERE project_id = $1 AND status = 'done' AND digest IS NOT NULL AND finished_at < $2 ORDER BY finished_at DESC LIMIT 1`, [pid, end])
      : Promise.resolve([] as ReportRow[]),
  ]);
  if (!comps.length) throw new NotConnected('No competitors are watched yet. Add some on the Competitors page.');
  const names = new Map(comps.map((c) => [c.id, c.name]));
  const topics = new Map(topicRows.map((t) => [t.id, t.name]));
  const ids = new Set(topicRows.map((t) => t.id));
  const stand = standing(cmp, ids), standBefore = standing(cmpBefore, ids);
  // competitors compared that are still known by name (a removed one keeps its name)
  const compared = Object.keys(cmp?.ledgers ?? {}).filter((id) => names.has(id));

  const kpis: Record<string, KpiInput> = {
    changes: { value: cur.changes, previous: prev.changes },
    important: { value: cur.important, previous: prev.important },
    new_pages: { value: cur.newPages, previous: prev.newPages },
    covered: cmp ? { value: stand.covered, previous: cmpBefore ? standBefore.covered : null, ...(cmpBefore ? {} : { note: 'No comparison before this period' }) } : { value: null, previous: null, note: 'Topics aren’t compared yet' },
    gaps: cmp ? { value: stand.gaps, previous: cmpBefore ? standBefore.gaps : null } : { value: null, previous: null, note: 'Topics aren’t compared yet' },
  };
  if (!cur.checks) kpis.changes.note = kpis.important.note = kpis.new_pages.note = 'No competitor report in this period';

  const charts: Record<string, SummaryChart | null> = {};
  if (want.charts.includes('spider')) charts.spider = spiderOf(stand.judged, names, compared, topics);
  if (want.charts.includes('matrix')) charts.matrix = matrixOf(stand.judged, names, compared, topics);

  let brief: SummaryCompetitorBrief | null = null;
  if (report?.digest) {
    const d = report.digest;
    brief = {
      reportId: report.id, at: report.finished_at.toISOString(), current: report.finished_at >= W.from, headline: d.headline, summary: d.summary,
      moves: d.moves.map((m) => ({ title: m.title, why: m.why, competitors: m.competitorIds.map((id) => names.get(id)).filter((x): x is string => !!x) })),
      shots: (d.shots ?? []).map((s) => ({ ...s, competitor: names.get(s.competitorId) ?? '' })),
    };
  }
  const notes = [
    brief && !brief.current ? `The latest competitor report is from ${dateLabel(report.finished_at, tz)}` : null,
    cmp ? `Topics compared ${dateLabel(cmp.finished_at, tz)}` : null,
  ].filter(Boolean);
  const any = cur.checks || prev.checks || cmp || brief;
  return {
    status: any ? 'ok' : 'no_data', note: any ? notes.join(' · ') || null : 'No competitor report or comparison yet',
    kpis, charts, brief,
  };
}
