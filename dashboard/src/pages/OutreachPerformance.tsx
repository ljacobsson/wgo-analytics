import { BarChart3 } from 'lucide-react';
import type { OutreachPostPerformance } from '../api/contract';
import { useOutreachImage, useOutreachPerformance } from '../api/outreach';
import { fmtNum, relTime } from '../lib/format';
import { useProject } from '../lib/project';
import { pageHref } from '../lib/router';
import { Card, CardHeader, EmptyState, ErrorState, Skeleton } from '../ui/kit';
import { serviceName } from './OutreachPosts';

/**
 * How sent outreach posts did, from WGO's own data: the visits each post's link brought to the site and the goals they
 * reached. Each link carries the post's own tag (utm_content); posts sent before that are matched by network and page.
 */
export function Performance({ onPosts }: { onPosts: () => void }) {
  const { project } = useProject();
  const q = useOutreachPerformance(project.id);
  if (q.isError) return <ErrorState error={q.error} retry={() => void q.refetch()} />;
  if (!q.data) return <div className="space-y-4"><Skeleton className="h-28" /><Skeleton className="h-64" /></div>;
  const { posts, goals } = q.data;
  if (!posts.length) {
    return (
      <Card>
        <EmptyState icon={<BarChart3 size={22} />} title="No posts sent in the last 90 days"
          action={<button className="cursor-pointer text-[12.5px] text-accent hover:underline" onClick={onPosts}>Go to the posts</button>}>
          Once a post goes out through Buffer, the visits its link brings to the site and the goals they reach show here.
        </EmptyState>
      </Card>
    );
  }

  const visits = posts.reduce((n, p) => n + p.visits, 0);
  const bounced = posts.reduce((n, p) => n + p.bounced, 0);
  const goalTotals = (posts[0]?.goals ?? []).map((g) => ({ ...g, sessions: posts.reduce((n, p) => n + (p.goals.find((x) => x.id === g.id)?.sessions ?? 0), 0) }));
  const networks = new Map<string, { posts: number; visits: number }>();
  for (const p of posts) {
    const k = serviceName(p.post.service);
    const n = networks.get(k) ?? { posts: 0, visits: 0 };
    networks.set(k, { posts: n.posts + 1, visits: n.visits + p.visits });
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="How sent posts did"
          sub="The visits each post’s link brought to the site and the goals they reached, for posts sent in the last 90 days. From WGO’s own data: likes, reach and comments are in Buffer." />
        <div className="grid grid-cols-2 gap-x-6 gap-y-3 px-4 pb-4 sm:grid-cols-4">
          <Stat label="Posts sent" value={posts.length} />
          <Stat label="Visits to the site" value={visits} />
          <Stat label="Saw only one page" value={visits ? `${Math.round((bounced / visits) * 100)}%` : '–'} />
          {goalTotals.slice(0, 5).map((g) => <Stat key={g.id} label={g.name} value={g.sessions} />)}
        </div>
        <div className="space-y-1 border-t border-line px-4 py-3 text-[12.5px] text-muted">
          <p>{[...networks].map(([name, n]) => `${name}: ${fmtNum(n.visits)} visit${n.visits === 1 ? '' : 's'} from ${n.posts} post${n.posts === 1 ? '' : 's'}`).join(' · ')}</p>
          {goals === 0 && (
            <p>Make a <a className="text-accent hover:underline" href={pageHref(project.id, 'goals')}>conversion goal</a> to see which posts lead to signups or purchases.</p>
          )}
        </div>
      </Card>

      <Card>
        <CardHeader title="Per post" sub="Newest first" />
        <div className="divide-y divide-line/60 border-t border-line">
          {posts.map((p) => <PostRow key={p.post.id} p={p} />)}
        </div>
      </Card>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="min-w-0">
      <div className="tnum text-[20px] font-semibold leading-tight">{typeof value === 'number' ? fmtNum(value) : value}</div>
      <div className="truncate text-[12px] text-muted" title={label}>{label}</div>
    </div>
  );
}

function PostRow({ p }: { p: OutreachPostPerformance }) {
  const { project } = useProject();
  const img = useOutreachImage(project.id, p.post.id, p.post.image?.key ?? null);
  const reached = p.goals.filter((g) => g.sessions > 0);
  const how = p.post.sentAs === 'draft' ? 'saved as a draft in Buffer' : 'added to the Buffer queue';
  return (
    <div className="flex items-start gap-3 px-4 py-3 text-[12.5px]">
      {p.post.image && (
        <div className="hidden h-[54px] w-24 shrink-0 overflow-hidden rounded-md border border-line bg-[var(--hl)] sm:block">
          {img.data && <img src={img.data} alt={p.post.image.alt} className="h-full w-full object-cover" />}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <div className="mb-0.5"><span className="font-medium">{serviceName(p.post.service)}</span> <span className="text-muted">{p.post.channelName}</span></div>
        <p className="line-clamp-2 text-muted">{p.post.text}</p>
        <p className="mt-1 text-[11.5px] text-faint">
          {p.post.sentAt ? `${how.charAt(0).toUpperCase()}${how.slice(1)} ${relTime(p.post.sentAt)}` : how}{p.post.sentBy ? ` by ${p.post.sentBy}` : ', automatically'}
          {p.post.link && <> · <a className="hover:underline" href={p.post.link} target="_blank" rel="noreferrer">{new URL(p.post.link).pathname}</a></>}
        </p>
        {p.matched === 'page' && <p className="mt-0.5 text-[11.5px] text-faint">Matched by network and page: it was sent before posts got their own link tag.</p>}
        {p.matched === null && <p className="mt-0.5 text-[11.5px] text-faint">{serviceName(p.post.service)} posts have no link, so visits can’t be tied to this one.</p>}
      </div>
      {p.matched !== null && (
        <div className="w-36 shrink-0 text-right">
          <div className="tnum text-[16px] font-semibold leading-tight">{fmtNum(p.visits)}</div>
          <div className="text-[11.5px] text-muted">visit{p.visits === 1 ? '' : 's'} to the site</div>
          {p.visits > 0 && <div className="tnum text-[11.5px] text-faint">{fmtNum(p.bounced)} saw only one page</div>}
          {reached.map((g) => <div key={g.id} className="tnum truncate text-[11.5px] text-good" title={g.name}>{g.name}: {fmtNum(g.sessions)}</div>)}
        </div>
      )}
    </div>
  );
}
