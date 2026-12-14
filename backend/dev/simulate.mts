/**
 * Instant Demo, locally: simulated visitors browse a public website with the WGO SDK injected, reporting to a new
 * project on the local dev server (dev/server.mts), then this reads back what WGO stored. The proof that the
 * pieces fit: pageviews, clicks, errors, failed requests, Web Vitals and session recordings, all labelled synthetic.
 *
 *   docker run -d --rm --name wgo-pg -e POSTGRES_PASSWORD=pw -p 55432:5432 postgres:16-alpine
 *   export DATABASE_URL=postgres://postgres:pw@localhost:55432/postgres
 *   npm run dev                                       # in another terminal
 *   CHROME_PATH=/usr/bin/google-chrome NODE_PATH=<dir with puppeteer-core> npx tsx dev/simulate.mts https://example.com
 *
 * ENDPOINT (default http://localhost:8787) is the dev server. The project it creates is named after the site and the
 * time, and is printed with its id: open it in the dashboard (`npm run dev:local` in dashboard/) with "Show bots" on.
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

process.env.STORE_URL ??= resolve(import.meta.dirname, '../.wgo-store');
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required (see the header of this file)');
  process.exit(1);
}
const target = process.argv[2];
if (!target) {
  console.error('usage: tsx dev/simulate.mts <url> [visitors, e.g. explorer,mobile]');
  process.exit(1);
}
const ENDPOINT = process.env.ENDPOINT ?? 'http://localhost:8787';
const DEV_EMAIL = process.env.DEV_EMAIL ?? 'dev@localhost.test';

const { query } = await import('../src/lib/db');
const { SCHEMA_STATEMENTS } = await import('../src/lib/schema');
const { createProject } = await import('../src/lib/projects');
const { saveSettings } = await import('../src/lib/recordings');
const { rawQuery } = await import('../src/lib/store/duck');
const { simulate } = await import('../src/lib/demo/simulate');
type ProfileId = import('../src/lib/demo/profiles').ProfileId;

for (const sql of SCHEMA_STATEMENTS) await query(sql.replace(' ASYNC ', ' '));
const host = (() => { try { return new URL(/^https?:/.test(target) ? target : `https://${target}`).hostname; } catch { return target; } })();
const project = await createProject(DEV_EMAIL, `Instant demo: ${host} ${new Date().toISOString().slice(11, 19)}`);
await saveSettings(project.id, DEV_EMAIL, { enabled: true, samplePercent: 100, maxPerHour: null, maxPerDay: null, triggers: [], maskAllText: false });
console.log(`project ${project.id} (${project.name})`);

const t0 = Date.now();
const at = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`;
const result = await simulate({
  url: target, writeKey: project.writeKey, endpoint: ENDPOINT, run: randomUUID(), infoUrl: 'https://wgo-analytics.com/try/',
  trustEndpoint: true, visitors: process.argv[3]?.split(',') as ProfileId[] | undefined,
  onEvent: (e) => {
    if (e.type === 'page') console.log(at(), e.visitor.padEnd(10), 'page', e.status, `${e.loadMs} ms`, e.path, JSON.stringify(e.title.slice(0, 50)));
    else if (e.type === 'interaction') console.log(at(), e.visitor.padEnd(10), 'opens', e.kind, JSON.stringify(e.text.slice(0, 40)));
    else if (e.type === 'left') console.log(at(), e.visitor.padEnd(10), 'left:', e.reason);
    else if (e.type === 'robots') console.log(at(), 'robots.txt', e.allowed ? 'allows us' : 'keeps us out');
    else if (e.type === 'started') console.log(at(), e.visitor.padEnd(10), 'arrives');
  },
});
console.log(`\n${result.outcome} in ${(result.durationMs / 1000).toFixed(1)} s; ${(result.network.bytes / 1e6).toFixed(1)} MB through the proxy, ${result.network.connections} connections, ${result.network.refused} refused ${JSON.stringify(result.network.refusedHosts)}${result.error ? `; ${result.error}` : ''}`);
for (const v of result.visitors) {
  console.log(`  ${v.visitor.padEnd(10)} ${v.pages.length} pages, ${v.interactions} interactions, left: ${v.reason}; ingest batches ${v.delivered.ok} accepted, ${v.delivered.failed} failed ${JSON.stringify(v.delivered.why)}${v.error ? `; ${v.error}` : ''}`);
}

// what WGO stored
const w = { from: new Date(t0 - 60_000), to: new Date(Date.now() + 60_000) };
const types = await rawQuery<{ type: string; bot: string | null; n: number; first: Date }>(project.id, w,
  `SELECT type, bot, count(*)::INT AS n, min(ts) AS first FROM events WHERE project_id = $1 GROUP BY 1, 2 ORDER BY 3 DESC`, [project.id]);
const sessions = await rawQuery<{ n: number }>(project.id, w, `SELECT count(DISTINCT session_id)::INT AS n FROM events WHERE project_id = $1`, [project.id]);
const replays = await rawQuery<{ sessions: number; chunks: number }>(project.id, w,
  `SELECT count(DISTINCT session_id)::INT AS sessions, count(*)::INT AS chunks FROM replays WHERE project_id = $1`, [project.id]).catch(() => [{ sessions: 0, chunks: 0 }]);
const vitals = await rawQuery<{ n: number }>(project.id, w, `SELECT count(*)::INT AS n FROM events WHERE project_id = $1 AND type = 'vitals'`, [project.id]);
console.log(`\nstored: ${sessions[0]?.n ?? 0} sessions; ${replays[0]?.sessions ?? 0} recordings (${replays[0]?.chunks ?? 0} chunks); ${vitals[0]?.n ?? 0} Web Vitals events`);
for (const t of types) console.log(`  ${t.type.padEnd(11)} ${String(t.n).padStart(4)}  bot=${t.bot ?? 'null'}  first after ${((new Date(t.first).getTime() - t0) / 1000).toFixed(1)} s`);
process.exit(0);
