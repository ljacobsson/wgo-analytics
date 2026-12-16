import { useId, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ExternalLink, Plus, Trash2 } from 'lucide-react';
import {
  FLAG_FIELD_PREFIXES, FLAG_FIELDS, type Flag, type FlagChange, type FlagVariant, type FlagChangeType, type FlagCondition, type FlagOp, type FlagStatus,
} from '../../api/contract';
import { useFlagAttributes, useFlagEditorLink, useSite } from '../../api/hooks';
import { cn } from '../../lib/format';
import { useProject } from '../../lib/project';
import { Button, Card, useToast } from '../../ui/kit';
import { Popover } from '../../ui/Popover';

// ---------------------------------------------------------------- status

const STATUS: Record<FlagStatus, { label: string; dot: string }> = {
  active: { label: 'Active', dot: 'bg-good' },
  paused: { label: 'Paused', dot: 'bg-warn' },
  draft: { label: 'Draft', dot: 'bg-[var(--line-strong)]' },
  completed: { label: 'Completed', dot: 'bg-[var(--s1)]' },
};
export function FlagStatusText({ s, label }: { s: FlagStatus; label?: string }) {
  return <span className="inline-flex items-center gap-1.5 text-[12.5px]"><i className={cn('h-1.5 w-1.5 shrink-0 rounded-full', STATUS[s].dot)} />{label ?? STATUS[s].label}</span>;
}

export function Section({ title, sub, right, children, className }: { title: string; sub?: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Card className={cn('p-4 sm:p-5', className)}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex-fill">
          <h3 className="text-[14px] font-semibold">{title}</h3>
          {sub && <p className="mt-0.5 text-[12.5px] text-muted">{sub}</p>}
        </div>
        {right}
      </div>
      <div className="mt-4">{children}</div>
    </Card>
  );
}

export const iconBtn = 'rounded-md p-1.5 text-muted hover:bg-[var(--hl)] hover:text-fg cursor-pointer disabled:opacity-40 disabled:cursor-default';

// ---------------------------------------------------------------- conditions

const FIELD_LABEL: Record<string, string> = {
  url: 'URL', path: 'Path', referrer: 'Referrer', utm_source: 'UTM source', utm_medium: 'UTM medium', utm_campaign: 'UTM campaign',
  utm_term: 'UTM term', utm_content: 'UTM content', device: 'Device', browser: 'Browser', os: 'OS', language: 'Language',
  timezone: 'Time zone', screenWidth: 'Screen width', country: 'Country', userId: 'User id', newVisitor: 'New visitor',
  release: 'Release', environment: 'Environment',
};
export const fieldText = (f: string) => FIELD_LABEL[f] ?? f;

export const OPS: { op: FlagOp; label: string; arg: 'value' | 'values' | 'none' }[] = [
  { op: 'eq', label: 'equals', arg: 'value' }, { op: 'neq', label: 'does not equal', arg: 'value' },
  { op: 'in', label: 'is one of', arg: 'values' }, { op: 'not_in', label: 'is none of', arg: 'values' },
  { op: 'contains', label: 'contains', arg: 'value' }, { op: 'not_contains', label: 'does not contain', arg: 'value' },
  { op: 'starts_with', label: 'begins with', arg: 'value' }, { op: 'ends_with', label: 'ends with', arg: 'value' },
  { op: 'regex', label: 'matches regex', arg: 'value' },
  { op: 'gt', label: '>', arg: 'value' }, { op: 'gte', label: '≥', arg: 'value' }, { op: 'lt', label: '<', arg: 'value' }, { op: 'lte', label: '≤', arg: 'value' },
  { op: 'semver_gt', label: 'version >', arg: 'value' }, { op: 'semver_gte', label: 'version ≥', arg: 'value' },
  { op: 'semver_lt', label: 'version <', arg: 'value' }, { op: 'semver_lte', label: 'version ≤', arg: 'value' },
  { op: 'set', label: 'is set', arg: 'none' }, { op: 'not_set', label: 'is not set', arg: 'none' },
];
const opOf = (op: FlagOp) => OPS.find((o) => o.op === op) ?? OPS[0];

/** jwt., header., cookie. and storage. values compare lower-cased, and the site only gets their hashes. */
export const isPrivate = (c: FlagCondition) =>
  /^(jwt|header|cookie|storage)\./.test(c.field) && (c.op === 'eq' || c.op === 'neq' || c.op === 'in' || c.op === 'not_in');

export function describeCondition(c: FlagCondition): string {
  const o = opOf(c.op);
  const v = o.arg === 'values' ? (c.values ?? []).slice(0, 3).join(', ') + ((c.values?.length ?? 0) > 3 ? ` +${c.values!.length - 3}` : '') : o.arg === 'value' ? c.value ?? '' : '';
  return `${fieldText(c.field)} ${o.label}${v ? ` ${v}` : ''}`;
}
export const describeConditions = (cs: FlagCondition[], none = 'Everyone') => (cs.length ? cs.map(describeCondition).join(' and ') : none);

/** A field is a known one, or one of the prefixes with a name after it. */
export const validField = (f: string) =>
  (FLAG_FIELDS as readonly string[]).includes(f) || FLAG_FIELD_PREFIXES.some((p) => f.startsWith(p) && f.length > p.length);

export function conditionProblems(cs: FlagCondition[], where: string): string[] {
  const out: string[] = [];
  cs.forEach((c, i) => {
    const n = `${where}, condition ${i + 1}`;
    if (!validField(c.field)) out.push(`${n}: “${c.field || '(empty)'}” is not a field WGO knows. Use one from the list or jwt., header., cookie., storage. or query. with a name.`);
    const a = opOf(c.op).arg;
    if (a === 'value' && !(c.value ?? '').trim()) out.push(`${n}: needs a value`);
    if (a === 'values' && !(c.values ?? []).length) out.push(`${n}: needs at least one value`);
    if (c.op === 'regex' && c.value) { try { new RegExp(c.value); } catch { out.push(`${n}: the regular expression is not valid`); } }
  });
  return out;
}

/** Drops the value fields an operator doesn't use, so the saved condition is clean. */
export function cleanCondition(c: FlagCondition): FlagCondition {
  const a = opOf(c.op).arg;
  const out: FlagCondition = { field: c.field.trim(), op: c.op };
  if (a === 'value') out.value = (c.value ?? '').trim();
  if (a === 'values') out.values = (c.values ?? []).map((v) => v.trim()).filter(Boolean);
  return out;
}

function ValuesInput({ values, onChange }: { values: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState(values.join('\n'));
  return (
    <textarea className="field min-h-[34px] font-mono text-[12.5px]" rows={Math.min(6, Math.max(1, values.length))} value={text}
      placeholder="One per line, or separated by commas"
      onChange={(e) => { setText(e.target.value); onChange(e.target.value.split(/[\n,]/).map((v) => v.trim()).filter(Boolean)); }} />
  );
}

/** Rows of field / operator / value, all of which must match. Field names autocomplete from what the visual editor saw. */
export function ConditionsEditor({ conditions, onChange, empty = 'No conditions: everyone matches.', addLabel = 'Add condition' }: {
  conditions: FlagCondition[]; onChange: (c: FlagCondition[]) => void; empty?: string; addLabel?: string;
}) {
  const { project } = useProject();
  const attrs = useFlagAttributes(project.id);
  const list = useId();
  const set = (i: number, p: Partial<FlagCondition>) => onChange(conditions.map((c, k) => (k === i ? { ...c, ...p } : c)));
  const suggestions = [...FLAG_FIELDS, ...(attrs.data ?? []).map((a) => a.name), ...FLAG_FIELD_PREFIXES];
  return (
    <div className="space-y-2">
      <datalist id={list}>{[...new Set(suggestions)].map((f) => <option key={f} value={f}>{FIELD_LABEL[f] ?? ''}</option>)}</datalist>
      {!conditions.length && <p className="text-[12.5px] text-faint">{empty}</p>}
      {conditions.map((c, i) => {
        const a = opOf(c.op).arg;
        return (
          <div key={i}>
            <div className="flex flex-wrap items-start gap-2">
              {i > 0 && <span className="mt-2 w-7 shrink-0 text-[12px] text-faint">and</span>}
              <input className="field !w-[200px] grow-0 font-mono text-[12.5px] max-sm:!w-full" list={list} value={c.field} placeholder="jwt.email" aria-label="Field"
                onChange={(e) => set(i, { field: e.target.value })} spellCheck={false} />
              <select className="field !w-[160px] max-sm:flex-1" aria-label="Operator" value={c.op} onChange={(e) => set(i, { op: e.target.value as FlagOp })}>
                {OPS.map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}
              </select>
              {a === 'value' && <input className="field flex-fill font-mono text-[12.5px]" value={c.value ?? ''} aria-label="Value" placeholder="Value" onChange={(e) => set(i, { value: e.target.value })} />}
              {a === 'values' && <div className="flex-fill"><ValuesInput values={c.values ?? []} onChange={(values) => set(i, { values })} /></div>}
              {a === 'none' && <span className="flex-fill" />}
              <button className={cn(iconBtn, 'mt-0.5 hover:!text-bad')} title="Remove condition" onClick={() => onChange(conditions.filter((_, k) => k !== i))}><Trash2 size={14} /></button>
            </div>
            {isPrivate(c) && <p className="mt-1 text-[11.5px] text-faint sm:pl-9">Compared without case and spaces around it. Your site only gets a hash of the value, so a list of emails isn’t readable in its page.</p>}
          </div>
        );
      })}
      <button className="inline-flex items-center gap-1 text-[12.5px] font-medium text-accent hover:underline cursor-pointer"
        onClick={() => onChange([...conditions, { field: '', op: 'eq', value: '' }])}><Plus size={13} />{addLabel}</button>
    </div>
  );
}

// ---------------------------------------------------------------- pages

export function PagesInput({ pages, onChange, placeholder = 'Every page' }: { pages: string[]; onChange: (p: string[]) => void; placeholder?: string }) {
  const [text, setText] = useState(pages.join(', '));
  return (
    <input className="field font-mono text-[12.5px]" value={text} placeholder={placeholder} spellCheck={false}
      onChange={(e) => { setText(e.target.value); onChange(e.target.value.split(/[\s,]+/).map((v) => v.trim()).filter(Boolean)); }} />
  );
}
export const pagesText = (pages: string[]) => (pages.length ? pages.slice(0, 2).join(', ') + (pages.length > 2 ? ` +${pages.length - 2}` : '') : 'every page');

// ---------------------------------------------------------------- changes

export const CHANGE_TYPES: { type: FlagChangeType; label: string }[] = [
  { type: 'hide', label: 'Hide' }, { type: 'show', label: 'Show (if hidden)' }, { type: 'text', label: 'Change text' },
  { type: 'html', label: 'Insert or replace HTML' }, { type: 'attr', label: 'Set attribute' }, { type: 'style', label: 'Set style' },
  { type: 'class', label: 'Add or remove class' }, { type: 'css', label: 'Add CSS' }, { type: 'redirect', label: 'Redirect to URL' },
];

export function describeChange(c: FlagChange): string {
  const v = (c.value ?? '').replace(/\s+/g, ' ');
  const short = v.length > 60 ? v.slice(0, 57) + '…' : v;
  switch (c.type) {
    case 'hide': return `Hide ${c.selector}`;
    case 'show': return `Show ${c.selector}`;
    case 'text': return `${c.selector}: text “${short}”`;
    case 'html': return `${c.selector}: ${c.position && c.position !== 'replace' ? `HTML ${c.position}` : 'HTML replaced'}`;
    case 'attr': return `${c.selector}: ${c.name}="${short}"`;
    case 'style': return `${c.selector}: ${short}`;
    case 'class': return `${c.selector}: ${c.remove ? 'remove' : 'add'} class ${short}`;
    case 'css': return `CSS: ${short}`;
    case 'redirect': return `Redirect to ${short}`;
  }
}

export function changeProblems(cs: FlagChange[], where: string): string[] {
  const out: string[] = [];
  cs.forEach((c, i) => {
    const n = `${where}, change ${i + 1}`;
    if (c.type !== 'css' && c.type !== 'redirect' && !(c.selector ?? '').trim()) out.push(`${n}: needs a CSS selector`);
    if (c.type !== 'css' && c.type !== 'redirect' && c.selector) { try { document.createDocumentFragment().querySelector(c.selector); } catch { out.push(`${n}: “${c.selector}” is not a valid CSS selector`); } }
    if (['text', 'attr', 'style', 'class', 'css', 'redirect'].includes(c.type) && c.type !== 'text' && !(c.value ?? '').trim()) out.push(`${n}: needs a value`);
    if (c.type === 'attr' && (!c.name || /^on/i.test(c.name))) out.push(`${n}: needs an attribute name (event handlers like onclick are not allowed)`);
  });
  return out;
}

const nextChangeId = (cs: FlagChange[]) => { let n = cs.length + 1; const ids = new Set(cs.map((c) => c.id)); while (ids.has(`c${n}`)) n++; return `c${n}`; };
export const newChange = (cs: FlagChange[], type: FlagChangeType = 'hide', selector = ''): FlagChange => ({ id: nextChangeId(cs), type, selector });

function ChangeRow({ c, i, n, onChange, onMove, onDelete }: { c: FlagChange; i: number; n: number; onChange: (c: FlagChange) => void; onMove: (d: -1 | 1) => void; onDelete: () => void }) {
  const [open, setOpen] = useState(!c.selector && c.type !== 'css' && c.type !== 'redirect');
  const set = (p: Partial<FlagChange>) => onChange({ ...c, ...p });
  const needsSel = c.type !== 'css' && c.type !== 'redirect';
  return (
    <div className="rounded-lg border border-line">
      <div className="flex items-center gap-2 px-3 py-2">
        <button className="min-w-0 flex-1 truncate text-left text-[12.5px] cursor-pointer" onClick={() => setOpen(!open)} title={open ? 'Collapse' : 'Edit'}>
          <span className="font-mono">{describeChange(c)}</span>
          {!!c.pages?.length && <span className="ml-2 text-faint">on {pagesText(c.pages)}</span>}
        </button>
        <button className={iconBtn} disabled={i === 0} title="Move up" onClick={() => onMove(-1)}><ArrowUp size={13} /></button>
        <button className={iconBtn} disabled={i === n - 1} title="Move down" onClick={() => onMove(1)}><ArrowDown size={13} /></button>
        <button className={cn(iconBtn, 'hover:!text-bad')} title="Remove change" onClick={onDelete}><Trash2 size={13} /></button>
      </div>
      {open && (
        <div className="grid gap-2 border-t border-line/60 px-3 py-3 sm:grid-cols-2">
          <label className="text-[12px] text-muted">What
            <select className="field mt-1" value={c.type} onChange={(e) => set({ type: e.target.value as FlagChangeType })}>
              {CHANGE_TYPES.map((t) => <option key={t.type} value={t.type}>{t.label}</option>)}
            </select>
          </label>
          {needsSel && <label className="text-[12px] text-muted">Elements (CSS selector)
            <input className="field mt-1 font-mono text-[12.5px]" value={c.selector ?? ''} placeholder="#checkout-cta" spellCheck={false} onChange={(e) => set({ selector: e.target.value })} />
          </label>}
          {c.type === 'attr' && <label className="text-[12px] text-muted">Attribute
            <input className="field mt-1 font-mono text-[12.5px]" value={c.name ?? ''} placeholder="href" onChange={(e) => set({ name: e.target.value })} />
          </label>}
          {c.type === 'html' && <label className="text-[12px] text-muted">Where
            <select className="field mt-1" value={c.position ?? 'replace'} onChange={(e) => set({ position: e.target.value as FlagChange['position'] })}>
              <option value="replace">Replace the element’s content</option><option value="before">Before the element</option>
              <option value="after">After the element</option><option value="prepend">At the start, inside it</option><option value="append">At the end, inside it</option>
            </select>
          </label>}
          {c.type === 'class' && <label className="text-[12px] text-muted">Action
            <select className="field mt-1" value={c.remove ? 'remove' : 'add'} onChange={(e) => set({ remove: e.target.value === 'remove' })}>
              <option value="add">Add the classes</option><option value="remove">Remove the classes</option>
            </select>
          </label>}
          {c.type !== 'hide' && c.type !== 'show' && (
            <label className="text-[12px] text-muted sm:col-span-2">{{ text: 'New text', html: 'HTML (scripts and event handlers are removed)', attr: 'Value', style: 'CSS declarations', class: 'Class names', css: 'Style sheet', redirect: 'Go to (same site; the query string is kept)' }[c.type]}
              {c.type === 'html' || c.type === 'css'
                ? <textarea className="field mt-1 min-h-[80px] font-mono text-[12.5px]" value={c.value ?? ''} spellCheck={false} onChange={(e) => set({ value: e.target.value })}
                    placeholder={c.type === 'css' ? '.banner { display: none }' : '<p>Free shipping today</p>'} />
                : <input className="field mt-1 text-[12.5px]" value={c.value ?? ''} onChange={(e) => set({ value: e.target.value })}
                    placeholder={{ text: 'Pay now', attr: '/pricing', style: 'color: #0a7; font-weight: 600', class: 'highlight', redirect: '/pricing-v2' }[c.type as string] ?? ''} />}
            </label>
          )}
          <label className="text-[12px] text-muted sm:col-span-2">Only on these pages
            <PagesInput pages={c.pages ?? []} onChange={(pages) => set({ pages })} placeholder="Every page it applies to (e.g. /pricing, /docs/*)" />
          </label>
        </div>
      )}
    </div>
  );
}

/** The changes of one variant, editable by hand (the visual editor is the easier way). */
export function ChangesEditor({ changes, onChange, empty }: { changes: FlagChange[]; onChange: (c: FlagChange[]) => void; empty: string }) {
  const move = (i: number, d: -1 | 1) => { const cs = [...changes]; [cs[i], cs[i + d]] = [cs[i + d], cs[i]]; onChange(cs); };
  return (
    <div className="space-y-2">
      {!changes.length && <p className="text-[12.5px] text-faint">{empty}</p>}
      {changes.map((c, i) => (
        <ChangeRow key={c.id} c={c} i={i} n={changes.length} onMove={(d) => move(i, d)}
          onChange={(nc) => onChange(changes.map((x, k) => (k === i ? nc : x)))} onDelete={() => onChange(changes.filter((_, k) => k !== i))} />
      ))}
      {changes.length < 50 && <button className="inline-flex items-center gap-1 text-[12.5px] font-medium text-accent hover:underline cursor-pointer" onClick={() => onChange([...changes, newChange(changes)])}><Plus size={13} />Add a change by hand</button>}
    </div>
  );
}

// ---------------------------------------------------------------- the visual editor

/** The page the editor opens first: the project's site and the first page that isn't a pattern. */
function startUrl(origin: string | null | undefined, f: Pick<Flag, 'pages'>): string {
  const page = f.pages.find((p) => !p.includes('*')) ?? '/';
  return origin ? origin.replace(/\/$/, '') + page : '';
}

/**
 * Opens the project's site with the visual editor: pick elements, change them, preview each variant and save. The
 * link holds a token for an hour; the dashboard never sees the page. The editor saves into a saved flag, so on a form
 * (`onSave`) it saves first: a new flag as a draft, an existing one with its unsaved changes.
 */
export function EditOnSite({ flag, dirty, onSave, variant = 'secondary', label = 'Edit on site' }: {
  flag: { id: string | null; pages: string[] }; dirty?: boolean; onSave?: () => Promise<{ id: string } | null>; variant?: 'primary' | 'secondary'; label?: string;
}) {
  const { project } = useProject();
  const site = useSite(project.id);
  const link = useFlagEditorLink(project.id);
  const toast = useToast();
  const anchor = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const mustSave = !!onSave && (!flag.id || !!dirty);
  const go = async () => {
    const w = window.open('about:blank', '_blank'); // now, while the click still counts: a window opened after the request is blocked
    try {
      let id = flag.id;
      if (mustSave) {
        setSaving(true);
        const f = await onSave!().finally(() => setSaving(false));
        if (!f) { w?.close(); setOpen(false); return; } // it didn't validate: the form shows why
        id = f.id;
      }
      if (!id) { w?.close(); return; }
      const l = await link.mutateAsync({ id, url: url.trim() || undefined });
      if (w) { w.opener = null; w.location.href = l.url; } else location.href = l.url;
      setOpen(false);
    } catch (e) {
      w?.close();
      toast({ title: 'Could not open the editor', body: (e as Error).message, tone: 'bad' });
    }
  };
  return (
    <>
      <span ref={anchor} className="inline-flex"><Button variant={variant} disabled={!flag.id && !onSave} title={!flag.id && !onSave ? 'Save it first: the editor saves into it' : undefined}
        onClick={() => { setUrl(startUrl(site.data?.origin, flag)); setOpen(true); }}><ExternalLink size={14} />{label}</Button></span>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} width={380}>
        <div className="space-y-3 p-4">
          <div>
            <div className="text-[13px] font-semibold">Open your site in the visual editor</div>
            <p className="mt-1 text-[12.5px] text-muted">Click elements on the page to hide, change or move them, and preview each variant. The WGO script on the page shows the editor; your visitors don’t see it.</p>
          </div>
          <label className="block text-[12px] text-muted">Page to open
            <input className="field mt-1 text-[12.5px]" value={url} placeholder="https://www.example.com/pricing" onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go()} autoFocus />
          </label>
          {mustSave ? <p className="text-[12px] text-muted">{flag.id ? 'Your changes here are saved first, so the editor sees them.' : 'It’s saved as a draft first: the editor saves into it.'}</p>
            : dirty && <p className="text-[12px] text-warn">You have unsaved changes here. Save first, or the editor won’t see them.</p>}
          <div className="flex justify-end"><Button variant="primary" disabled={saving || link.isPending || !/^https?:\/\/./.test(url.trim())} onClick={go}><ExternalLink size={14} />{saving ? 'Saving…' : link.isPending ? 'Opening…' : mustSave ? 'Save and open editor' : 'Open editor'}</Button></div>
          <p className="text-[11.5px] text-faint">The link works for an hour, only for members of this project.</p>
        </div>
      </Popover>
    </>
  );
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * A form's draft moved onto a newer saved copy (the visual editor saved in another tab): every field the form didn't
 * change since `base` (the copy it started from) takes the newer value; the form's own edits stay. Variants merge
 * field by field, matched by key, so an edited weight here keeps the changes the editor saved.
 */
export function rebase<D extends { variants: FlagVariant[] }>(draft: D, base: D, server: D): D {
  const out = { ...draft };
  for (const k of Object.keys(server) as (keyof D)[]) if (k !== 'variants' && same(draft[k], base[k])) out[k] = server[k];
  out.variants = draft.variants.map((v) => {
    const b = base.variants.find((x) => x.key === v.key), s = server.variants.find((x) => x.key === v.key);
    if (!b || !s) return v;
    const nv: Record<string, unknown> = { ...v };
    for (const f of Object.keys(s) as (keyof FlagVariant)[]) if (same(v[f], b[f])) nv[f] = s[f];
    return nv as unknown as FlagVariant;
  });
  return out;
}

/** "https://site/#wgo-preview=key:variant": shows that variant in that browser tab, without counting it. */
export const previewUrl = (origin: string, key: string, variant: string) => `${origin.replace(/\/$/, '')}/#wgo-preview=${encodeURIComponent(key)}:${encodeURIComponent(variant)}`;

export const KEY_RE = /^[a-z0-9_-]{1,60}$/;
export const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

// ---------------------------------------------------------------- variants

export const VARIANT_COLORS = ['var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s7)', 'var(--s5)'];
export const variantName = (v: Pick<FlagVariant, 'key' | 'name'>, i: number) => v.name || (i === 0 ? 'Control' : `Variant ${v.key}`);
export const splitText = (f: Pick<Flag, 'variants'>) => f.variants.map((v) => v.weight).join(' / ');

export function experimentStatus(f: Flag): string | undefined {
  if (f.status === 'completed') {
    const i = f.variants.findIndex((v) => v.key === f.winner);
    return i >= 0 ? `Shipped ${variantName(f.variants[i], i)}` : 'Ended';
  }
  if (f.status === 'active') return 'Running';
  return undefined;
}


export function Percent({ value, onChange, label }: { value: number; onChange: (n: number) => void; label: string }) {
  return (
    <div className="flex items-center gap-3">
      <input type="range" min={0} max={100} value={value} aria-label={label} className="min-w-0 flex-1 accent-accent cursor-pointer" onChange={(e) => onChange(Number(e.target.value))} />
      <div className="relative w-[76px] shrink-0">
        <input type="number" min={0} max={100} className="field !pr-6 text-right tnum" value={value} aria-label={label}
          onChange={(e) => onChange(Math.max(0, Math.min(100, Math.round(Number(e.target.value) || 0))))} />
        <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[12px] text-faint">%</span>
      </div>
    </div>
  );
}

