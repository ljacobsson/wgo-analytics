import type { DemoFinding, DemoPublicReport, DemoVitals } from '../../contract';
import { formatMs, rate, type Metric } from './report';

/**
 * The public page of a published Website Experience Report (GET /r/{id}) and its share card (the og:image), as
 * plain HTML: no scripts, no external requests, every value escaped. Colours and type follow the dashboard's dark
 * theme. Everything shown comes from a `DemoPublicReport` (already sanitized, see lib/demo/report.ts).
 */

export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const C = { bg: '#0a0a0f', raised: '#12121a', line: 'rgba(255,255,255,.09)', fg: '#ecebe8', muted: '#a1a0ad', faint: '#6f6e7c', accent: '#8b7cf6', cyan: '#22d3ee', good: '#34d399', warn: '#fbbf24', bad: '#f87171' };
const RATE_COLOR = { good: C.good, 'needs-improvement': C.warn, poor: C.bad } as const;
const RATE_TEXT = { good: 'Good', 'needs-improvement': 'Needs improvement', poor: 'Poor' } as const;
const SEV_COLOR = { good: C.good, warn: C.warn, bad: C.bad } as const;
const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, 'Helvetica Neue', Arial, sans-serif`;

export const LOGO = `<svg width="SIZE" height="SIZE" viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="wgo-g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#8b7cf6"/><stop offset="1" stop-color="#22d3ee"/></linearGradient></defs><rect width="32" height="32" rx="9" fill="url(#wgo-g)" opacity=".16"/><rect x=".5" y=".5" width="31" height="31" rx="8.5" fill="none" stroke="url(#wgo-g)" opacity=".6"/><path d="M7 21.5 12.5 14l5 4.2L25 9" fill="none" stroke="url(#wgo-g)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/><circle cx="25" cy="9" r="2.2" fill="#22d3ee"/></svg>`;
const logo = (size: number) => LOGO.replace(/SIZE/g, String(size));

const dateText = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const value = (m: Metric, v: number | null) => (v === null ? '–' : m === 'cls' ? v.toFixed(2) : formatMs(v));
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** The headline numbers of the card and the page. */
function tiles(r: DemoPublicReport): Array<{ label: string; value: string; note: string; color: string }> {
  const lcp = r.vitals.all.lcp, cls = r.vitals.all.cls;
  const lr = rate('lcp', lcp), cr = rate('cls', cls);
  const f = r.failedRequests.total, broken = r.brokenLinks.length;
  const other = [f && plural(f, 'failed request'), broken && plural(broken, 'broken link')].filter(Boolean).join(' · ');
  return [
    { label: 'Largest Contentful Paint', value: value('lcp', lcp), note: lr ? RATE_TEXT[lr] : 'Not measured', color: lr ? RATE_COLOR[lr] : C.faint },
    { label: 'Layout shift', value: value('cls', cls), note: cr ? RATE_TEXT[cr] : 'Not measured', color: cr ? RATE_COLOR[cr] : C.faint },
    { label: 'JavaScript errors', value: String(r.errors), note: other || 'No failed requests', color: r.failedRequests.serverErrors || broken ? C.bad : f ? C.warn : r.errors ? C.muted : C.good },
    { label: 'Pages explored', value: String(r.pagesExplored), note: plural(r.sessions, 'visit'), color: C.accent },
  ];
}

/** The 1200x630 share card, rendered to PNG by Chromium when the report is published. */
export function cardHtml(r: DemoPublicReport): string {
  const t = tiles(r);
  const issues = r.findings.filter((f) => f.severity !== 'good').length;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}
body{width:1200px;height:630px;overflow:hidden;background:${C.bg};color:${C.fg};font-family:${FONT};position:relative}
.glow{position:absolute;inset:0;background:radial-gradient(60% 70% at 85% 0%,rgba(139,124,246,.28),transparent 70%),radial-gradient(50% 60% at 0% 100%,rgba(34,211,238,.14),transparent 70%)}
.grid{position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.035) 1px,transparent 1px);background-size:48px 48px}
.wrap{position:relative;padding:64px 72px;height:100%;display:flex;flex-direction:column}
.kicker{font-size:22px;color:${C.muted};font-weight:500;letter-spacing:.01em}
.host{margin-top:14px;font-size:${r.host.length > 26 ? 58 : 72}px;font-weight:700;letter-spacing:-.03em;line-height:1.05;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sub{margin-top:14px;font-size:22px;color:${C.muted}}
.tiles{margin-top:auto;display:grid;grid-template-columns:repeat(4,1fr);gap:16px}
.tile{border:1px solid ${C.line};background:rgba(255,255,255,.03);border-radius:18px;padding:22px 22px 20px}
.tl{font-size:16px;color:${C.muted};white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tv{margin-top:8px;font-size:44px;font-weight:700;letter-spacing:-.02em}
.tn{margin-top:4px;font-size:17px;font-weight:600}
.foot{margin-top:28px;display:flex;align-items:center;justify-content:space-between;font-size:18px;color:${C.faint}}
.brand{display:flex;align-items:center;gap:12px;color:${C.muted};font-weight:600}
</style></head><body><div class="glow"></div><div class="grid"></div><div class="wrap">
<div class="kicker">Website Experience Report</div>
<div class="host">${esc(r.host)}</div>
<div class="sub">${esc(issues ? plural(issues, 'finding') + ' to look at' : 'No problems found')} · measured in real browsers on ${esc(dateText(r.measuredAt))}</div>
<div class="tiles">${t.map((x) => `<div class="tile"><div class="tl">${esc(x.label)}</div><div class="tv">${esc(x.value)}</div><div class="tn" style="color:${x.color}">${esc(x.note)}</div></div>`).join('')}</div>
<div class="foot"><span>Simulated visitors · technical measurements only</span><span class="brand">${logo(30)}WGO Analytics</span></div>
</div></body></html>`;
}

function vitalsRow(name: string, m: Metric, v: DemoVitals) {
  const x = v[m];
  const r = rate(m, x);
  return `<td>${esc(value(m, x))}${r ? ` <span class="dot" style="background:${RATE_COLOR[r]}" title="${esc(RATE_TEXT[r])}"></span>` : ''}</td>`;
}

function finding(f: DemoFinding) {
  return `<li class="finding"><span class="sev" style="background:${SEV_COLOR[f.severity]}"></span><div><div class="ft">${esc(f.title)}</div><div class="fd">${esc(f.detail)}</div></div></li>`;
}

/** GET /r/{id}: the public report. `tryUrl` is the landing page, `url` this page, `imageUrl` its card. */
export function reportPage(r: DemoPublicReport, o: { url: string; imageUrl: string; tryUrl: string }): string {
  const title = `Website Experience Report: ${r.host}`;
  const issues = r.findings.filter((f) => f.severity !== 'good').length;
  const description = `${issues ? plural(issues, 'finding') : 'No problems found'} from real browser sessions on ${r.host}: Web Vitals, JavaScript errors, failed requests and broken links.`;
  const tryHref = `${o.tryUrl}${o.tryUrl.includes('?') ? '&' : '?'}ref=report`;
  const metrics: Array<[string, Metric]> = [['Largest Contentful Paint', 'lcp'], ['First Contentful Paint', 'fcp'], ['Cumulative Layout Shift', 'cls'], ['Interaction to Next Paint', 'inp'], ['Time to First Byte', 'ttfb']];
  const devices = (['desktop', 'mobile'] as const).filter((d) => r.vitals[d].samples > 0);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · WGO</title>
<meta name="description" content="${esc(description)}">
<meta name="robots" content="noindex">
<meta property="og:type" content="article"><meta property="og:site_name" content="WGO Analytics">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(o.url)}"><meta property="og:image" content="${esc(o.imageUrl)}">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="${esc(`${title}: Web Vitals, errors and pages explored`)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(description)}"><meta name="twitter:image" content="${esc(o.imageUrl)}">
<link rel="canonical" href="${esc(o.url)}">
<style>
*{box-sizing:border-box}body{margin:0;background:${C.bg};color:${C.fg};font:15px/1.6 ${FONT}}
a{color:${C.accent}}main{max-width:880px;margin:0 auto;padding:28px 22px 64px}
header{display:flex;align-items:center;justify-content:space-between;gap:16px}
.brand{display:flex;align-items:center;gap:10px;color:${C.fg};text-decoration:none;font-weight:600}
.btn{display:inline-flex;align-items:center;gap:8px;border-radius:10px;padding:10px 18px;font-weight:600;text-decoration:none;color:#fff;background:linear-gradient(135deg,#8b7cf6,#22d3ee);white-space:nowrap}
.btn.secondary{background:rgba(255,255,255,.05);border:1px solid ${C.line};color:${C.fg}}
h1{margin:44px 0 6px;font-size:clamp(30px,6vw,46px);line-height:1.1;letter-spacing:-.03em;overflow-wrap:anywhere}
.kicker{color:${C.muted};font-weight:500}.sub{color:${C.muted};margin:0}
.card{margin-top:28px;border:1px solid ${C.line};border-radius:16px;overflow:hidden}.card img{display:block;width:100%;height:auto}
h2{margin:44px 0 6px;font-size:22px;letter-spacing:-.02em}.note{color:${C.faint};font-size:13px;margin:0 0 16px}
ul{list-style:none;padding:0;margin:0}.finding{display:flex;gap:12px;padding:14px 16px;border:1px solid ${C.line};border-radius:12px;background:${C.raised};margin-top:8px}
.sev{flex:none;width:9px;height:9px;border-radius:50%;margin-top:8px}.ft{font-weight:600}.fd{color:${C.muted};font-size:14px}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:9px 10px;border-bottom:1px solid ${C.line}}th{color:${C.muted};font-weight:500}
td:first-child{color:${C.muted}}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-left:6px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.stat{border:1px solid ${C.line};border-radius:12px;padding:12px 14px;background:${C.raised}}
.stat b{display:block;font-size:24px;letter-spacing:-.02em}.stat span{color:${C.muted};font-size:13px}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;color:${C.fg}}
.try{margin-top:48px;padding:28px;border:1px solid ${C.line};border-radius:16px;background:radial-gradient(80% 120% at 100% 0%,rgba(139,124,246,.18),transparent 70%),${C.raised}}
.try h2{margin-top:0}.row{display:flex;flex-wrap:wrap;gap:10px;margin-top:16px}
footer{margin-top:40px;color:${C.faint};font-size:13px}
</style></head><body><main>
<header><a class="brand" href="${esc(tryHref)}">${logo(28)}WGO Analytics</a><a class="btn" href="${esc(tryHref)}">Try this on your own website</a></header>
<div class="kicker" style="margin-top:44px">Website Experience Report</div>
<h1 style="margin-top:4px">${esc(r.host)}</h1>
<p class="sub">Measured in real browsers by simulated visitors on ${esc(dateText(r.measuredAt))}.</p>
<div class="card"><img src="${esc(o.imageUrl)}" width="1200" height="630" alt="${esc(`Summary card for ${r.host}`)}"></div>

<h2>Findings</h2>
<p class="note">Technical measurements of the pages. They hold for anyone loading these pages under similar conditions.</p>
<ul>${r.findings.map(finding).join('') || '<li class="finding"><div class="fd">Not enough data for findings.</div></li>'}</ul>

<h2>Web Vitals</h2>
<p class="note">75th percentile of ${esc(plural(r.vitals.all.samples, 'page load'))}. The phone is an emulated screen on the same network as the desktop.</p>
<table><tr><th>Metric</th><th>All</th>${devices.map((d) => `<th>${d === 'mobile' ? 'Phone' : 'Desktop'}</th>`).join('')}</tr>
${metrics.map(([n, m]) => `<tr><td>${esc(n)}</td>${vitalsRow(n, m, r.vitals.all)}${devices.map((d) => vitalsRow(n, m, r.vitals[d])).join('')}</tr>`).join('')}</table>
${r.slowestPages.length ? `<h2>Slowest pages</h2><table><tr><th>Page</th><th>Device</th><th>LCP (p75)</th></tr>${r.slowestPages.map((p) => `<tr><td><code>${esc(p.path)}</code></td><td>${p.device === 'mobile' ? 'Phone' : 'Desktop'}</td><td>${esc(formatMs(p.lcp))}</td></tr>`).join('')}</table>` : ''}
${r.brokenLinks.length ? `<h2>Broken links</h2><table><tr><th>Page</th><th>Status</th></tr>${r.brokenLinks.map((b) => `<tr><td><code>${esc(b.path)}</code></td><td>${esc(b.status)}</td></tr>`).join('')}</table>` : ''}

<h2>The visits</h2>
<div class="stats">
<div class="stat"><b>${esc(r.sessions)}</b><span>visits</span></div><div class="stat"><b>${esc(r.pageviews)}</b><span>pageviews</span></div>
<div class="stat"><b>${esc(r.pagesExplored)}</b><span>pages explored</span></div><div class="stat"><b>${esc(r.errors)}</b><span>JavaScript errors</span></div>
<div class="stat"><b>${esc(r.failedRequests.total)}</b><span>failed requests</span></div></div>

<h2>What the simulated visitors did</h2>
<p class="note">Simulated behaviour: automated visitors with set habits chose these paths. It shows how the site behaves when browsed, not what real visitors prefer or how they convert.</p>
<table><tr><th>Visitor</th><th>Device</th><th>Pages</th><th>Last left because</th></tr>
${r.visitors.map((v) => `<tr><td>${esc(v.label)}</td><td>${v.device === 'mobile' ? 'Phone' : 'Desktop'}</td><td>${esc(v.pages)}</td><td>${esc(v.left)}</td></tr>`).join('')}</table>

<section class="try"><h2>Try this on your own website</h2>
<p class="sub">Simulated visitors browse your site in real browsers for 90 seconds, and WGO shows what they saw. No installation, no signup.</p>
<div class="row"><a class="btn" href="${esc(tryHref)}">Try this on your own website</a></div></section>
<footer>Published by the person who ran this demo. WGO's visitors read only public pages and follow robots.txt (<code>User-agent: WGO-InstantDemo</code>). Reports are removed after 30 days.</footer>
</main></body></html>`;
}

/** /r/{id} when there's no such report (expired, unpublished, or never). */
export function missingPage(tryUrl: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Report not found · WGO</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:${C.bg};color:${C.fg};font:15px/1.6 ${FONT};text-align:center;padding:24px}p{color:${C.muted}}a{display:inline-block;margin-top:16px;border-radius:10px;padding:10px 18px;font-weight:600;text-decoration:none;color:#fff;background:linear-gradient(135deg,#8b7cf6,#22d3ee)}</style></head>
<body><div>${logo(40)}<h1>This report isn’t available</h1><p>It was removed, or it expired.</p><a href="${esc(`${tryUrl}${tryUrl.includes('?') ? '&' : '?'}ref=report`)}">Try this on your own website</a></div></body></html>`;
}
