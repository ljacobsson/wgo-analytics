import { useState } from 'react';
import { ArrowRight, Check, Radio, Rocket } from 'lucide-react';
import { useCreateProject } from '../api/hooks';
import { useCreateProjectIn, useWorkspaces, workspacesMode } from '../api/workspaces';
import type { Project } from '../api/contract';
import { LogoLockup } from '../ui/Logo';
import { Button, Card } from '../ui/kit';
import { Install } from './Install';
import { LiveProvider } from '../live/LiveProvider';
import { useFirehose, useLive } from '../live/store';

function Waiting({ onDone }: { project: Project; onDone: () => void }) {
  const live = useLive();
  useFirehose(true);
  const got = live.eventsSeen > 0;
  const last = live.feed[0]?.ev;
  return (
    <Card className={`flex items-center justify-between gap-4 p-4 transition-colors ${got ? 'border-good/50' : ''}`}>
      <div className="flex items-center gap-3">
        <span className={`relative grid h-9 w-9 place-items-center rounded-full ${got ? 'bg-good/15 text-good' : 'bg-[var(--hl)] text-muted'}`}>
          {got ? <Check size={18} /> : <Radio size={17} />}
          {!got && <i className="absolute inset-0 rounded-full border border-accent2/50 pulse-dot" />}
        </span>
        <div>
          <div className="text-[13.5px] font-medium">{got ? 'First event received!' : 'Waiting for first event…'}</div>
          <div className="text-[12px] text-muted">{got ? `${last?.type ?? 'event'} ${last?.path ?? last?.selector ?? ''} · ${live.eventsSeen} so far` : `Live connection: ${live.status}. Load a page with the snippet installed.`}</div>
        </div>
      </div>
      <Button variant={got ? 'primary' : 'secondary'} onClick={onDone}>{got ? 'Open dashboard' : 'Skip for now'}<ArrowRight size={15} /></Button>
    </Card>
  );
}

export function Onboarding({ first, onBack, project, setProject, onDone, workspaceId }: { first: boolean; onBack?: () => void; project: Project | null; setProject: (p: Project | null) => void; onDone: (p: Project) => void; workspaceId?: string | null }) {
  const [name, setName] = useState('');
  const plain = useCreateProject();
  const inWorkspace = useCreateProjectIn();
  // Workspaces mode: the project goes into a workspace the caller administers (?w=, else the first one)
  const ws = workspacesMode();
  const mine = useWorkspaces().filter((w) => w.role !== 'member');
  const [wid, setWid] = useState(() => mine.find((w) => w.id === workspaceId)?.id ?? mine[0]?.id ?? '');
  const create = ws ? inWorkspace : plain;
  const submit = () => {
    if (!name.trim()) return;
    if (ws) inWorkspace.mutate({ name: name.trim(), workspaceId: wid || undefined }, { onSuccess: setProject });
    else plain.mutate(name.trim(), { onSuccess: setProject });
  };
  return (
    <div className="bg-atmos min-h-full overflow-y-auto">
      <div className="mx-auto max-w-[720px] px-6 py-14">
        <div className="mb-10 flex items-center justify-between"><LogoLockup />
          {!first && !project && <Button variant="ghost" onClick={onBack}>Cancel</Button>}</div>
        {!project ? (
          <div className="anim-pop">
            <div className="mb-5 inline-grid h-12 w-12 place-items-center rounded-2xl grad-bg text-white"><Rocket size={22} /></div>
            <h1 className="text-[30px] font-semibold tracking-tight">{first ? <>Create your <span className="grad-text">first project</span></> : 'Create a new project'}</h1>
            <p className="mt-2 text-[14px] text-muted">A project is one site or app. You will get a write key and ready-to-paste snippets in a moment.</p>
            {ws && !mine.length ? (
              <p className="mt-8 text-[13.5px] text-muted">Only a workspace’s owners and admins add projects to it. Ask one of them, or <a className="text-accent hover:underline" href="#/projects">go back</a>.</p>
            ) : <>
            {ws && mine.length > 1 && (
              <label className="mt-8 block text-[12.5px] text-muted">In workspace
                <select className="field mt-1.5 !w-72" value={wid} onChange={(e) => setWid(e.target.value)}>{mine.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select>
              </label>
            )}
            <form className={`${ws && mine.length > 1 ? 'mt-4' : 'mt-8'} flex gap-3`} onSubmit={(e) => { e.preventDefault(); submit(); }}>
              <input autoFocus className="field !py-2.5 text-[14px]" placeholder="e.g. Acme storefront" value={name} onChange={(e) => setName(e.target.value)} />
              <Button variant="primary" className="!px-5" disabled={!name.trim() || create.isPending}>{create.isPending ? 'Creating…' : 'Create project'}</Button>
            </form>
            {first && <p className="mt-6 text-[13px] text-muted">No site yet? <a className="text-accent hover:underline" href="#/scratchpad">Open your Scratchpad</a> to keep ideas that don’t belong to a project.</p>}
            {create.isError && <p className="mt-3 text-[13px] text-bad">{(create.error as Error).message}</p>}
            </>}
          </div>
        ) : (
          <LiveProvider pid={project.id}>
            <div className="anim-pop space-y-6">
              <div><h1 className="text-[26px] font-semibold tracking-tight">Install <span className="grad-text">{project.name}</span></h1>
                <p className="mt-1.5 text-[14px] text-muted">Add the snippet to your site. We will light up as soon as an event arrives.</p></div>
              <Waiting project={project} onDone={() => onDone(project)} />
              <Card className="p-5"><Install project={project} /></Card>
            </div>
          </LiveProvider>
        )}
      </div>
    </div>
  );
}
