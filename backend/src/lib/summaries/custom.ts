import type { SqlResult, SummaryBarChart, SummaryChart, SummaryCustomItem, SummaryKpi, SummaryLineChart } from '../../contract';
import { HttpError } from '../http';
import { runIn } from '../sql';
import { changeOf, kpi } from './trend';

/**
 * The custom section of an executive summary ("Your data"): numbers and charts its author defines with SQL
 * (SummaryCustomItem), typically over imported datasets. Each item's query runs for the period and for the previous
 * one, like a SQL dashboard tile over each range: range_start() and range_end() are the range, and raw tables hold
 * its rows. An item that fails leaves the others in the section.
 */

interface Win { from: Date; to: Date }

const TOP_ROWS = 10;
const MAX_SERIES = 6;
const MAX_POINTS = 400;
const ROWS = 1000;

const NUMERIC = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|REAL|DOUBLE|DECIMAL)/;
const isNumeric = (type: string) => NUMERIC.test(type);
const isTime = (type: string) => /^(DATE|TIMESTAMP)/.test(type);

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** A DATE ('YYYY-MM-DD') or TIMESTAMP ('YYYY-MM-DD HH:MM:SS[.fff]', UTC) value of a result, in ms. */
function timeOf(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00Z` : `${v.replace(' ', 'T')}Z`);
  return Number.isNaN(t) ? null : t;
}

/** The column named `name` (any case), or the first one `pick` accepts; -1 when there is none. */
function column(res: SqlResult, name: string | undefined, pick: (type: string, i: number) => boolean, what: string): number {
  if (name) {
    const i = res.columns.findIndex((c) => c.name.toLowerCase() === name.toLowerCase());
    if (i < 0) throw new HttpError(400, `the query has no column ${name} (${what})`);
    return i;
  }
  return res.columns.findIndex((c, i) => pick(c.type, i));
}

const run = (pid: string, item: SummaryCustomItem, w: Win) => runIn(pid, w, item.sql.query, ROWS);

async function customKpi(pid: string, item: SummaryCustomItem, W: Win, P: Win): Promise<SummaryKpi> {
  const [cur, prev] = await Promise.all([run(pid, item, W), run(pid, item, P)]);
  const y = column(cur, item.sql.y?.[0], (t) => isNumeric(t), 'y');
  if (y < 0) throw new HttpError(400, 'the query returns no number');
  const value = cur.rows.length ? num(cur.rows[0][y]) : null;
  const yp = column(prev, item.sql.y?.[0], (t) => isNumeric(t), 'y');
  const previous = yp >= 0 && prev.rows.length ? num(prev.rows[0][yp]) : null;
  const def = { id: item.id, label: item.title, unit: item.unit ?? 'count', better: item.better ?? 'up' };
  return kpi(def, { value, previous, ...(item.currency ? { currency: item.currency } : {}), ...(cur.rows.length ? {} : { note: 'The query returned no rows' }) });
}

async function customLine(pid: string, item: SummaryCustomItem, W: Win, P: Win): Promise<SummaryLineChart> {
  const q = item.sql;
  const single = !q.series && (q.y?.length ?? 1) <= 1;
  const [cur, prev] = await Promise.all([run(pid, item, W), single ? run(pid, item, P) : Promise.resolve(null)]);
  const x = column(cur, q.x, (t) => isTime(t), 'x');
  if (x < 0) throw new HttpError(400, 'a line needs a DATE or TIMESTAMP column for x');
  const ys = q.y?.length ? q.y.map((n) => column(cur, n, () => false, 'y')) : cur.columns.flatMap((c, i) => (i !== x && isNumeric(c.type) ? [i] : [])).slice(0, 4);
  if (!ys.length) throw new HttpError(400, 'a line needs a numeric column');
  const sIdx = q.series ? column(cur, q.series, () => false, 'series') : -1;

  const times = [...new Set(cur.rows.map((r) => timeOf(r[x])).filter((t): t is number => t != null))].sort((a, b) => a - b).slice(0, MAX_POINTS);
  const at = new Map(times.map((t, i) => [t, i]));
  const series: SummaryLineChart['series'] = [];
  if (sIdx >= 0) {
    // long format: one series per value of the series column, the biggest first
    const by = new Map<string, Array<number | null>>();
    for (const r of cur.rows) {
      const i = at.get(timeOf(r[x]) ?? NaN);
      if (i === undefined) continue;
      const label = r[sIdx] == null ? '(none)' : String(r[sIdx]);
      const vals = by.get(label) ?? times.map(() => null);
      vals[i] = (vals[i] ?? 0) + (num(r[ys[0]]) ?? 0);
      by.set(label, vals);
    }
    const total = (v: Array<number | null>) => v.reduce<number>((a, b) => a + (b ?? 0), 0);
    for (const [label, values] of [...by].sort((a, b) => total(b[1]) - total(a[1])).slice(0, MAX_SERIES)) series.push({ label, values });
  } else {
    for (const y of ys) {
      const values = times.map(() => null as number | null);
      for (const r of cur.rows) {
        const i = at.get(timeOf(r[x]) ?? NaN);
        if (i !== undefined) values[i] = num(r[y]);
      }
      series.push({ label: ys.length === 1 ? 'This period' : cur.columns[y].name, values });
    }
  }
  if (single && prev) {
    // the previous period's points, at the same distance from its start as this period's
    const px = column(prev, q.x, (t) => isTime(t), 'x');
    const py = q.y?.[0] ? column(prev, q.y[0], () => false, 'y') : prev.columns.findIndex((c, i) => i !== px && isNumeric(c.type));
    if (px >= 0 && py >= 0) {
      const offset = new Map<number, number | null>();
      for (const r of prev.rows) {
        const t = timeOf(r[px]);
        if (t != null) offset.set(t - P.from.getTime(), num(r[py]));
      }
      series.push({ label: 'Previous period', values: times.map((t) => offset.get(t - W.from.getTime()) ?? null), previous: true });
    }
  }
  return {
    id: item.id, title: item.title, kind: 'line', unit: item.unit ?? 'count', ...(item.currency ? { currency: item.currency } : {}),
    t: times.map((t) => new Date(t).toISOString()), series,
  };
}

async function customBars(pid: string, item: SummaryCustomItem, W: Win, P: Win): Promise<SummaryBarChart> {
  const [cur, prev] = await Promise.all([run(pid, item, W), run(pid, item, P)]);
  const pairs = (res: SqlResult) => {
    const y = column(res, item.sql.y?.[0], (t) => isNumeric(t), 'y');
    const x = column(res, item.sql.x, (t, i) => i !== y && !isNumeric(t), 'x');
    if (y < 0 || x < 0) throw new HttpError(400, 'bars need a label column and a numeric column');
    const m = new Map<string, number>();
    for (const r of res.rows) {
      const label = r[x] == null ? '(none)' : String(r[x]);
      m.set(label, (m.get(label) ?? 0) + (num(r[y]) ?? 0));
    }
    return m;
  };
  const now = pairs(cur), before = pairs(prev);
  return {
    id: item.id, title: item.title, kind: 'bars', unit: item.unit ?? 'count', ...(item.currency ? { currency: item.currency } : {}),
    rows: [...now].sort((a, b) => b[1] - a[1]).slice(0, TOP_ROWS).map(([label, value]) => {
      const p = before.get(label) ?? 0;
      return { label, value, previous: p, change: changeOf(value, p) };
    }),
  };
}

export interface CustomBuilt {
  kpis: SummaryKpi[];
  charts: SummaryChart[];
  failed: Array<{ title: string; error: string }>;
}

/** The section's items in order; each runs its queries for the period and the previous one. */
export async function customItems(pid: string, items: readonly SummaryCustomItem[], W: Win, P: Win): Promise<CustomBuilt> {
  const out: CustomBuilt = { kpis: [], charts: [], failed: [] };
  // one at a time: every query opens a DuckDB of its own (lib/sql.ts)
  for (const item of items) {
    try {
      if (item.viz === 'number') out.kpis.push(await customKpi(pid, item, W, P));
      else out.charts.push(item.viz === 'line' ? await customLine(pid, item, W, P) : await customBars(pid, item, W, P));
    } catch (err) {
      if (!(err instanceof HttpError) || err.status >= 500) console.warn(JSON.stringify({ msg: 'summary item failed', project: pid, item: item.id, error: String(err) }));
      const message = err instanceof HttpError && err.status < 500 ? err.message.split('\n')[0].slice(0, 200) : 'it couldn’t be computed';
      out.failed.push({ title: item.title, error: message });
    }
  }
  return out;
}
