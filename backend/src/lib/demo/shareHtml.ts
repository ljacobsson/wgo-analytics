import { esc, LOGO } from './reportHtml';

/**
 * A shared replay's link preview (GET /s/{id}): the page link unfurlers read (Open Graph and Twitter tags), which
 * sends people on to the replay, and its 1200x630 card. Plain HTML: no scripts, nothing loaded from elsewhere, every
 * value escaped. The card shows the run's own numbers, its events over time and a path the visitors took.
 */

export interface ReplayCard {
  host: string;
  measuredAt: string;
  sessions: number;
  pageviews: number;
  clicks: number;
  pagesExplored: number;
  /** pageviews, clicks and other actions (custom events, errors, failed requests) per slice of the run, oldest first */
  bars: Array<{ pageview: number; click: number; other: number }>;
  /** a path one of the visitors took (sanitized paths): the phone's screen when there is no screenshot */
  path: string[];
  /** the start page on a phone (JPEG, base64), taken during the run */
  screenshot?: string | null;
}

const C = { bg: '#0a0a0f', raised: '#12121a', raised2: '#181822', line: 'rgba(255,255,255,.09)', fg: '#ecebe8', muted: '#a1a0ad', faint: '#6f6e7c', accent: '#8b7cf6', cyan: '#22d3ee', blue: '#5b8def', green: '#34d399', red: '#ff5f57' };
const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, 'Helvetica Neue', Arial, sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
const logo = (size: number) => LOGO.replace(/SIZE/g, String(size));
const num = (n: number) => n.toLocaleString('en-US');
const hostSize = (h: string) => (h.length <= 13 ? 64 : h.length <= 17 ? 54 : h.length <= 22 ? 44 : 38);
const dateText = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The preview's title and description, also the page's. */
export function shareText(c: Pick<ReplayCard, 'host' | 'sessions' | 'pageviews'>) {
  return {
    title: `Replay: simulated visitors on ${c.host}`,
    description: `Live events recorded by WGO Analytics: ${num(c.sessions)} visits and ${num(c.pageviews)} pageviews, with session recordings, as they happened.`,
  };
}

export function replayCardHtml(c: ReplayCard): string {
  const max = Math.max(1, ...c.bars.map((b) => b.pageview + b.click + b.other));
  const H = 168;
  const bars = c.bars.map((b) => {
    const seg = (v: number, color: string) => (v ? `<i style="height:${Math.max(2, (v / max) * H)}px;background:${color}"></i>` : '');
    return `<div class="bar">${seg(b.other, C.accent)}${seg(b.click, C.green)}${seg(b.pageview, C.blue)}</div>`;
  }).join('');
  const steps = c.path.slice(0, 4);
  // only base64 characters get into the page
  const shot = c.screenshot && /^[A-Za-z0-9+/]+={0,2}$/.test(c.screenshot) ? c.screenshot : null;
  const tiles: Array<[string, number]> = [['Visits', c.sessions], ['Pageviews', c.pageviews], ['Clicks', c.clicks], ['Pages explored', c.pagesExplored]];
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}
body{width:1200px;height:630px;overflow:hidden;background:${C.bg};color:${C.fg};font-family:${FONT};position:relative}
.glow{position:absolute;inset:0;background:radial-gradient(55% 70% at 80% 10%,rgba(139,124,246,.30),transparent 70%),radial-gradient(45% 60% at 0% 100%,rgba(34,211,238,.13),transparent 70%)}
.grid{position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.035) 1px,transparent 1px);background-size:48px 48px}
.left{position:absolute;left:64px;top:60px;bottom:52px;width:500px;display:flex;flex-direction:column}
.kicker{display:flex;align-items:center;gap:12px;font-size:20px;color:${C.muted};font-weight:500}
.rec{display:inline-flex;align-items:center;gap:8px;border:1px solid rgba(255,95,87,.45);background:rgba(255,95,87,.12);color:#ffb3ae;border-radius:999px;padding:5px 13px;font-size:16px;font-weight:700;letter-spacing:.06em}
.rec b{width:9px;height:9px;border-radius:50%;background:${C.red}}
.host{margin-top:18px;font-size:${hostSize(c.host)}px;font-weight:700;letter-spacing:-.03em;line-height:1.08;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.sub{margin-top:12px;font-size:20px;color:${C.muted};line-height:1.4}
.tiles{margin-top:auto;display:grid;grid-template-columns:1fr 1fr;gap:12px}
.tile{border:1px solid ${C.line};background:rgba(255,255,255,.03);border-radius:16px;padding:16px 18px}
.tl{font-size:15px;color:${C.muted}}
.tv{margin-top:4px;font-size:36px;font-weight:700;letter-spacing:-.02em}
.brand{margin-top:22px;display:flex;align-items:center;gap:12px;color:${C.muted};font-size:18px;font-weight:600}
.win{position:absolute;left:616px;top:72px;width:540px;height:392px;border-radius:18px;border:1px solid rgba(255,255,255,.14);background:${C.raised};box-shadow:0 40px 80px -30px rgba(0,0,0,.8);overflow:hidden;transform:perspective(1400px) rotateY(-9deg) rotateX(4deg)}
.bar-top{display:flex;align-items:center;gap:8px;padding:13px 16px;border-bottom:1px solid ${C.line};background:${C.raised2};font-size:15px;color:${C.muted}}
.bar-top i{width:11px;height:11px;border-radius:50%}
.bar-top span{margin-left:10px;font-weight:600;color:${C.fg}}
.chart{position:absolute;left:22px;right:22px;bottom:26px;height:${H}px;display:flex;align-items:flex-end;gap:5px}
.bar{flex:1;display:flex;flex-direction:column-reverse;gap:2px}
.bar i{display:block;border-radius:3px 3px 1px 1px}
.axis{position:absolute;left:22px;right:22px;bottom:22px;height:1px;background:${C.line}}
.legend{display:flex;gap:18px;padding:18px 22px 0;font-size:14px;color:${C.muted}}
.legend span{display:flex;align-items:center;gap:7px}
.legend i{width:10px;height:10px;border-radius:3px}
.play{position:absolute;left:50%;top:52%;width:92px;height:92px;margin:-46px 0 0 -46px;border-radius:50%;background:rgba(255,255,255,.16);border:1.5px solid rgba(255,255,255,.35);box-shadow:0 10px 40px rgba(0,0,0,.45)}
.play:after{content:'';position:absolute;left:36px;top:27px;border-style:solid;border-width:19px 0 19px 30px;border-color:transparent transparent transparent #fff}
.phone{position:absolute;left:1000px;top:318px;width:150px;height:282px;border-radius:26px;background:#0c0c11;padding:7px;box-shadow:0 0 0 1px rgba(255,255,255,.16),0 30px 50px -20px rgba(0,0,0,.9);transform:rotate(6deg)}
.screen{height:100%;border-radius:20px;background:#f4f4f6;color:#1d1d24;padding:28px 12px 12px;position:relative;overflow:hidden}
.screen.shot{padding:0;background:#fff}
.screen.shot img{display:block;width:100%;height:100%;object-fit:cover;object-position:top}
.island{position:absolute;left:50%;top:8px;width:44px;height:11px;margin-left:-22px;border-radius:8px;background:#0c0c11;z-index:1}
.st{font-size:11px;font-weight:700;color:#6b6b78;letter-spacing:.05em;text-transform:uppercase}
.step{margin-top:9px;font-family:${MONO};font-size:13px;background:#fff;border:1px solid #e3e3ea;border-radius:8px;padding:7px 8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.arrow{margin:4px 0 -4px 12px;color:#9a9aa8;font-size:12px}
</style></head><body><div class="glow"></div><div class="grid"></div>
<div class="left">
<div class="kicker"><span class="rec"><b></b>REPLAY</span>Recorded live events</div>
<div class="host">${esc(c.host)}</div>
<div class="sub">Simulated visitors browsing the site, with session recordings · ${esc(dateText(c.measuredAt))}</div>
<div class="tiles">${tiles.map(([l, v]) => `<div class="tile"><div class="tl">${esc(l)}</div><div class="tv">${esc(num(v))}</div></div>`).join('')}</div>
<div class="brand">${logo(28)}WGO Analytics</div>
</div>
<div class="win"><div class="bar-top"><i style="background:#ff5f57"></i><i style="background:#febc2e"></i><i style="background:#28c840"></i><span>Live events</span></div>
<div class="legend"><span><i style="background:${C.blue}"></i>Pageviews</span><span><i style="background:${C.green}"></i>Clicks</span>${c.bars.some((b) => b.other) ? `<span><i style="background:${C.accent}"></i>Other events</span>` : ''}</div>
<div class="axis"></div><div class="chart">${bars}</div><div class="play"></div></div>
${shot ? `<div class="phone"><div class="screen shot"><div class="island"></div><img src="data:image/jpeg;base64,${shot}" alt=""></div></div>`
    : steps.length ? `<div class="phone"><div class="screen"><div class="island"></div><div class="st">A visitor's path</div>${steps.map((s, i) => `${i ? '<div class="arrow">↓</div>' : ''}<div class="step">${esc(s)}</div>`).join('')}</div></div>` : ''}
</body></html>`;
}

/** The page behind a shared link: the preview's tags for unfurlers, and on to the replay for people. */
export function sharePage(c: Pick<ReplayCard, 'host' | 'sessions' | 'pageviews'>, o: { url: string; imageUrl: string; target: string }): string {
  const t = shareText(c);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t.title)} · WGO</title>
<meta name="robots" content="noindex">
<meta name="description" content="${esc(t.description)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="WGO Analytics">
<meta property="og:title" content="${esc(t.title)}"><meta property="og:description" content="${esc(t.description)}">
<meta property="og:url" content="${esc(o.url)}">
<meta property="og:image" content="${esc(o.imageUrl)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(`Replay of simulated visitors on ${c.host}`)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(t.title)}"><meta name="twitter:description" content="${esc(t.description)}"><meta name="twitter:image" content="${esc(o.imageUrl)}">
<meta http-equiv="refresh" content="0;url=${esc(o.target)}">
</head><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:${C.bg};color:${C.fg};font:16px ${FONT}">
<a href="${esc(o.target)}" style="color:${C.accent}">Open the replay of ${esc(c.host)}</a>
</body></html>`;
}
