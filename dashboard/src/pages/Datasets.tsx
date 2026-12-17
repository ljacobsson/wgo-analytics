import { useState } from 'react';
import { Bot, Code2, Eye, EyeOff, KeyRound, Pencil, Play, Plus, RotateCw, Sheet, Trash2, Upload } from 'lucide-react';
import type { DatasetListItem, ImportResult } from '../api/contract';
import { DATASET_NAME_RE } from '../api/contract';
import { useCreateDataset, useDataset, useDatasets, useDeleteDataset, useImportKey, useImportRecords, useRotateImportKey, useUpdateDataset } from '../api/hooks';
import { cn, fmtNum, relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { navigate, pageHref, useRoute } from '../lib/router';
import { openInSqlEditor } from '../sql/handoff';
import { ResultsGrid } from '../sql/ResultsGrid';
import { Button, Card, CopyButton, Dialog, Drawer, EmptyState, ErrorState, Field, Segmented, Skeleton, useToast } from '../ui/kit';
import { RowsSkeleton, TableHead } from './common';

const COLS = 'grid-cols-[minmax(200px,1.6fr)_minmax(130px,1fr)_90px_90px_120px_40px]';
const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);
const keyText = (keyFields: string[]) => (keyFields.length ? keyFields.join(' + ') : 'content');
const keyHint = (keyFields: string[]) => (keyFields.length
  ? `A record whose ${keyFields.join(' + ')} was sent before replaces it.`
  : 'No key fields: identical records are kept once, and a changed record is a new row.');

/** Datasets: data other systems send (a CRM, an ERP…), as tables of the project. */
export function DatasetsPage() {
  const { project } = useProject();
  const list = useDatasets(project.id);
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  if (list.isError) return <ErrorState error={list.error} retry={() => list.refetch()} />;
  return (
    <div className="space-y-4">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <p className="max-w-3xl text-[13px] text-muted">
          Bring in data from your CRM, ERP, billing or support tools. Each dataset is a table with its own name and columns discovered from the records,
          ready to query in the SQL editor, to chart on dashboards and to report on in executive summaries. Records are matched on their key, so sending one again
          updates it instead of adding a duplicate.
        </p>
        <Button variant="primary" className="shrink-0" onClick={() => setCreating(true)}><Plus size={15} />New dataset</Button>
      </div>
      <Card className="@container overflow-x-auto">
        <div className="min-w-[760px]">
          <TableHead className={COLS} cols={['Dataset', 'Matched on', ['Columns', 'text-right'], ['Size', 'text-right'], ['Last import', 'text-right'], '']} />
          {!list.data ? <RowsSkeleton n={3} />
            : list.data.length === 0 ? (
              <EmptyState pinned icon={<Sheet size={22} />} title="No datasets yet"
                action={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={15} />Create a dataset</Button>}>
                Send records to the webhook below and the dataset is created by the first request, or create it here first to choose its key.
              </EmptyState>)
            : list.data.map((d) => <DatasetRow key={d.id} d={d} open={() => setOpenId(d.id)} />)}
        </div>
      </Card>
      <SendData pid={project.id} owner={project.role === 'owner'} example={list.data?.[0]?.name} />
      <CreateDialog open={creating} onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setOpenId(id); }} />
      <DatasetDrawer id={openId} onClose={() => setOpenId(null)} />
    </div>
  );
}

function DatasetRow({ d, open }: { d: DatasetListItem; open: () => void }) {
  const { project } = useProject();
  const route = useRoute();
  const query = () => {
    openInSqlEditor(project.id, `SELECT *\nFROM ${d.name}\nORDER BY _imported_at DESC\nLIMIT 100`, d.name);
    navigate(pageHref(project.id, 'sql', route.params));
  };
  return (
    <div className={`group grid ${COLS} items-center gap-4 border-b border-line/60 px-4 py-3 text-[13px] transition-colors hover:bg-[var(--hl)]`}>
      <div className="min-w-0">
        <button onClick={open} className="block max-w-full truncate text-left font-mono font-medium hover:text-accent hover:underline cursor-pointer">{d.name}</button>
        {d.description && <div className="mt-0.5 truncate text-[12px] text-faint">{d.description}</div>}
      </div>
      <div className="min-w-0 truncate font-mono text-[12px] text-muted" title={keyHint(d.keyFields)}>{keyText(d.keyFields)}</div>
      <div className="text-right tnum">{d.columns.length}</div>
      <div className="text-right tnum text-muted">{d.stats.files ? fmtBytes(d.stats.bytes) : '–'}</div>
      <div className="text-right text-[12.5px] text-muted">{d.stats.lastImportAt ? relTime(d.stats.lastImportAt) : 'Never'}</div>
      <div className="flex justify-end">
        <button onClick={query} className="rounded-md p-1.5 text-muted hover:bg-[var(--hl)] hover:text-fg cursor-pointer" title="Query in the SQL editor"><Play size={14} /></button>
      </div>
    </div>
  );
}

function CreateDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (id: string) => void }) {
  const { project } = useProject();
  const create = useCreateDataset(project.id);
  const toast = useToast();
  const [name, setName] = useState('');
  const [key, setKey] = useState('id');
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');
  const nameOk = DATASET_NAME_RE.test(name);
  const submit = () => {
    setError('');
    const keyFields = key.split(',').map((x) => x.trim()).filter(Boolean);
    create.mutate({ name, description: description.trim() || null, keyFields }, {
      onSuccess: (d) => { toast({ title: 'Dataset created', body: d.name, tone: 'good' }); setName(''); setDescription(''); setKey('id'); onCreated(d.id); },
      onError: (e) => setError((e as Error).message),
    });
  };
  return (
    <Dialog open={open} onClose={onClose} title="New dataset" width={520}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!nameOk || create.isPending} onClick={submit}>Create</Button></>}>
      <div className="space-y-3">
        <Field label="Name" hint="The table name in SQL: lowercase letters, digits and _, e.g. crm_contacts">
          <input autoFocus className="field font-mono" maxLength={63} value={name} placeholder="crm_contacts" onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'))} />
        </Field>
        <Field label="Key fields" hint="Records with the same values here are the same record: a new one replaces the old. Several fields: separate them with commas. Nested fields: properties.id. Leave empty to match records on their whole content.">
          <input className="field font-mono" value={key} placeholder="id" onChange={(e) => setKey(e.target.value)} />
        </Field>
        <Field label="Description">
          <input className="field" maxLength={500} value={description} placeholder="Contacts from HubSpot, sent by a workflow on every change" onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <p className="text-[12px] text-faint">The key can’t change later. Columns are added as records arrive.</p>
        {error && <p className="rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">{error}</p>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- one dataset

function DatasetDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { project } = useProject();
  const route = useRoute();
  const toast = useToast();
  const d = useDataset(project.id, id);
  const update = useUpdateDataset(project.id);
  const del = useDeleteDataset(project.id);
  const [tab, setTab] = useState<'columns' | 'records' | 'import'>('columns');
  const [editing, setEditing] = useState<{ name: string; description: string } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const owner = project.role === 'owner';
  const data = d.data;
  const close = () => { setEditing(null); setTab('columns'); setSelected(null); onClose(); };
  const query = () => {
    if (!data) return;
    openInSqlEditor(project.id, `SELECT *\nFROM ${data.name}\nORDER BY _imported_at DESC\nLIMIT 100`, data.name);
    navigate(pageHref(project.id, 'sql', route.params));
  };
  const saveEdit = () => {
    if (!data || !editing) return;
    update.mutate({ id: data.id, input: { name: editing.name, description: editing.description.trim() || null } }, {
      onSuccess: () => { setEditing(null); toast({ title: 'Dataset saved', tone: 'good' }); },
      onError: (e) => toast({ title: 'Couldn’t save', body: (e as Error).message, tone: 'bad' }),
    });
  };
  return (
    <Drawer open={!!id} onClose={close} width={760} title={data ? <span className="font-mono">{data.name}</span> : 'Dataset'}>
      {d.isError ? <div className="p-5"><ErrorState error={d.error} retry={() => d.refetch()} /></div> : !data ? <div className="space-y-3 p-5"><Skeleton className="h-16" /><Skeleton className="h-64" /></div> : (
        <div className="space-y-4 p-5">
          {editing ? (
            <Card className="space-y-3 p-4">
              <Field label="Name" hint="Queries and summaries that use the old name stop working until you change them">
                <input className="field font-mono" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} />
              </Field>
              <Field label="Description"><input className="field" maxLength={500} value={editing.description} onChange={(e) => setEditing({ ...editing, description: e.target.value })} /></Field>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
                <Button variant="primary" disabled={!DATASET_NAME_RE.test(editing.name) || update.isPending} onClick={saveEdit}>Save</Button>
              </div>
            </Card>
          ) : (
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1 text-[13px]">
                {data.description && <p className="text-muted">{data.description}</p>}
                <p className="text-muted"><span className="tnum font-medium text-fg">{fmtNum(data.rows)}</span> record{data.rows === 1 ? '' : 's'}, {data.columns.length} column{data.columns.length === 1 ? '' : 's'}, {fmtBytes(data.stats.bytes)} in {fmtNum(data.stats.files)} file{data.stats.files === 1 ? '' : 's'}{data.stats.lastImportAt ? `, last import ${relTime(data.stats.lastImportAt)}` : ''}.</p>
                <p className="text-muted">Matched on <span className="font-mono text-fg">{keyText(data.keyFields)}</span>. {keyHint(data.keyFields)}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" onClick={query}><Play size={14} />Query</Button>
                <Button variant="ghost" onClick={() => setEditing({ name: data.name, description: data.description ?? '' })} title="Rename"><Pencil size={14} /></Button>
                {owner && <Button variant="ghost" onClick={() => setConfirm(true)} title="Delete the dataset"><Trash2 size={14} /></Button>}
              </div>
            </div>
          )}
          <Segmented value={tab} onChange={setTab} options={[{ value: 'columns', label: 'Columns' }, { value: 'records', label: 'Latest records' }, { value: 'import', label: 'Import' }]} />
          {tab === 'columns' && (
            data.columns.length === 0 ? <p className="text-[13px] text-muted">No columns yet: they appear with the first records.</p> : (
              <Card className="overflow-x-auto">
                <div className="min-w-[520px]">
                  <TableHead className="grid-cols-[minmax(160px,1fr)_110px_minmax(160px,1fr)_110px]" cols={['Column', 'Type', 'From the record', 'First seen']} />
                  {[{ name: '_key', type: 'VARCHAR', from: 'the key', firstSeen: null }, { name: '_imported_at', type: 'TIMESTAMP', from: 'when it arrived', firstSeen: null },
                    ...data.columns.map((c) => ({ name: c.name, type: c.type, from: c.path.join('.'), firstSeen: c.firstSeen })),
                    { name: '_record', type: 'JSON', from: 'the whole record', firstSeen: null }].map((c) => (
                    <div key={c.name} className="grid grid-cols-[minmax(160px,1fr)_110px_minmax(160px,1fr)_110px] items-center gap-4 border-b border-line/60 px-4 py-2 text-[12.5px]">
                      <span className={cn('truncate font-mono', c.name.startsWith('_') && !c.firstSeen ? 'text-faint' : 'text-fg')}>{c.name}</span>
                      <span className="font-mono text-[11.5px] text-muted">{c.type.toLowerCase()}</span>
                      <span className="truncate font-mono text-[11.5px] text-muted">{c.from}</span>
                      <span className="text-[12px] text-faint">{c.firstSeen ? relTime(c.firstSeen) : ''}</span>
                    </div>
                  ))}
                </div>
              </Card>
            ))}
          {tab === 'records' && (
            data.sample.rows.length === 0 ? <p className="text-[13px] text-muted">No records yet.</p>
              : <div className="h-[420px] overflow-hidden rounded-xl border border-line"><ResultsGrid columns={data.sample.columns} rows={data.sample.rows} selected={selected} onSelect={setSelected} /></div>
          )}
          {tab === 'import' && <ImportBox id={data.id} />}
        </div>
      )}
      <Dialog open={confirm} onClose={() => setConfirm(false)} title={`Delete ${data?.name ?? 'the dataset'}?`}
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button><Button variant="danger" disabled={del.isPending} onClick={() => data && del.mutate(data.id, {
          onSuccess: () => { setConfirm(false); close(); toast({ title: 'Dataset deleted', body: data.name, tone: 'good' }); },
          onError: (e) => toast({ title: 'Couldn’t delete', body: (e as Error).message, tone: 'bad' }),
        })}>Delete</Button></>}>
        <p className="text-[13px] text-muted">All {fmtNum(data?.rows ?? 0)} records are deleted, and queries, dashboard tiles and summaries that use the table stop working. A system that still sends records to it creates it again.</p>
      </Dialog>
    </Drawer>
  );
}

/** Paste records (JSON or NDJSON) or pick a file of them. */
function ImportBox({ id }: { id: string }) {
  const { project } = useProject();
  const imp = useImportRecords(project.id);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const parse = (): unknown[] | object => {
    const t = text.trim();
    try {
      const v = JSON.parse(t);
      return v;
    } catch {
      return t.split('\n').map((l) => l.trim()).filter(Boolean).map((l, i) => {
        try { return JSON.parse(l); } catch { throw new Error(`Line ${i + 1} isn’t JSON`); }
      });
    }
  };
  const submit = () => {
    setError(''); setResult(null);
    let body: unknown;
    try { body = parse(); } catch (e) { setError((e as Error).message); return; }
    imp.mutate({ id, body: body as never }, { onSuccess: (r) => { setResult(r); setText(''); }, onError: (e) => setError((e as Error).message) });
  };
  return (
    <div className="space-y-3">
      <p className="text-[12.5px] text-muted">Paste records as JSON (one object or a list) or NDJSON (one object per line), or pick a .json or .ndjson file. Up to 10,000 records at a time.</p>
      <textarea className="field min-h-[180px] font-mono !text-[12px]" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)}
        placeholder={'[\n  { "id": "c-1", "name": "Ada Lovelace", "company": { "name": "Acme" } }\n]'} />
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={!text.trim() || imp.isPending} onClick={submit}><Upload size={14} />Import</Button>
        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[13px] text-muted hover:text-fg">
          Choose a file
          <input type="file" accept=".json,.ndjson,.jsonl,application/json" className="hidden" onChange={async (e) => { const f = e.target.files?.[0]; if (f) setText(await f.text()); e.target.value = ''; }} />
        </label>
      </div>
      {error && <p className="rounded-lg bg-bad/10 px-3 py-2 text-[12.5px] text-bad">{error}</p>}
      {result && (
        <div className="rounded-lg border border-line px-3 py-2 text-[12.5px] text-muted">
          Stored {fmtNum(result.stored)} record{result.stored === 1 ? '' : 's'}{result.deleted ? `, deleted ${fmtNum(result.deleted)}` : ''}
          {result.rejectedCount ? `, rejected ${fmtNum(result.rejectedCount)}` : ''}.
          {result.newColumns.length > 0 && <> New or changed columns: <span className="font-mono">{result.newColumns.join(', ')}</span>.</>}
          {result.rejected.length > 0 && <ul className="mt-1 list-disc pl-5">{result.rejected.slice(0, 5).map((r) => <li key={`${r.delete ? 'd' : 'r'}${r.index}`}>{r.delete ? 'Delete' : 'Record'} {r.index + 1}: {r.reason}</li>)}</ul>}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- sending data

function SendData({ pid, owner, example }: { pid: string; owner: boolean; example?: string }) {
  const route = useRoute();
  const [via, setVia] = useState<'webhook' | 'mcp'>('webhook');
  const name = example ?? 'crm_contacts';
  const url = `${location.origin}/import/v1/${name}`;
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[14px] font-semibold">Send data</h2>
        <Segmented value={via} onChange={setVia} options={[
          { value: 'webhook', label: <span className="inline-flex items-center gap-1.5"><Code2 size={13} />Webhook</span> },
          { value: 'mcp', label: <span className="inline-flex items-center gap-1.5"><Bot size={13} />AI assistant (MCP)</span> },
        ]} />
      </div>
      {via === 'webhook' ? (
        <div className="mt-3 space-y-3 text-[12.5px] leading-relaxed text-muted">
          <p>
            Point your CRM’s or ERP’s webhook, a workflow tool or a script at <span className="font-mono text-fg">POST {location.origin}/import/v1/&#123;dataset&#125;</span> with the project’s import key.
            A dataset that doesn’t exist yet is created by its first request.
          </p>
          {owner ? <ImportKeyRow pid={pid} url={url} /> : (
            <p className="flex items-center gap-2 rounded-lg border border-line bg-[var(--hl)] px-3 py-2"><KeyRound size={14} className="text-faint" />The import key is a secret that project owners see here. Ask an owner of this project for it.</p>
          )}
          <ul className="list-disc space-y-1 pl-5">
            <li>The body is one record (a JSON object), a list of records, NDJSON, or <span className="font-mono">{'{"records": [...], "delete": ["id-1"]}'}</span> to delete records by key too. At most 10,000 records and 5 MB per request; gzip is fine.</li>
            <li>The key: <span className="font-mono">?key=account_id</span> (or <span className="font-mono">?key=order,line</span>) on the request that creates the dataset. Without it, the first of id, _id, uuid, key that every record has, or the record’s whole content.</li>
            <li>The key travels in the header <span className="font-mono">x-wgo-import-key</span>, or as <span className="font-mono">Authorization: Bearer</span>, or <span className="font-mono">?token=</span> for systems that can only set a URL.</li>
            <li>Nested objects become columns of their own (<span className="font-mono">properties.email</span> → <span className="font-mono">properties_email</span>); numbers and dates sent as text are typed as such.</li>
          </ul>
        </div>
      ) : (
        <div className="mt-3 space-y-2 text-[12.5px] leading-relaxed text-muted">
          <p>
            An AI assistant connected to WGO can import records with the <span className="font-mono text-fg">import_records</span> tool, for example from a spreadsheet or another
            tool’s export you give it, see what’s there with <span className="font-mono text-fg">list_datasets</span> and query it with <span className="font-mono text-fg">run_sql</span>.
            It acts as you, so no key is needed.
          </p>
          <p>Try: “Import the deals in deals.csv into a dataset called crm_deals, keyed by deal id, and tell me the won revenue per month.”</p>
          <a href={'#' + pageHref(pid, 'mcp', route.params)} className="inline-block text-accent hover:underline">Connect an AI assistant</a>
        </div>
      )}
    </Card>
  );
}

function ImportKeyRow({ pid, url }: { pid: string; url: string }) {
  const toast = useToast();
  const k = useImportKey(pid, true);
  const rotate = useRotateImportKey(pid);
  const [reveal, setReveal] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const key = k.data?.importKey;
  const cmd = `curl -X POST '${url}' -H 'x-wgo-import-key: ${key ?? 'ik_…'}' -H 'content-type: application/json' -d '[{"id": "c-1", "name": "Ada Lovelace", "company": {"name": "Acme"}}]'`;
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-[220px] flex-1 items-center gap-2 rounded-lg border border-line bg-[var(--hl)] px-3 py-2"><KeyRound size={14} className="text-faint" />
          {key ? <code className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{reveal ? key : key.slice(0, 6) + '•'.repeat(Math.max(8, key.length - 10)) + key.slice(-4)}</code> : <Skeleton className="h-4 flex-1" />}
          <button onClick={() => setReveal(!reveal)} className="text-faint hover:text-fg cursor-pointer" aria-label={reveal ? 'Hide key' : 'Show key'}>{reveal ? <EyeOff size={15} /> : <Eye size={15} />}</button></div>
        {key && <CopyButton text={key} className="!py-2" />}
        <Button variant="danger" onClick={() => setConfirm(true)}><RotateCw size={14} />Rotate key</Button>
      </div>
      <p className="text-[12px] text-faint">The key can only add and delete records: it can’t read anything. Keep it in the sending system, never in a web page.</p>
      <div className="flex items-center gap-2 rounded-lg border border-line bg-[var(--hl)] px-3 py-2"><code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11.5px]">{cmd}</code><CopyButton text={cmd} /></div>
      <Dialog open={confirm} onClose={() => setConfirm(false)} title="Rotate import key?"
        footer={<><Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button><Button variant="danger" disabled={rotate.isPending} onClick={() => rotate.mutate(undefined, { onSuccess: () => { setConfirm(false); toast({ title: 'Import key rotated', body: 'Update it in the systems that send data.', tone: 'good' }); } })}>Rotate key</Button></>}>
        <p className="text-[13px] text-muted">The current key stops working at once: every system that sends records needs the new one.</p>
      </Dialog>
    </>
  );
}
