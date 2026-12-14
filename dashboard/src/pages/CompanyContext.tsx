import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ExternalLink, FilePlus2, GitBranch, RefreshCw } from 'lucide-react';
import type { CompanyContextFile, CompanyContextKind, CompanyContextState, CompanyContextWriteMode, CompanyContextWriteResult } from '../api/contract';
import {
  useAddCompanyContextStarter, useCompanyContext, useCompanyContextFile, useRefreshCompanyContext, useSaveCompanyContextSource, useWriteCompanyContextFile,
} from '../api/companyContext';
import { githubInstallUrl, useGithubRepos, useMe } from '../api/hooks';
import { cn, relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { pageHref, useRoute } from '../lib/router';
import { Button, Card, CardHeader, Drawer, ErrorState, Field, Segmented, Skeleton, useToast } from '../ui/kit';

/**
 * Company context: what WGO's writing knows about the business, kept as Markdown files in a GitHub repository the
 * project owns (backend lib/companyContext/). Read and written through the GitHub Agent's GitHub App, so that has to
 * be set up first. Owners choose the repository and add the starter files; anyone can read the files and propose
 * changes (members' changes become pull requests).
 */
export function CompanyContextPage() {
  const { project } = useProject();
  const q = useCompanyContext(project.id);
  if (q.isError) return <ErrorState error={q.error} retry={() => void q.refetch()} />;
  if (!q.data) return <div className="mx-auto max-w-[920px] space-y-4"><Skeleton className="h-28" /><Skeleton className="h-64" /></div>;
  const s = q.data;
  const ready = s.github.agentOn && s.github.appReady && s.github.installed;
  return (
    <div className="mx-auto max-w-[920px] space-y-4">
      <p className="text-[13px] leading-relaxed text-muted">
        What WGO knows about your business when it writes for you: who you are, what you offer and to whom, the claims you stand behind, your words, your
        voice and your brand book. It lives as Markdown files in a GitHub repository you own, so every change is versioned and can be reviewed. Outreach posts,
        AI search questions, site reviews and the GitHub Agent’s copy changes take the files that matter for each piece into account.
      </p>
      {!ready ? <SetupNeeded s={s} /> : (
        <>
          <Source s={s} />
          {s.source && <Files s={s} />}
          {s.source && s.brand && <Brand s={s} />}
          {s.source && <Assistants />}
        </>
      )}
      <Guide guide={s.guide} />
    </div>
  );
}

// ---------------------------------------------------------------- before the GitHub Agent is set up

function SetupNeeded({ s }: { s: CompanyContextState }) {
  const { project } = useProject();
  const route = useRoute();
  const me = useMe();
  const admin = !!me.data?.admin;
  const agentHref = '#' + pageHref(project.id, 'fix-agent', route.params);
  const steps: Array<{ done: boolean; text: string }> = [
    { done: s.github.agentOn, text: 'An admin of this WGO turns on the GitHub Agent.' },
    { done: s.github.appReady, text: 'An admin creates WGO’s GitHub App, once for every project.' },
    { done: s.github.installed, text: 'A project owner installs the app on the GitHub account the context repository is on.' },
  ];
  const canAct = s.github.agentOn ? (s.github.appReady ? s.canManage : admin) : admin;
  return (
    <Card>
      <CardHeader title="Set up the GitHub Agent first" sub="WGO reads and writes the company context through the GitHub Agent’s GitHub App, the same way it opens pull requests." />
      <ol className="space-y-2 px-4 pb-3 text-[12.5px]">
        {steps.map((x, i) => (
          <li key={i} className="flex gap-2.5">
            <span className={cn('grid h-5 w-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold', x.done ? 'bg-good/15 text-good' : 'bg-[var(--line-strong)] text-muted')}>{x.done ? '✓' : i + 1}</span>
            <span className={x.done ? 'text-faint' : 'text-fg'}>{x.text}</span>
          </li>
        ))}
        <li className="flex gap-2.5">
          <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-[var(--line-strong)] text-[11px] font-semibold text-muted">4</span>
          <span>Give the app access to the repository you keep the context in. A new private repository, e.g. <span className="font-mono text-[12px]">company-context</span>, works well; WGO can fill it with starter files.</span>
        </li>
      </ol>
      <div className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-3">
        {canAct
          ? <a href={agentHref}><Button variant="primary">Open the GitHub Agent’s configuration</Button></a>
          : <p className="text-[12.5px] text-muted">{!s.github.agentOn || !s.github.appReady ? 'Ask an admin of this WGO to do this.' : 'Ask a project owner to install it.'}</p>}
        <span className="text-[12px] text-faint">The app can read and write repository contents and open pull requests. It never touches CI workflows.</span>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- the repository

function Source({ s }: { s: CompanyContextState }) {
  const { project } = useProject();
  const toast = useToast();
  const owner = s.canManage;
  const repos = useGithubRepos(project.id, owner);
  const save = useSaveCompanyContextSource(project.id);
  const refresh = useRefreshCompanyContext(project.id);
  const cur = s.source;
  const [repo, setRepo] = useState(cur?.repo ?? '');
  const [branch, setBranch] = useState(cur?.branch ?? '');
  const [rootPath, setRootPath] = useState(cur?.rootPath ?? '');
  const [mode, setMode] = useState<CompanyContextWriteMode>(cur?.writeMode ?? 'commit');
  useEffect(() => { setRepo(cur?.repo ?? ''); setBranch(cur?.branch ?? ''); setRootPath(cur?.rootPath ?? ''); setMode(cur?.writeMode ?? 'commit'); }, [cur?.repo, cur?.branch, cur?.rootPath, cur?.writeMode]);
  const dirty = repo !== (cur?.repo ?? '') || branch !== (cur?.branch ?? '') || rootPath !== (cur?.rootPath ?? '') || mode !== (cur?.writeMode ?? 'commit');
  const fail = (title: string) => (e: unknown) => toast({ title, body: (e as Error).message, tone: 'bad' });
  const submit = () => save.mutate({ repo, branch: branch.trim() || null, rootPath: rootPath.trim() || null, writeMode: mode }, {
    onSuccess: (n) => toast(n.sync?.error ? { title: 'Saved, but WGO couldn’t read it', body: n.sync.error, tone: 'bad' } : { title: 'Company context repository saved', tone: 'good' }),
    onError: fail('Couldn’t save'),
  });
  const forget = () => {
    if (!confirm('Stop using this repository for the company context? Nothing changes on GitHub.')) return;
    save.mutate({ repo: null }, { onError: fail('Couldn’t remove it') });
  };
  const access = () => githubInstallUrl(project.id).then((u) => { location.href = u; }, fail('Couldn’t open GitHub'));
  const sync = s.sync;
  const known = repos.data ?? (cur ? [{ fullName: cur.repo, defaultBranch: '', private: true }] : []);
  return (
    <Card>
      <CardHeader title="Repository" sub={owner ? 'Where the files are, and how changes from WGO land.' : 'Where the files are. A project owner chooses it.'}
        right={sync && (
          <Button size="sm" variant="ghost" disabled={refresh.isPending} onClick={() => refresh.mutate(undefined, { onError: fail('Couldn’t read the repository') })}>
            <RefreshCw size={13} className={refresh.isPending ? 'animate-spin' : ''} />Read again
          </Button>
        )} />
      <div className="space-y-3 px-4 pb-4">
        {sync && cur && (
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-muted">
            <GitBranch size={13} className="text-faint" />
            <a className="text-accent hover:underline" href={s.repoUrl ?? '#'} target="_blank" rel="noreferrer">{cur.repo}{cur.rootPath ? `/${cur.rootPath.replace(/\/$/, '')}` : ''}</a>
            <span>{sync.branch ?? 'default branch'}{sync.sha ? ` at ${sync.sha.slice(0, 7)}` : ', no commits yet'}</span>
            {sync.syncedAt && <span className="text-faint">read {relTime(sync.syncedAt)}</span>}
          </p>
        )}
        {sync?.error && <Warn>{sync.error}</Warn>}
        {sync?.truncated && <Warn>The repository has more than WGO reads (150 files, 400,000 characters in all): it uses the first ones, by path.</Warn>}
        {owner ? (
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Repository">
                <select className="field" value={repo} onChange={(e) => setRepo(e.target.value)}>
                  <option value="">{repos.isPending ? 'Loading…' : 'Choose a repository'}</option>
                  {known.map((r) => <option key={r.fullName} value={r.fullName}>{r.fullName}</option>)}
                </select>
              </Field>
              <Field label="Branch" hint="Empty: the default branch">
                <input className="field" value={branch} placeholder={repos.data?.find((r) => r.fullName === repo)?.defaultBranch || 'main'} onChange={(e) => setBranch(e.target.value)} />
              </Field>
              <Field label="Folder" hint="Empty: the whole repository">
                <input className="field" value={rootPath} placeholder="e.g. context/" onChange={(e) => setRootPath(e.target.value)} />
              </Field>
            </div>
            <div className="space-y-1.5">
              <div className="text-[11.5px] font-medium text-muted">Changes from WGO and AI assistants</div>
              <Segmented value={mode} onChange={setMode} options={[{ value: 'commit', label: 'Commit to the branch' }, { value: 'pr', label: 'Open a pull request' }]} />
              <p className="text-[11.5px] text-faint">
                {mode === 'commit'
                  ? 'Owners’ changes are committed straight away. Changes from members are always pull requests, and so is anything a protected branch refuses.'
                  : 'Every change is a pull request for someone to review and merge. WGO uses a change once it’s merged.'}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="primary" disabled={!repo || !dirty || save.isPending} onClick={submit}>{cur ? 'Save' : 'Use this repository'}</Button>
              <button className="cursor-pointer text-[12px] text-accent hover:underline" onClick={() => void access()}>Don’t see it? Give the GitHub App access to it</button>
              {cur && <button className="ml-auto cursor-pointer text-[12px] text-faint hover:text-bad" onClick={forget}>Stop using it</button>}
            </div>
          </>
        ) : !cur && <p className="text-[12.5px] text-muted">No repository yet: a project owner chooses it here.</p>}
      </div>
    </Card>
  );
}

const Warn = ({ children }: { children: React.ReactNode }) => (
  <div className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/8 px-3 py-2 text-[12.5px] text-fg"><AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn" /><span>{children}</span></div>
);

// ---------------------------------------------------------------- the files

const KIND_LABEL: Record<CompanyContextKind, string> = {
  company: 'The company', positioning: 'Positioning', claims: 'Claims', glossary: 'Glossary', voice: 'Tone of voice', visual: 'Visual identity', brand: 'Brand book',
  audience: 'Audiences', product: 'Products and services', competitor: 'Competitors', campaign: 'Campaigns', note: 'Notes', other: 'Other files',
};
const GROUPS: Array<{ title: string; kinds: CompanyContextKind[] }> = [
  { title: 'Core', kinds: ['company', 'positioning', 'claims', 'glossary'] },
  { title: 'Brand book', kinds: ['voice', 'visual', 'brand'] },
  { title: 'Audiences and offers', kinds: ['audience', 'product', 'competitor'] },
  { title: 'Campaigns and notes', kinds: ['campaign', 'note', 'other'] },
];

/** How a file is used, in plain words. */
function usage(f: CompanyContextFile, today: string): { text: string; quiet: boolean } {
  if (f.empty) return { text: 'Not filled in yet', quiet: true };
  if (f.status === 'draft') return { text: 'Draft, not used', quiet: true };
  if (f.status === 'archived') return { text: 'Archived', quiet: true };
  if (f.starts && f.starts > today) return { text: `Used from ${f.starts}`, quiet: true };
  if (f.ends && f.ends < today) return { text: `Ended ${f.ends}`, quiet: true };
  if (f.kind === 'visual') return { text: 'Styles post pictures', quiet: false };
  if (f.always) return { text: f.ends ? `In everything until ${f.ends}` : 'In everything WGO writes', quiet: false };
  if (f.kind === 'campaign') return { text: f.ends ? `Live until ${f.ends}` : 'Live', quiet: false };
  if (f.pages.length) return { text: `For ${f.pages.slice(0, 2).join(', ')}${f.pages.length > 2 ? '…' : ''}`, quiet: false };
  return { text: 'When it’s relevant', quiet: false };
}

function Files({ s }: { s: CompanyContextState }) {
  const { project } = useProject();
  const toast = useToast();
  const starter = useAddCompanyContextStarter(project.id);
  const [open, setOpen] = useState<{ rel: string; isNew: boolean } | null>(null);
  const today = new Date().toISOString().slice(0, 10);
  const used = s.files.filter((f) => f.used).length;
  const empty = !s.sync?.sha;
  const addStarter = () => starter.mutate(undefined, {
    onSuccess: (r) => toast(landed(r, 'Starter files')),
    onError: (e) => toast({ title: 'Couldn’t add the starter files', body: (e as Error).message, tone: 'bad' }),
  });
  return (
    <Card>
      <CardHeader title="Files" sub={s.files.length ? `${used} of ${s.files.length} in use. Open one to read or change it.` : empty ? 'The repository is empty.' : 'No Markdown files here yet.'}
        right={<Button size="sm" variant="ghost" onClick={() => setOpen({ rel: '', isNew: true })}><FilePlus2 size={13} />New file</Button>} />
      <div className="px-4 pb-4">
        {GROUPS.map((g) => {
          const files = s.files.filter((f) => g.kinds.includes(f.kind));
          if (!files.length) return null;
          return (
            <div key={g.title} className="mt-2 first:mt-0">
              <div className="border-b border-line pb-1 text-[12px] font-medium text-faint">{g.title}</div>
              <ul className="divide-y divide-line/60">
                {files.map((f) => {
                  const u = usage(f, today);
                  return (
                    <li key={f.path}>
                      <button className="flex w-full cursor-pointer items-start gap-3 py-2 text-left hover:bg-[var(--hl)]" onClick={() => setOpen({ rel: f.rel, isNew: false })}>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium">{f.title} <span className="font-mono text-[11.5px] font-normal text-faint">{f.rel}</span></span>
                          {(f.summary || f.issues.length > 0) && <span className={cn('block truncate text-[12px]', f.issues.length ? 'text-warn' : 'text-muted')}>{f.issues[0] ?? f.summary}</span>}
                        </span>
                        <span className={cn('shrink-0 pt-0.5 text-[12px]', u.quiet ? 'text-faint' : 'text-muted')}>{u.text}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
        {s.missing.length > 0 && (
          <div className="mt-4 rounded-lg border border-line p-3">
            <div className="text-[13px] font-medium">Worth adding</div>
            <ul className="mt-1.5 space-y-1 text-[12.5px]">
              {s.missing.map((m) => <li key={m.rel} className="text-muted"><span className="font-mono text-[12px] text-fg">{m.rel}</span>: {m.why}.</li>)}
            </ul>
            {s.canManage && (
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <Button variant="primary" disabled={starter.isPending} onClick={addStarter}>{starter.isPending ? 'Adding…' : 'Add starter files'}</Button>
                <span className="text-[12px] text-faint">Templates with guidance in comments, filled in with what WGO already knows (the AI search brand description, the outreach tone of voice). Files you have stay as they are.</span>
              </div>
            )}
          </div>
        )}
      </div>
      <FileDrawer s={s} open={open} onClose={() => setOpen(null)} />
    </Card>
  );
}

function landed(r: CompanyContextWriteResult, what: string): { title: string; body?: string; tone: 'good' | 'accent' } {
  return r.mode === 'commit'
    ? { title: `${what} committed`, body: `${r.paths.length > 1 ? `${r.paths.length} files, ` : ''}${r.commitSha.slice(0, 7)}. WGO uses ${r.paths.length === 1 ? 'it' : 'them'} from now on.`, tone: 'good' }
    : { title: `Pull request #${r.prNumber} opened`, body: `${r.reason ? `${r.reason}. ` : ''}WGO uses the change once it’s merged.`, tone: 'accent' };
}

const NEW_FILE = `---
summary: One line about what this file says
---
# Title

`;

function FileDrawer({ s, open, onClose }: { s: CompanyContextState; open: { rel: string; isNew: boolean } | null; onClose: () => void }) {
  const { project } = useProject();
  const toast = useToast();
  const file = useCompanyContextFile(project.id, open && !open.isNew ? open.rel : null);
  const write = useWriteCompanyContextFile(project.id);
  const [path, setPath] = useState('');
  const [text, setText] = useState('');
  const [message, setMessage] = useState('');
  const [result, setResult] = useState<CompanyContextWriteResult | null>(null);
  useEffect(() => { setPath(open?.rel ?? ''); setText(open?.isNew ? NEW_FILE : ''); setMessage(''); setResult(null); }, [open?.rel, open?.isNew]);
  useEffect(() => { if (file.data) setText(file.data.content); }, [file.data]);
  const meta = useMemo(() => s.files.find((f) => f.rel === open?.rel), [s.files, open?.rel]);
  const prMode = !s.canManage || s.source?.writeMode === 'pr';
  const changed = open?.isNew ? text.trim() !== NEW_FILE.trim() && !!path.trim() : !!file.data && text !== file.data.content;
  const submit = () => write.mutate({ path: path.trim(), content: text, message: message.trim() || undefined }, {
    onSuccess: (r) => { setResult(r); toast(landed(r, path.trim())); },
    onError: (e) => toast({ title: 'Couldn’t save the file', body: (e as Error).message, tone: 'bad' }),
  });
  return (
    <Drawer open={!!open} onClose={onClose} width={760} title={open?.isNew ? 'New file' : meta?.title ?? open?.rel}>
      {open && (
        <div className="flex h-full flex-col gap-3 p-5">
          {open.isNew ? (
            <Field label="Path in the context" hint="Ending in .md, e.g. products/pro-plan.md, audiences/small-agencies.md or notes/2026-12-14-sales-calls.md. The folder decides what the file is (see the format below).">
              <input className="field font-mono text-[12.5px]" value={path} placeholder="products/pro-plan.md" onChange={(e) => setPath(e.target.value)} autoFocus />
            </Field>
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted">
              <span className="font-mono">{open.rel}</span>
              {meta && <span>{KIND_LABEL[meta.kind]}</span>}
              {meta && <span>{usage(meta, new Date().toISOString().slice(0, 10)).text}</span>}
              {file.data && <a className="ml-auto inline-flex items-center gap-1 text-accent hover:underline" href={file.data.url} target="_blank" rel="noreferrer">On GitHub<ExternalLink size={12} /></a>}
            </div>
          )}
          {meta?.issues.map((i) => <Warn key={i}>{i}</Warn>)}
          {meta?.truncated && <Warn>Only the start of this file is used: the context’s files are over 400,000 characters together.</Warn>}
          {!open.isNew && file.isPending ? <Skeleton className="min-h-[360px] flex-1" /> : file.isError ? <ErrorState error={file.error} retry={() => void file.refetch()} /> : (
            <textarea className="field min-h-[360px] flex-1 resize-none font-mono text-[12.5px] leading-relaxed" spellCheck value={text} onChange={(e) => setText(e.target.value)} aria-label="Markdown" />
          )}
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[240px] flex-1">
              <Field label="What changed (the commit message)">
                <input className="field" value={message} maxLength={200} placeholder={open.isNew ? `Add ${path || 'the file'}` : `Update ${open.rel}`} onChange={(e) => setMessage(e.target.value)} />
              </Field>
            </div>
            <Button variant="primary" disabled={!changed || write.isPending} onClick={submit}>{write.isPending ? 'Saving…' : prMode ? 'Open a pull request' : 'Commit'}</Button>
          </div>
          <p className="text-[11.5px] text-faint">
            {prMode
              ? s.canManage ? 'This project takes changes as pull requests. WGO uses the change once it’s merged on GitHub.' : 'Changes from members are pull requests for a project owner to merge.'
              : `Commits to ${s.sync?.branch ?? 'the branch'} as WGO’s GitHub App. A protected branch gets a pull request instead.`}
            {' '}Text in {'<!-- -->'} comments is for people and never reaches a model.
          </p>
          {result && (
            <p className="text-[12.5px] text-muted">
              {result.mode === 'commit' ? 'Committed: ' : `Pull request #${result.prNumber}: `}
              <a className="text-accent hover:underline" href={result.url} target="_blank" rel="noreferrer">{result.url.replace('https://github.com/', '')}</a>
            </p>
          )}
        </div>
      )}
    </Drawer>
  );
}

// ---------------------------------------------------------------- the rest

function Brand({ s }: { s: CompanyContextState }) {
  const b = s.brand!;
  const colors = ([['Accent', b.accent], ['Background', b.bg], ['Text', b.text]] as Array<[string, string | undefined]>).filter((x): x is [string, string] => !!x[1]);
  return (
    <Card>
      <CardHeader title="Brand in post pictures" sub="From brand/visual.md: the cards and drawings outreach makes use these instead of what WGO reads from the site." />
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 pb-4 text-[12.5px]">
        {colors.map(([label, c]) => (
          <span key={label} className="flex items-center gap-2"><i className="h-6 w-6 rounded-md border border-line" style={{ background: c }} /><span className="text-muted">{label}</span><span className="font-mono text-[12px]">{c}</span></span>
        ))}
        {b.headingFont && <span className="text-muted">Headings in <span className="text-fg">{b.headingFont}</span></span>}
        {b.bodyFont && <span className="text-muted">Text in <span className="text-fg">{b.bodyFont}</span></span>}
      </div>
    </Card>
  );
}

function Assistants() {
  const { project } = useProject();
  const route = useRoute();
  return (
    <Card>
      <CardHeader title="From Claude and other AI assistants" />
      <div className="space-y-2 px-4 pb-4 text-[12.5px] text-muted">
        <p>
          With WGO’s MCP server connected, an assistant reads the context before it writes for you (get_company_context) and adds to it when you tell it something
          worth keeping (write_company_context), following this format. Try “Add to our company context that we never call customers users”, or “We just
          launched the Pro plan at 249 kr a month: add it to our products”.
        </p>
        <p><a className="text-accent hover:underline" href={'#' + pageHref(project.id, 'mcp', route.params)}>Connect an assistant</a></p>
      </div>
    </Card>
  );
}

function Guide({ guide }: { guide: string }) {
  return (
    <Card>
      <details className="group">
        <summary className="cursor-pointer px-4 py-3 text-[13px] font-semibold tracking-tight">The format</summary>
        <pre className="whitespace-pre-wrap border-t border-line px-4 py-3 font-sans text-[12.5px] leading-relaxed text-muted">{guide}</pre>
      </details>
    </Card>
  );
}
