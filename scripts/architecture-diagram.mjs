#!/usr/bin/env node
// Generates dashboard/public/docs/architecture-{light,dark}.svg, the architecture diagram in README.md.
//
// The AWS icons come from the aws-icons npm package (the official AWS Architecture Icons as SVG) and are
// inlined, so the output is self-contained (GitHub serves README images through <img>, which blocks
// external references). To regenerate:
//
//   mkdir -p /tmp/aws-icons && (cd /tmp/aws-icons && npm pack aws-icons && tar xzf aws-icons-*.tgz)
//   node scripts/architecture-diagram.mjs /tmp/aws-icons/package/icons
//
// Layout is a fixed grid: change the column/row constants and the node and edge lists below.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const iconDir = process.argv[2];
if (!iconDir) {
  console.error('usage: node scripts/architecture-diagram.mjs <aws-icons>/icons');
  process.exit(1);
}
const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'dashboard', 'public', 'docs');

const THEMES = {
  light: {
    bg: '#ffffff', text: '#232f3e', sub: '#5f6b7a', edge: '#7d8998', glyph: '#232f3e',
    cloud: '#232f3e', group: '#b6bec9', groupFill: '#f7f9fb', groupText: '#5f6b7a', pill: '#ffffff',
  },
  dark: {
    bg: '#0d1117', text: '#e6edf3', sub: '#9198a1', edge: '#8b949e', glyph: '#e6edf3',
    cloud: '#8b949e', group: '#3d444d', groupFill: '#151b23', groupText: '#9198a1', pill: '#0d1117',
  },
};

// ------------------------------------------------------------------ icons
const ICONS = {
  client: 'resource/Client.svg',
  servers: 'resource/Servers.svg',
  users: 'resource/Users.svg',
  chat: 'resource/Chat.svg',
  git: 'resource/GitRepository.svg',
  globe: 'resource/Globe.svg',
  phone: 'resource/Mobileclient.svg',
  cloudLogo: 'architecture-group/AWSCloudlogo.svg',
  cloudfront: 'architecture-service/AmazonCloudFront.svg',
  apigw: 'architecture-service/AmazonAPIGateway.svg',
  lambda: 'architecture-service/AWSLambda.svg',
  sqs: 'architecture-service/AmazonSimpleQueueService.svg',
  s3: 'architecture-service/AmazonSimpleStorageService.svg',
  dynamodb: 'architecture-service/AmazonDynamoDB.svg',
  aurora: 'architecture-service/AmazonAurora.svg',
  cognito: 'architecture-service/AmazonCognito.svg',
  eventbridge: 'architecture-service/AmazonEventBridge.svg',
  bedrock: 'architecture-service/AmazonBedrock.svg',
};
const GLYPHS = new Set(['client', 'servers', 'users', 'chat', 'git', 'globe', 'phone']); // single-colour resource icons, recoloured per theme

function icon(name, x, y, size, t) {
  let svg = readFileSync(join(iconDir, ICONS[name]), 'utf8').replace(/<title>.*?<\/title>/s, '');
  if (GLYPHS.has(name)) svg = svg.replace(/fill="#23?2?4?2f3[de]"/gi, `fill="${t.glyph}"`);
  return svg.replace('<svg ', `<svg x="${x}" y="${y}" width="${size}" height="${size}" `);
}

// ------------------------------------------------------------------ layout grid
const X = [96, 256, 396, 526, 656, 786, 916, 1070, 1250, 1410, 1600];
const Y = { top: 76, live: 160, web: 290, mid: 370, otlp: 450, maint: 548, low: 680, band: 880, bottom: 1041, ai: 1101 };
const S = 52; // icon size
const W = 1710, H = 1239;
const LINE = 17; // label line height
// vertical edge lanes between columns
const LANE = { toApi: 326, toQueues: 465, toData: 988, toDsql: 1150, toAgents: 1164 };
const AGENTS_ROW = 796; // horizontal lane from the API Lambdas down to the agents
const OUT_LANE = 1530; // vertical lane from the agents to GitHub and Buffer

// label lines: [bold title, ...grey sub-lines]
const nodes = [
  { id: 'sdk', icon: 'client', x: X[0], y: Y.web, label: ['Your web app', 'WGO SDK, ~9 KB'] },
  { id: 'otel', icon: 'servers', x: X[0], y: Y.otlp, label: ['Your services', 'any OpenTelemetry SDK'] },
  { id: 'notify', icon: 'chat', x: X[0], y: Y.band, label: ['Slack · webhooks', 'email · alerts'] },
  { id: 'readers', icon: 'users', x: X[10], y: Y.mid, label: ['You and your team', 'dashboard · widget', 'kiosks · AI via MCP'] },
  { id: 'github', icon: 'git', x: X[10], y: 820, label: ['GitHub', 'draft pull requests'] },
  { id: 'buffer', icon: 'phone', x: X[10], y: 950, label: ['Buffer', 'social posts'] },
  { id: 'assistants', icon: 'globe', x: X[10], y: Y.ai, label: ['AI assistants', 'ChatGPT · Gemini · Claude'] },

  { id: 'static', icon: 's3', x: X[1], y: Y.live, label: ['S3', 'dashboard + SDK'] },
  { id: 'cf', icon: 'cloudfront', x: X[1], y: Y.mid, label: ['CloudFront', 'your domain', 'geo at the edge'] },

  // a Lambda function URL behind CloudFront queues SDK batches and OTLP requests: nothing in the request path
  // waits for storage or the database
  { id: 'intake', icon: 'lambda', x: X[2], y: Y.mid, label: ['Intake', 'function URL', '/ingest · /v1/*'] },
  { id: 'ingestq', icon: 'sqs', x: X[3], y: Y.web, label: ['SQS', 'SDK batches'] },
  { id: 'ingest', icon: 'lambda', x: X[4], y: Y.web, label: ['Ingest'] },
  { id: 'eventsq', icon: 'sqs', x: X[5], y: Y.web, label: ['SQS', 'events'] },
  { id: 'writer', icon: 'lambda', x: X[6], y: Y.web, label: ['Writer'] },

  { id: 'otlpq', icon: 'sqs', x: X[3], y: Y.otlp, label: ['SQS', 'OTLP'] },
  { id: 'otlp', icon: 'lambda', x: X[6], y: Y.otlp, label: ['OTLP'] },

  { id: 'trigger', icon: 'lambda', x: X[4], y: Y.low, label: ['Trigger'] },

  { id: 'data', icon: 's3', x: X[7], y: Y.mid, label: ['S3 · Parquet', 'events · spans', 'logs · metrics', 'recordings'] },
  { id: 'maint', icon: 'lambda', x: X[7], y: Y.maint, label: ['Maintenance', 'every 15 min'], badge: 'eventbridge' },
  { id: 'dsql', icon: 'aurora', x: X[7], y: Y.low, label: ['Aurora DSQL', 'projects · settings', 'hourly rollups'] },

  { id: 'ws', icon: 'apigw', x: X[8], y: Y.live, label: ['WebSocket API', 'live · DynamoDB'], badge: 'dynamodb' },
  { id: 'query', icon: 'lambda', x: X[8], y: Y.mid, label: ['API · MCP', 'widget · kiosk', 'in-process DuckDB'] },
  { id: 'cognito', icon: 'cognito', x: X[8], y: Y.low, label: ['Cognito', 'accounts'] },
  { id: 'httpapi', icon: 'apigw', x: X[9], y: Y.mid, label: ['HTTP API', 'API Gateway'] },

  { id: 'monitor', icon: 'lambda', x: X[3], y: Y.band, label: ['Monitor', 'every minute'], badge: 'eventbridge' },
  { id: 'uptime', icon: 'lambda', x: X[4], y: Y.band, label: ['Uptime checks', 'every minute'], badge: 'eventbridge' },
  { id: 'bedrock', icon: 'bedrock', x: X[5], y: Y.band, label: ['Bedrock', 'Claude'] },
  { id: 'agents', icon: 'lambda', x: X[6], y: Y.band, label: ['AI agents', 'GitHub Agent', 'site reviews', 'Google Ads plans', 'outreach posts', 'executive summaries'] },
  // headless Chromium: Lighthouse audits and homepage screenshots (two functions on the same schedule)
  { id: 'lighthouse', icon: 'lambda', x: X[3], y: Y.ai, label: ['Lighthouse', 'screenshots', 'every 15 min'], badge: 'eventbridge' },
  // AI search: one queued message per question, asked of one provider model
  { id: 'aiq', icon: 'sqs', x: X[4], y: Y.ai, label: ['SQS', 'AI search questions'] },
  { id: 'aisearch', icon: 'lambda', x: X[5], y: Y.ai, label: ['AI search', 'two at a time'] },
];
const N = Object.fromEntries(nodes.map((n) => [n.id, n]));
const half = S / 2;
const labelBottom = (n) => n.y + half + 10 + LINE * n.label.length;

// edges point from caller to callee; label: [text, x, y]; dashed for async side paths;
// gap: [x, y] masks the line this edge crosses there, so the crossing reads as a bridge
const G = 7; // gap between an arrow and the icon it touches
const L = (n, dy = 0) => [n.x - half - G, n.y + dy];
const R = (n, dy = 0) => [n.x + half + G, n.y + dy];
const T = (n) => [n.x, n.y - half - G];
const B = (n) => [n.x, labelBottom(n) + 2];
const edges = [
  { pts: [R(N.sdk), [178, Y.web], [178, Y.mid - 10], L(N.cf, -10)] },
  { pts: [R(N.otel), [178, Y.otlp], [178, Y.mid + 10], L(N.cf, 10)] },
  { pts: [T(N.cf), B(N.static)] },
  { pts: [R(N.cf, 8), L(N.intake, 8)] },
  // session replay, survey and feature flag config, the flag editor, source map uploads, the privacy API and MCP go
  // to the HTTP API
  { pts: [R(N.cf, -12), [LANE.toApi, Y.mid - 12], [LANE.toApi, Y.top], [N.httpapi.x, Y.top], T(N.httpapi)],
    label: ['replay · surveys · flags · source maps · MCP', 820, Y.top] },

  { pts: [R(N.intake, -10), [LANE.toQueues, Y.mid - 10], [LANE.toQueues, Y.web], L(N.ingestq)] },
  { pts: [R(N.intake, 10), [LANE.toQueues, Y.mid + 10], [LANE.toQueues, Y.otlp], L(N.otlpq)] },
  { pts: [R(N.ingestq), L(N.ingest)] },
  { pts: [R(N.ingest), L(N.eventsq)] },
  { pts: [R(N.eventsq), L(N.writer)] },
  { pts: [R(N.writer), [LANE.toData, Y.web], [LANE.toData, Y.mid - 10], L(N.data, -10)] },
  { pts: [R(N.otlpq), L(N.otlp)] },
  { pts: [R(N.otlp), [LANE.toData, Y.otlp], [LANE.toData, Y.mid + 10], L(N.data, 10)] },

  { pts: [T(N.ingest), [N.ingest.x, Y.live], L(N.ws)], label: ['matching events, pushed live', (N.ingest.x + N.ws.x) / 2, Y.live - 13] },
  { pts: [B(N.ingest), T(N.trigger)], dashed: true },
  { pts: [B(N.otlp), [N.otlp.x, Y.low], R(N.trigger)], dashed: true },
  { pts: [L(N.trigger), [N.notify.x, Y.low], T(N.notify)], dashed: true },

  { pts: [T(N.maint), B(N.data)], inGroup: true, label: ['compact · expire', N.maint.x, (labelBottom(N.data) + N.maint.y - half) / 2 - 2] },
  { pts: [B(N.maint), T(N.dsql)], inGroup: true, label: ['roll up', N.maint.x, (labelBottom(N.maint) + N.dsql.y - half) / 2 - 2] },
  { pts: [L(N.query, -10), R(N.data, -10)] },
  { pts: [L(N.query, 10), [LANE.toDsql, Y.mid + 10], [LANE.toDsql, Y.low], R(N.dsql)] },
  { pts: [L(N.query, 22), [LANE.toAgents, Y.mid + 22], [LANE.toAgents, AGENTS_ROW], [N.agents.x, AGENTS_ROW], T(N.agents)],
    label: ['start runs', 1040, AGENTS_ROW] },
  { pts: [L(N.httpapi), R(N.query)] },

  { pts: [T(N.readers), [X[10], Y.live], R(N.ws)], gap: [N.httpapi.x, Y.live] },
  { pts: [L(N.readers), R(N.httpapi)] },
  { pts: [B(N.readers), [X[10], Y.low], R(N.cognito)], label: ['sign in', X[10], (labelBottom(N.readers) + Y.low) / 2] },

  { pts: [L(N.monitor), R(N.notify)], dashed: true, label: ['threshold · anomaly alerts', 318, Y.band] },
  { pts: [T(N.uptime), B(N.trigger)], dashed: true },
  // one trunk out of the monitor: scheduled AI search questions branch off to the queue
  { pts: [B(N.monitor), [N.monitor.x, Y.bottom], [N.agents.x, Y.bottom], B(N.agents)], inGroup: true,
    label: ['automatic and scheduled runs', (N.aiq.x + N.agents.x) / 2, Y.bottom] },
  { pts: [B(N.monitor), [N.monitor.x, Y.bottom], [N.aiq.x, Y.bottom], T(N.aiq)] },
  { pts: [R(N.aiq), L(N.aisearch)] },
  { pts: [R(N.aisearch), L(N.assistants)], label: ['asks each question', 1240, Y.ai] },
  { pts: [L(N.agents), R(N.bedrock)] },
  { pts: [R(N.agents), [OUT_LANE, N.agents.y], [OUT_LANE, N.github.y], L(N.github)] },
  { pts: [R(N.agents), [OUT_LANE, N.agents.y], [OUT_LANE, N.buffer.y], L(N.buffer)] },
];

// ------------------------------------------------------------------ rendering
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const textWidth = (s, size) => s.length * size * 0.56;

function roundedPath(pts, r = 10) {
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i - 1], [cx, cy] = pts[i], [nx, ny] = pts[i + 1];
    const d1 = Math.hypot(cx - px, cy - py), d2 = Math.hypot(nx - cx, ny - cy);
    const rr = Math.min(r, d1 / 2, d2 / 2);
    const ax = cx - ((cx - px) / d1) * rr, ay = cy - ((cy - py) / d1) * rr;
    const bx = cx + ((nx - cx) / d2) * rr, by = cy + ((ny - cy) / d2) * rr;
    d += ` L${ax},${ay} Q${cx},${cy} ${bx},${by}`;
  }
  const [lx, ly] = pts[pts.length - 1];
  return d + ` L${lx},${ly}`;
}

function group(t, x, y, w, h, title) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${t.groupFill}" stroke="${t.group}" stroke-dasharray="5 4"/>
  <text x="${x + 12}" y="${y + 20}" class="group">${esc(title)}</text>`;
}

function render(themeName) {
  const t = THEMES[themeName];
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif">
<title>WGO architecture on AWS</title>
<style>
  .title { font-size: 15px; font-weight: 600; fill: ${t.text}; }
  .sub { font-size: 13px; fill: ${t.sub}; }
  .group { font-size: 13px; font-weight: 600; fill: ${t.groupText}; }
  .edge { fill: none; stroke: ${t.edge}; stroke-width: 1.6; }
  .dashed { stroke-dasharray: 5 4; }
  .elabel { font-size: 12.5px; fill: ${t.sub}; font-style: italic; }
</style>
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
  <path d="M0,1 L9,5 L0,9 z" fill="${t.edge}"/></marker></defs>
<rect width="${W}" height="${H}" rx="14" fill="${t.bg}"/>`);

  // AWS account boundary (AWS Cloud group style: logo in the corner, solid outline)
  const ax = 184, ay = 28, aw = 1306, ah = H - 50;
  out.push(`<rect x="${ax}" y="${ay}" width="${aw}" height="${ah}" fill="none" stroke="${t.cloud}" stroke-width="1.4"/>`);
  out.push(icon('cloudLogo', ax, ay, 30, t));
  out.push(`<text x="${ax + 40}" y="${ay + 20}" class="title">Your AWS account</text>`);

  const gBottom = 780;
  out.push(group(t, 342, 224, 634, 318, 'Intake'));
  out.push(group(t, 998, 304, 144, gBottom - 304, 'Storage'));
  out.push(group(t, 1176, 100, 294, gBottom - 100, 'Serve'));
  out.push(group(t, 452, 808, 538, H - 34 - 808, 'Schedules and AI agents'));

  for (const e of edges) {
    if (e.gap) out.push(`<rect x="${e.gap[0] - 3}" y="${e.gap[1] - 6}" width="6" height="12" fill="${t.groupFill}"/>`);
    out.push(`<path d="${roundedPath(e.pts)}" class="edge${e.dashed ? ' dashed' : ''}" marker-end="url(#arrow)"/>`);
  }
  for (const e of edges) {
    if (!e.label) continue;
    const [txt, lx, ly] = e.label;
    const w = textWidth(txt, 12.5) + 12;
    out.push(`<rect x="${lx - w / 2}" y="${ly - 10}" width="${w}" height="19" rx="4" fill="${e.inGroup ? t.groupFill : t.pill}"/>`);
    out.push(`<text x="${lx}" y="${ly + 4}" text-anchor="middle" class="elabel">${esc(txt)}</text>`);
  }

  for (const n of nodes) {
    out.push(icon(n.icon, n.x - half, n.y - half, S, t));
    if (n.badge) {
      out.push(`<rect x="${n.x + half - 14}" y="${n.y - half - 10}" width="28" height="28" rx="4" fill="${t.bg}"/>`);
      out.push(icon(n.badge, n.x + half - 12, n.y - half - 8, 24, t));
    }
    n.label.forEach((line, i) => {
      out.push(`<text x="${n.x}" y="${n.y + half + 22 + LINE * i}" text-anchor="middle" class="${i ? 'sub' : 'title'}">${esc(line)}</text>`);
    });
  }

  out.push('</svg>\n');
  return out.join('\n');
}

mkdirSync(outDir, { recursive: true });
for (const theme of Object.keys(THEMES)) {
  const file = join(outDir, `architecture-${theme}.svg`);
  writeFileSync(file, render(theme));
  console.log(`wrote ${file}`);
}
