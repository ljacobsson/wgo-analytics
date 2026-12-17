import { useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react';
import type { DatasetListItem, SummaryBetter, SummaryCustomItem, SummarySectionConfig, SummaryUnit } from '../../api/contract';
import { useDatasets } from '../../api/hooks';
import { useProject } from '../../lib/project';
import { pageHref, useRoute } from '../../lib/router';
import { Button, Field, Segmented } from '../../ui/kit';

export const MAX_CUSTOM_ITEMS = 8;
const VIZ: Array<{ value: SummaryCustomItem['viz']; label: string }> = [{ value: 'number', label: 'Number' }, { value: 'line', label: 'Line' }, { value: 'bars', label: 'Bars' }];
const UNITS: Array<{ value: SummaryUnit; label: string }> = [
  { value: 'count', label: 'Count' }, { value: 'number', label: 'Number' }, { value: 'money', label: 'Money' }, { value: 'percent', label: 'Percent' },
  { value: 'ms', label: 'Milliseconds' }, { value: 'score', label: 'Score' }, { value: 'position', label: 'Position' },
];
const newId = () => 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

/** The period column of a dataset: its first date or time column, else when the records arrived. */
const timeColumn = (d: DatasetListItem | undefined) => d?.columns.find((c) => c.type === 'TIMESTAMP' || c.type === 'DATE')?.name ?? '_imported_at';
const quoted = (c: string) => (/^[a-z_][a-z0-9_]*$/.test(c) ? c : `"${c.replace(/"/g, '""')}"`);

/** A starting query for a chart kind over a dataset (or the events table when there's none). */
export function exampleSql(viz: SummaryCustomItem['viz'], d?: DatasetListItem): string {
  const table = d?.name ?? 'events';
  const t = quoted(d ? timeColumn(d) : 'ts');
  const where = `WHERE ${t} >= range_start() AND ${t} < range_end()`;
  const num = d?.columns.find((c) => c.type === 'DOUBLE' || (c.type === 'BIGINT' && !/(^|_)id$/i.test(c.name)));
  const label = d?.columns.find((c) => c.type === 'VARCHAR' && !/(^|_)(id|key|uuid)$/i.test(c.name) && c.name !== 'name');
  const value = num ? `sum(${quoted(num.name)})` : 'count(*)';
  if (viz === 'number') return `SELECT ${value} AS value\nFROM ${table}\n${where}`;
  if (viz === 'line') return `SELECT date_trunc('day', ${t}) AS day, ${value} AS value\nFROM ${table}\n${where}\nGROUP BY 1\nORDER BY 1`;
  const by = label ? quoted(label.name) : d ? '_key' : 'path';
  return `SELECT ${by} AS label, ${value} AS value\nFROM ${table}\n${where}\nGROUP BY 1\nORDER BY 2 DESC\nLIMIT 10`;
}

/** A new item, over the dataset the item before it reads (else the first dataset). */
export function newCustomItem(datasets?: DatasetListItem[], after?: SummaryCustomItem): SummaryCustomItem {
  const d = (after && datasets?.find((x) => new RegExp(`\\b${x.name}\\b`).test(after.sql.query))) || datasets?.[0];
  return { id: newId(), title: '', viz: 'number', sql: { query: exampleSql('number', d) } };
}

/** Step 2 for the custom section: its heading and its numbers and charts, each from one SQL query. */
export function CustomSectionEditor({ s, onChange }: { s: SummarySectionConfig; onChange: (s: SummarySectionConfig) => void }) {
  const { project } = useProject();
  const route = useRoute();
  const datasets = useDatasets(project.id);
  const items = s.items ?? [];
  const setItems = (next: SummaryCustomItem[]) => onChange({ ...s, items: next });
  const setItem = (i: number, it: SummaryCustomItem) => setItems(items.map((x, k) => (k === i ? it : x)));
  const move = (i: number, by: number) => { const next = [...items]; const [it] = next.splice(i, 1); next.splice(i + by, 0, it); setItems(next); };
  const names = datasets.data?.map((d) => d.name) ?? [];
  return (
    <div className="mt-2 space-y-3">
      <p className="text-[12.5px] leading-relaxed text-muted">
        Each number or chart is one SQL query, as in the SQL editor, run for the summary’s period and again for the one before to show the trend.
        {' '}<span className="font-mono">range_start()</span> and <span className="font-mono">range_end()</span> are the period’s bounds: filter on them.
        {names.length > 0
          ? <> Your datasets: {names.map((n, i) => <span key={n}>{i > 0 && ', '}<span className="font-mono text-fg">{n}</span></span>)}.</>
          : <> Data from your CRM or ERP can be <a className="text-accent hover:underline" href={'#' + pageHref(project.id, 'datasets', route.params)}>brought in as datasets</a>.</>}
      </p>
      <div className="max-w-[420px]">
        <Field label="Section heading">
          <input className="field" maxLength={80} value={s.title ?? ''} placeholder="Your data" onChange={(e) => onChange({ ...s, title: e.target.value || undefined })} />
        </Field>
      </div>
      {items.map((it, i) => (
        <ItemEditor key={it.id} it={it} n={i} datasets={datasets.data ?? []} onChange={(x) => setItem(i, x)}
          first={i === 0} last={i === items.length - 1} move={(by) => move(i, by)} remove={() => setItems(items.filter((_, k) => k !== i))} />
      ))}
      {items.length === 0 && <p className="text-[12px] text-bad">Add at least one number or chart, or remove the section in the first step.</p>}
      <Button variant="ghost" disabled={items.length >= MAX_CUSTOM_ITEMS} onClick={() => setItems([...items, newCustomItem(datasets.data, items[items.length - 1])])}>
        <Plus size={14} />{items.length >= MAX_CUSTOM_ITEMS ? `At most ${MAX_CUSTOM_ITEMS} numbers and charts` : 'Add a number or chart'}
      </Button>
    </div>
  );
}

function ItemEditor({ it, n, datasets, onChange, first, last, move, remove }: {
  it: SummaryCustomItem; n: number; datasets: DatasetListItem[]; onChange: (it: SummaryCustomItem) => void;
  first: boolean; last: boolean; move: (by: number) => void; remove: () => void;
}) {
  const [cols, setCols] = useState(!!(it.sql.x || it.sql.y?.length || it.sql.series));
  const [yText, setYText] = useState((it.sql.y ?? []).join(', ')); // as typed, commas and all
  const sql = (p: Partial<SummaryCustomItem['sql']>) => onChange({ ...it, sql: { ...it.sql, ...p } });
  // switching the kind swaps in that kind's example, until the query is your own
  const pristine = [undefined, ...datasets].some((d) => it.sql.query === exampleSql(it.viz, d));
  const setViz = (viz: SummaryCustomItem['viz']) => {
    const d = datasets.find((x) => it.sql.query === exampleSql(it.viz, x));
    onChange({ ...it, viz, sql: pristine ? { ...it.sql, query: exampleSql(viz, d) } : it.sql });
  };
  return (
    <div className="rounded-xl border border-line p-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex-[1_1_240px]">
          <Field label={`Title of ${n + 1}`}>
            <input className="field" maxLength={120} value={it.title} placeholder={it.viz === 'number' ? 'Won revenue' : it.viz === 'line' ? 'New deals per day' : 'Revenue by segment'}
              onChange={(e) => onChange({ ...it, title: e.target.value })} />
          </Field>
        </div>
        <Segmented value={it.viz} onChange={setViz} options={VIZ} />
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" disabled={first} onClick={() => move(-1)} title="Move up"><ArrowUp size={13} /></Button>
          <Button size="sm" variant="ghost" disabled={last} onClick={() => move(1)} title="Move down"><ArrowDown size={13} /></Button>
          <Button size="sm" variant="ghost" onClick={remove} title="Remove"><Trash2 size={13} /></Button>
        </div>
      </div>
      {datasets.length > 1 && pristine && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 text-[12px] text-muted">
          Example for
          {datasets.slice(0, 6).map((d) => (
            <button key={d.id} className="cursor-pointer font-mono text-accent hover:underline" onClick={() => sql({ query: exampleSql(it.viz, d) })}>{d.name}</button>
          ))}
        </div>
      )}
      <textarea className="field mt-2 min-h-[120px] font-mono !text-[12px]" spellCheck={false} maxLength={20000} value={it.sql.query}
        onChange={(e) => sql({ query: e.target.value })} aria-label={`SQL of ${it.title || `item ${n + 1}`}`} />
      <p className="mt-1 text-[11.5px] text-faint">
        {it.viz === 'number' ? 'The first row’s first numeric column, unless you name the column below.'
          : it.viz === 'line' ? 'A date or time column and up to 4 numeric ones, or one value and a series column. A single line is drawn next to the previous period.'
            : 'A label column and a numeric one; the 10 biggest, each with its previous value.'}
      </p>
      <div className="mt-2 flex flex-wrap items-end gap-3">
        <label className="flex-[0_1_160px]">
          <span className="mb-1 block text-[12px] font-medium text-muted">Shown as</span>
          <select className="field" value={it.unit ?? 'count'} onChange={(e) => { const unit = e.target.value as SummaryUnit; const { currency: _c, ...rest } = it; onChange(unit === 'money' ? { ...it, unit } : { ...rest, unit }); }}>
            {UNITS.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
          </select>
        </label>
        {it.unit === 'money' && (
          <label className="flex-[0_1_100px]">
            <span className="mb-1 block text-[12px] font-medium text-muted">Currency</span>
            <input className="field font-mono" maxLength={3} value={it.currency ?? ''} placeholder="EUR"
              onChange={(e) => { const c = e.target.value.toUpperCase().replace(/[^A-Z]/g, ''); const { currency: _c, ...rest } = it; onChange(c ? { ...rest, currency: c } : rest); }} />
          </label>
        )}
        <label className="flex-[0_1_180px]">
          <span className="mb-1 block text-[12px] font-medium text-muted">A rise is</span>
          <select className="field" value={it.better ?? 'up'} onChange={(e) => onChange({ ...it, better: e.target.value as SummaryBetter })}>
            <option value="up">Good</option><option value="down">Bad</option><option value="none">Neither</option>
          </select>
        </label>
        <button className="inline-flex cursor-pointer items-center gap-1 pb-2 text-[12px] text-muted hover:text-fg" onClick={() => setCols(!cols)}>
          {cols ? <ChevronDown size={13} /> : <ChevronRight size={13} />}Columns
        </button>
      </div>
      {cols && (
        <div className="mt-2 grid gap-3 sm:grid-cols-3">
          {it.viz !== 'number' && (
            <Field label={it.viz === 'line' ? 'Time column (x)' : 'Label column (x)'} hint="Default: the first fitting column">
              <input className="field font-mono" value={it.sql.x ?? ''} onChange={(e) => sql({ x: e.target.value.trim() || undefined })} />
            </Field>
          )}
          <Field label={it.viz === 'line' ? 'Value columns (y)' : 'Value column (y)'} hint={it.viz === 'line' ? 'Comma-separated. Default: the numeric ones' : 'Default: the first numeric one'}>
            <input className="field font-mono" value={yText}
              onChange={(e) => { setYText(e.target.value); const y = e.target.value.split(',').map((x) => x.trim()).filter(Boolean); sql({ y: y.length ? y : undefined }); }} />
          </Field>
          {it.viz === 'line' && (
            <Field label="Series column" hint="Its values become the lines">
              <input className="field font-mono" value={it.sql.series ?? ''} onChange={(e) => sql({ series: e.target.value.trim() || undefined })} />
            </Field>
          )}
        </div>
      )}
    </div>
  );
}
