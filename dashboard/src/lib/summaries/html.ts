// Pure code, copied verbatim to dashboard/src/lib/summaries/html.ts (only the contract import differs): keep them the same.
import type { SummaryBarChart, SummaryChart, SummaryLineChart, SummaryRadarChart, SummaryUnit } from '../../api/contract';
import {
  ACCENT, clip, coverCrop, drawDeck, H, INK, MUTED, PREVIOUS, radarColors, RULE, W,
  type Box, type DeckInput, type Gradient, type Run, type ShapeOpts, type SlideImage, type Surface, type TextOpts,
} from './slides';

/**
 * The deck as one HTML page per slide, for the PDF: headless Chromium prints it (lib/summaries/pdf.ts). Drawn from the
 * same layout as the PowerPoint (slides.ts), box for box in inches, with the same text insets and Carlito, which has
 * Calibri's metrics, so text wraps where it does in PowerPoint. Charts are SVG drawn like PowerPoint's.
 */

export interface DeckFonts { regular: string; bold: string } // woff2 data URLs

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const n = (v: number) => +v.toFixed(4);
const box = (b: Box) => `left:${n(b.x)}in;top:${n(b.y)}in;width:${n(b.w)}in;height:${n(b.h)}in`;
/** ▲ and ▼ aren't in Carlito: drawn as triangles in the text's colour. */
const TRI = { '▲': 'M5 1 9.6 9H.4z', '▼': 'M5 9 .4 1h9.2z' } as const;
const rich = (s: string) => esc(s).replace(/[▲▼]/g, (c) => `<svg class="tri" viewBox="0 0 10 10"><path d="${TRI[c as '▲' | '▼']}"/></svg>`);
const justify = (v: TextOpts['valign']) => (v === 'top' ? 'flex-start' : v === 'bottom' ? 'flex-end' : 'center');

function cssGradient(g: Gradient): string {
  // PowerPoint's angle 0 runs left to right; CSS's 90deg does
  return `linear-gradient(${g.angle + 90}deg, ${g.stops.map((s) => `#${s.color} ${n(s.pos * 100)}%`).join(', ')})`;
}

// ---------------------------------------------------------------- charts (SVG, in points)

const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
/** The PowerPoint charts' number formats (pptx.ts FORMAT), for axes and labels. */
function axisFmt(unit: SummaryUnit): (v: number) => string {
  switch (unit) {
    case 'percent': return (v) => `${Math.round(v * 100)}%`;
    case 'position': return (v) => v.toFixed(1);
    case 'number': return (v) => v.toFixed(2);
    default: return (v) => int.format(v);
  }
}

/** Axis ticks from 0, about `target` of them, with some room above the biggest value (as PowerPoint picks them). */
function niceTicks(max: number, target = 7): number[] {
  if (!(max > 0)) return [0, 1];
  max *= 1.05;
  const rough = max / target, mag = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((f) => f * mag).find((s) => s >= rough)!;
  const top = Math.ceil(max / step - 1e-9) * step;
  const out: number[] = [];
  for (let v = 0; v <= top + step / 1e6; v += step) out.push(+v.toPrecision(12));
  return out;
}

const textW = (s: string, size = 9) => s.length * size * 0.5; // Carlito averages about half an em
const svgText = (x: number, y: number, s: string, o: { anchor?: 'start' | 'middle' | 'end'; color?: string; size?: number } = {}) =>
  `<text x="${n(x)}" y="${n(y)}" font-size="${o.size ?? 9}" fill="#${o.color ?? MUTED}" text-anchor="${o.anchor ?? 'start'}" dominant-baseline="central">${esc(s)}</text>`;

function legend(items: Array<{ label: string; color: string; dash?: boolean; bar?: boolean }>, cx: number, y: number): string {
  const widths = items.map((i) => 22 + textW(i.label) + 12);
  let x = cx - widths.reduce((a, b) => a + b, 0) / 2;
  return items.map((i, k) => {
    const mark = i.bar
      ? `<rect x="${n(x)}" y="${n(y - 3.5)}" width="7" height="7" fill="#${i.color}"/>`
      : `<line x1="${n(x)}" x2="${n(x + 16)}" y1="${n(y)}" y2="${n(y)}" stroke="#${i.color}" stroke-width="${i.dash ? 1.5 : 2.25}"${i.dash ? ' stroke-dasharray="4 3"' : ''}/>`;
    const out = mark + svgText(x + (i.bar ? 11 : 20), y, i.label);
    x += widths[k];
    return out;
  }).join('');
}

function dayLabel(iso: string, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short' }).format(new Date(iso));
}

function lineSvg(c: SummaryLineChart, tz: string, wp: number, hp: number): string {
  const cur = c.series.find((s) => !s.previous);
  if (!cur) return '';
  const prev = c.series.find((s) => s.previous);
  const fmt = axisFmt(c.unit);
  const all = c.series.flatMap((s) => s.values).filter((v): v is number => v != null);
  const ticks = niceTicks(Math.max(0, ...all));
  const top = ticks[ticks.length - 1];
  const legendH = prev ? 20 : 0;
  const lw = Math.max(...ticks.map((t) => textW(fmt(t)))) + 10;
  const p = { x: lw, y: 6, w: wp - lw - 8, h: hp - 6 - 16 - legendH };
  const count = c.t.length;
  const x = (i: number) => p.x + ((i + 0.5) / count) * p.w; // categories sit in the middle of their bands
  const y = (v: number) => p.y + p.h - (v / top) * p.h;
  const path = (vals: Array<number | null>) => vals.map((v, i) => (v == null ? '' : `${i && vals[i - 1] != null ? 'L' : 'M'}${n(x(i))} ${n(y(v))}`)).join(' ');
  const freq = Math.max(1, Math.ceil(count / 10));
  return [
    ...ticks.map((t) => `<line x1="${n(p.x)}" x2="${n(p.x + p.w)}" y1="${n(y(t))}" y2="${n(y(t))}" stroke="#${RULE}" stroke-width="0.5"/>` + svgText(p.x - 5, y(t), fmt(t), { anchor: 'end' })),
    `<line x1="${n(p.x)}" x2="${n(p.x + p.w)}" y1="${n(p.y + p.h)}" y2="${n(p.y + p.h)}" stroke="#${RULE}" stroke-width="0.75"/>`,
    ...c.t.map((t, i) => (i % freq ? '' : svgText(x(i), p.y + p.h + 9, dayLabel(t, tz), { anchor: 'middle' }))),
    prev ? `<path d="${path(prev.values)}" fill="none" stroke="#${PREVIOUS}" stroke-width="1.5" stroke-dasharray="4 3" stroke-linejoin="round"/>` : '',
    `<path d="${path(cur.values)}" fill="none" stroke="#${ACCENT}" stroke-width="2.25" stroke-linejoin="round" stroke-linecap="round"/>`,
    prev ? legend([{ label: prev.label, color: PREVIOUS, dash: true }, { label: cur.label, color: ACCENT }], wp / 2, hp - 8) : '',
  ].join('');
}

function barSvg(c: SummaryBarChart, wp: number, hp: number): string {
  const rows = c.rows.slice(0, 8);
  if (!rows.length) return '';
  const hasPrev = rows.some((r) => r.previous != null);
  const fmt = axisFmt(c.unit);
  const labels = rows.map((r) => clip(r.label, 42));
  const ticks = niceTicks(Math.max(0, ...rows.flatMap((r) => [r.value, r.previous ?? 0])), 6);
  const top = ticks[ticks.length - 1];
  const legendH = hasPrev ? 20 : 0;
  const lw = Math.min(wp * 0.42, Math.max(...labels.map((l) => textW(l))) + 10);
  const p = { x: lw, y: 4, w: wp - lw - (hasPrev ? 10 : 34), h: hp - 4 - 16 - legendH };
  const band = p.h / rows.length, k = hasPrev ? 2 : 1, bar = band / (k + 0.6), gap = (band - k * bar) / 2;
  const x = (v: number) => p.x + (v / top) * p.w;
  return [
    ...ticks.map((t) => `<line x1="${n(x(t))}" x2="${n(x(t))}" y1="${n(p.y)}" y2="${n(p.y + p.h)}" stroke="#${RULE}" stroke-width="0.5"/>` + svgText(x(t), p.y + p.h + 9, fmt(t), { anchor: 'middle' })),
    `<line x1="${n(p.x)}" x2="${n(p.x)}" y1="${n(p.y)}" y2="${n(p.y + p.h)}" stroke="#${RULE}" stroke-width="0.75"/>`,
    ...rows.map((r, i) => {
      const y0 = p.y + i * band + gap;
      const bars = [`<rect x="${n(p.x)}" y="${n(y0)}" width="${n(Math.max(0, x(r.value) - p.x))}" height="${n(bar)}" fill="#${ACCENT}"/>`];
      if (hasPrev) bars.push(`<rect x="${n(p.x)}" y="${n(y0 + bar)}" width="${n(Math.max(0, x(r.previous ?? 0) - p.x))}" height="${n(bar)}" fill="#${PREVIOUS}"/>`);
      else bars.push(svgText(x(r.value) + 3, y0 + bar / 2, fmt(r.value)));
      return svgText(p.x - 5, p.y + (i + 0.5) * band, labels[i], { anchor: 'end', color: INK }) + bars.join('');
    }),
    hasPrev ? legend([{ label: 'This period', color: ACCENT, bar: true }, { label: 'Previous period', color: PREVIOUS, bar: true }], wp / 2, hp - 8) : '',
  ].join('');
}

/** One spoke per topic, rings at doesn't (the centre ring), partly and covers it; can't tell sits on the centre ring. */
function radarSvg(c: SummaryRadarChart, wp: number, hp: number): string {
  const n_ = c.axes.length;
  if (n_ < 3) return '';
  const legendH = 22;
  const cx = wp / 2, cy = (hp - legendH) / 2 + 2, R = Math.max(20, Math.min(wp / 2 - 90, (hp - legendH) / 2 - 22)), R0 = R * 0.14;
  const ang = (i: number) => -Math.PI / 2 + (i / n_) * 2 * Math.PI;
  const pt = (i: number, v: number) => ({ x: cx + (R0 + v * (R - R0)) * Math.cos(ang(i)), y: cy + (R0 + v * (R - R0)) * Math.sin(ang(i)) });
  const poly = (vs: number[]) => vs.map((v, i) => pt(i, v)).map((p) => `${n(p.x)},${n(p.y)}`).join(' ');
  const colors = radarColors(c);
  const out: string[] = [];
  for (const v of [0, 0.5, 1]) out.push(`<polygon points="${poly(c.axes.map(() => v))}" fill="none" stroke="#${RULE}" stroke-width="${v === 1 ? 0.9 : 0.6}"${v === 0.5 ? ' stroke-dasharray="3 3"' : ''}/>`);
  c.axes.forEach((a, i) => {
    const p0 = pt(i, 0), p1 = pt(i, 1), lab = pt(i, 1.1), cos = Math.cos(ang(i));
    out.push(`<line x1="${n(p0.x)}" y1="${n(p0.y)}" x2="${n(p1.x)}" y2="${n(p1.y)}" stroke="#${RULE}" stroke-width="0.6"/>`);
    out.push(svgText(lab.x, lab.y, clip(a, 28), { anchor: cos > 0.2 ? 'start' : cos < -0.2 ? 'end' : 'middle', color: INK }));
  });
  // you last, on top
  c.series.map((x, k) => ({ x, k })).reverse().forEach(({ x, k }) => {
    const vs = x.values.map((v) => v ?? 0);
    const dash = x.role === 'average' ? ' stroke-dasharray="4 3"' : '';
    out.push(`<polygon points="${poly(vs)}" fill="#${colors[k]}" fill-opacity="${x.role === 'you' ? 0.14 : 0.06}" stroke="#${colors[k]}" stroke-width="${x.role === 'you' ? 2.25 : 1.5}" stroke-linejoin="round"${dash}/>`);
    vs.forEach((v, i) => {
      const p = pt(i, v);
      out.push(x.values[i] == null
        ? `<circle cx="${n(p.x)}" cy="${n(p.y)}" r="2.2" fill="#FFFFFF" stroke="#${colors[k]}" stroke-width="1"/>`
        : `<circle cx="${n(p.x)}" cy="${n(p.y)}" r="2.2" fill="#${colors[k]}"/>`);
    });
  });
  out.push(legend(c.series.map((x, k) => ({ label: clip(x.label, 30), color: colors[k], dash: x.role === 'average' })), wp / 2, hp - 8));
  return out.join('');
}

// ---------------------------------------------------------------- the surface

class HtmlSurface implements Surface {
  readonly pages: string[] = [];
  private bg = '#FFFFFF';
  private items: string[] = [];

  private flush(): void {
    if (this.items.length) this.pages.push(`<section class="s" style="background:${this.bg}">${this.items.join('')}</section>`);
    this.items = [];
  }
  done(): string[] { this.flush(); return this.pages; }

  slide(background?: { color: string; gradient?: Gradient }): void {
    this.flush();
    this.bg = background?.gradient ? cssGradient(background.gradient) : `#${background?.color ?? 'FFFFFF'}`;
    this.items = [''];
  }

  text(b: Box, content: string | Run[], o: TextOpts): void {
    const body = typeof content === 'string' ? rich(content)
      : content.map((r) => `<span style="${r.color ? `color:#${r.color};` : ''}${r.bold != null ? `font-weight:${r.bold ? 700 : 400}` : ''}">${rich(r.text)}</span>`).join('');
    this.items.push(`<div class="t" style="${box(b)};font-size:${o.size}pt;color:#${o.color};font-weight:${o.bold ? 700 : 400};text-align:${o.align ?? 'left'};justify-content:${justify(o.valign ?? 'middle')}"><div>${body}</div></div>`);
  }

  bullets(b: Box, items: string[], o: TextOpts & { indent: number; space: number }): void {
    if (!items.length) return;
    const ps = items.map((t, i) => `<div class="p" style="padding-left:${o.indent}pt;${i < items.length - 1 ? `margin-bottom:${o.space}pt` : ''}"><span class="bu">•</span>${rich(t)}</div>`).join('');
    this.items.push(`<div class="t" style="${box(b)};font-size:${o.size}pt;color:#${o.color};justify-content:${justify(o.valign ?? 'top')}"><div>${ps}</div></div>`);
  }

  shape(b: Box, o: ShapeOpts): void {
    const sh = o.shadow;
    const shadow = sh ? `;box-shadow:${n(Math.cos((sh.angle * Math.PI) / 180) * sh.offset)}pt ${n(Math.sin((sh.angle * Math.PI) / 180) * sh.offset)}pt ${sh.blur}pt rgba(${parseInt(sh.color.slice(0, 2), 16)},${parseInt(sh.color.slice(2, 4), 16)},${parseInt(sh.color.slice(4, 6), 16)},${sh.opacity})` : '';
    const radius = o.ellipse ? '50%' : o.radius ? `${o.radius}in` : '0';
    this.items.push(`<div class="r" style="${box(b)};background:${o.transparent ? 'transparent' : `#${o.fill}`};border-radius:${radius}${o.line ? `;border:${o.lineWidth ?? 0.75}pt solid #${o.line}` : ''}${shadow}"></div>`);
  }

  image(b: Box, img: SlideImage, o: { radius?: number; alt: string }): void {
    const c = coverCrop(img, b);
    this.items.push(`<div class="r" style="${box(b)};overflow:hidden;border-radius:${o.radius ?? 0}in"><img alt="${esc(o.alt)}" src="${img.data}" style="position:absolute;left:${n(-c.x)}in;top:0;width:${n(c.w)}in;height:${n(c.h)}in"></div>`);
  }

  chart(b: Box, c: SummaryChart, tz: string): void {
    const wp = b.w * 72, hp = b.h * 72;
    const svg = c.kind === 'line' ? lineSvg(c, tz, wp, hp) : c.kind === 'bars' ? barSvg(c, wp, hp) : c.kind === 'radar' ? radarSvg(c, wp, hp) : ''; // a matrix is drawn by slides.ts
    this.items.push(`<svg class="c" style="${box(b)}" viewBox="0 0 ${n(wp)} ${n(hp)}">${svg}</svg>`);
  }
}

/** The slides as one HTML document (13.333 × 7.5 in pages), with Carlito embedded when `fonts` are given. */
export function deckHtml(d: DeckInput, fonts?: DeckFonts | null): string {
  const s = new HtmlSurface();
  drawDeck(s, d);
  const pages = s.done();
  const face = (src: string, weight: number) => `@font-face{font-family:Carlito;src:url(${src}) format("woff2");font-weight:${weight};font-style:normal}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(`${d.summaryName}: ${d.projectName}`)}</title><style>
${fonts ? face(fonts.regular, 400) + face(fonts.bold, 700) : ''}
@page{size:${W}in ${H}in;margin:0}
html,body{margin:0;padding:0}
body{font-family:Carlito,Calibri,"Helvetica Neue",Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact;font-kerning:normal}
.s{position:relative;width:${W}in;height:${H}in;overflow:hidden;break-after:page}
.s:last-child{break-after:auto}
.t{position:absolute;box-sizing:border-box;padding:.05in .1in;display:flex;flex-direction:column;line-height:1.2;white-space:pre-wrap;overflow-wrap:break-word}
.t>div{min-width:0}
.p{position:relative}.bu{position:absolute;left:0}
.r{position:absolute;box-sizing:border-box}
.c{position:absolute;overflow:visible;font-family:inherit}
.tri{width:.6em;height:.6em;fill:currentColor;vertical-align:.04em}
@media screen{body{background:#6b6b78}.s{margin:.25in auto;box-shadow:0 6px 24px rgba(0,0,0,.35)}}
</style></head><body>${pages.join('\n')}</body></html>`;
}
