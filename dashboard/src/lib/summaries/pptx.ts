// Pure code, copied verbatim to dashboard/src/lib/summaries/pptx.ts (only the contract import differs): keep them the same.
import PptxGenJS from 'pptxgenjs';
import type { SummaryBarChart, SummaryChart, SummaryKpi, SummaryLineChart, SummaryReport, SummarySection, SummaryUnit } from '../../api/contract';
import { arrow, formatChange, formatValue } from './format';
import { periodLabel } from './window';

/**
 * A run as a PowerPoint deck with native charts (editable in PowerPoint, Keynote and Google Slides): a title slide,
 * the highlights with the headline KPIs, then one slide per section (its KPI tiles, up to two charts and its bullets;
 * further charts continue on another slide). 16:9, light, the dashboard's accent for this period and grey (dashed in
 * line charts) for the previous one; ▲/▼ always come with the signed change, so the colour is never the only cue.
 */

const W = 13.333, H = 7.5, M = 0.55; // slide size and margin (inches)
const INK = '1A1A1A', MUTED = '5F6368', FAINT = '8C8C8C', RULE = 'E3E3E8', TILE = 'F5F5F8';
const ACCENT = '6250D6', PREVIOUS = '8C8C8C';
const GOOD = '047857', BAD = 'C62828';
const FONT = 'Calibri';
const MAX_TILES_PER_ROW = 5;
const CHARTS_PER_SLIDE = 2;

export interface DeckInput { projectName: string; summaryName: string; report: SummaryReport }

const FORMAT: Record<SummaryUnit, string> = { count: '#,##0', percent: '0%', ms: '#,##0', score: '0', money: '#,##0', position: '0.0', number: '0.00' };
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function footer(slide: PptxGenJS.Slide, d: DeckInput): void {
  slide.addText(`${d.projectName} · ${d.summaryName} · ${periodLabel(d.report.period, d.report.tz)}`, {
    x: M, y: H - 0.45, w: W - 2 * M - 1, h: 0.3, fontFace: FONT, fontSize: 9, color: FAINT,
  });
}

function heading(slide: PptxGenJS.Slide, title: string, note: string | null): void {
  slide.addText(title, { x: M, y: 0.35, w: W - 2 * M, h: 0.6, fontFace: FONT, fontSize: 26, bold: true, color: INK });
  if (note) slide.addText(note, { x: M, y: 0.92, w: W - 2 * M, h: 0.35, fontFace: FONT, fontSize: 11, color: MUTED });
}

function verdictColor(k: SummaryKpi): string {
  return k.verdict === 'good' ? GOOD : k.verdict === 'bad' ? BAD : MUTED;
}

function kpiTile(pptx: PptxGenJS, slide: PptxGenJS.Slide, k: SummaryKpi, x: number, y: number, w: number, h: number): void {
  slide.addShape(pptx.ShapeType.roundRect, { x, y, w, h, fill: { color: TILE }, line: { color: RULE, width: 0.75 }, rectRadius: 0.08 });
  const pad = 0.18;
  slide.addText(clip(k.label, 40), { x: x + pad, y: y + 0.12, w: w - 2 * pad, h: 0.3, fontFace: FONT, fontSize: 11, color: MUTED });
  slide.addText(formatValue(k.value, k.unit, k.currency), { x: x + pad, y: y + 0.42, w: w - 2 * pad, h: 0.55, fontFace: FONT, fontSize: w < 2.2 ? 20 : 24, bold: true, color: INK });
  const change = formatChange(k);
  const line: PptxGenJS.TextProps[] = change
    ? [
      { text: `${arrow(k.trend)} ${change}`, options: { color: verdictColor(k), bold: true } },
      { text: `  vs ${formatValue(k.previous, k.unit, k.currency)}`, options: { color: FAINT } },
    ]
    : [{ text: k.value == null ? 'No data' : 'No comparison', options: { color: FAINT } }];
  slide.addText(line, { x: x + pad, y: y + h - 0.45, w: w - 2 * pad, h: 0.3, fontFace: FONT, fontSize: 10.5 });
}

function kpiRows(pptx: PptxGenJS, slide: PptxGenJS.Slide, kpis: SummaryKpi[], x: number, y: number, w: number): number {
  if (!kpis.length) return y;
  const perRow = Math.min(MAX_TILES_PER_ROW, kpis.length);
  const gap = 0.2, h = 1.35;
  const tw = (w - gap * (perRow - 1)) / perRow;
  kpis.forEach((k, i) => {
    const row = Math.floor(i / perRow), col = i % perRow;
    kpiTile(pptx, slide, k, x + col * (tw + gap), y + row * (h + gap), tw, h);
  });
  return y + Math.ceil(kpis.length / perRow) * (h + gap);
}

function dayLabel(iso: string, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short' }).format(new Date(iso));
}

function lineChart(pptx: PptxGenJS, slide: PptxGenJS.Slide, c: SummaryLineChart, tz: string, x: number, y: number, w: number, h: number): void {
  const labels = c.t.map((t) => dayLabel(t, tz));
  const values = (s: SummaryLineChart['series'][number]) => s.values.map((v) => (v == null ? (null as unknown as number) : v)); // null: a gap
  const common = {
    x, y, w, h, fontFace: FONT,
    catAxisLabelFontSize: 9, valAxisLabelFontSize: 9, catAxisLabelColor: MUTED, valAxisLabelColor: MUTED,
    valAxisLabelFormatCode: FORMAT[c.unit], valGridLine: { color: RULE, size: 0.5 }, catGridLine: { style: 'none' as const },
    catAxisLineColor: RULE, valAxisLineShow: false, displayBlanksAs: 'gap',
    catAxisLabelFrequency: String(Math.max(1, Math.ceil(labels.length / 10))),
    showLegend: c.series.length > 1, legendPos: 'b' as const, legendFontSize: 9, legendColor: MUTED,
  };
  const cur = c.series.find((s) => !s.previous);
  const prev = c.series.find((s) => s.previous);
  if (!cur) return;
  const types: PptxGenJS.IChartMulti[] = [];
  if (prev) {
    types.push({ type: pptx.ChartType.line, data: [{ name: prev.label, labels, values: values(prev) }], options: { chartColors: [PREVIOUS], lineSize: 1.5, lineDash: 'dash', lineDataSymbol: 'none' } });
  }
  types.push({ type: pptx.ChartType.line, data: [{ name: cur.label, labels, values: values(cur) }], options: { chartColors: [ACCENT], lineSize: 2.25, lineDataSymbol: 'none' } });
  // multi-type charts take their options in place of the data (pptxgenjs's addChart)
  slide.addChart(types, common as unknown as unknown[]);
}

function barChart(pptx: PptxGenJS, slide: PptxGenJS.Slide, c: SummaryBarChart, x: number, y: number, w: number, h: number): void {
  const rows = c.rows.slice(0, 8);
  const labels = rows.map((r) => clip(r.label, 42));
  const hasPrev = rows.some((r) => r.previous != null);
  const data = [{ name: 'This period', labels, values: rows.map((r) => r.value) }];
  if (hasPrev) data.push({ name: 'Previous period', labels, values: rows.map((r) => r.previous ?? 0) });
  slide.addChart(pptx.ChartType.bar, data, {
    x, y, w, h, fontFace: FONT, barDir: 'bar', barGrouping: 'clustered', barGapWidthPct: 60,
    catAxisOrientation: 'maxMin' as 'minMax', // biggest on top: written as given, though the types only list minMax
    chartColors: hasPrev ? [ACCENT, PREVIOUS] : [ACCENT],
    catAxisLabelFontSize: 9, valAxisLabelFontSize: 9, catAxisLabelColor: INK, valAxisLabelColor: MUTED,
    valAxisLabelFormatCode: FORMAT[c.unit], valGridLine: { color: RULE, size: 0.5 }, catAxisLineColor: RULE, valAxisLineShow: false,
    showValue: !hasPrev, dataLabelFormatCode: FORMAT[c.unit], dataLabelFontSize: 9, dataLabelColor: MUTED, dataLabelPosition: 'outEnd',
    showLegend: hasPrev, legendPos: 'b', legendFontSize: 9, legendColor: MUTED,
  });
}

function chart(pptx: PptxGenJS, slide: PptxGenJS.Slide, c: SummaryChart, tz: string, x: number, y: number, w: number, h: number): void {
  slide.addText(c.title, { x, y, w, h: 0.32, fontFace: FONT, fontSize: 12, bold: true, color: INK });
  if (c.kind === 'line') lineChart(pptx, slide, c, tz, x, y + 0.34, w, h - 0.34);
  else barChart(pptx, slide, c, x, y + 0.34, w, h - 0.34);
}

function bullets(slide: PptxGenJS.Slide, items: string[], x: number, y: number, w: number, h: number, size = 13): void {
  if (!items.length) return;
  slide.addText(items.map((t, i) => ({ text: t, options: { bullet: { indent: 14 }, breakLine: i < items.length - 1, paraSpaceAfter: 8 } })), {
    x, y, w, h, fontFace: FONT, fontSize: size, color: INK, valign: 'top',
  });
}

function sectionSlides(pptx: PptxGenJS, d: DeckInput, s: SummarySection): void {
  const tz = d.report.tz;
  if (s.status !== 'ok') {
    const slide = pptx.addSlide();
    heading(slide, s.title, null);
    slide.addText(s.note ?? 'No data for this period.', { x: M, y: 1.4, w: W - 2 * M, h: 0.6, fontFace: FONT, fontSize: 14, color: MUTED });
    footer(slide, d);
    return;
  }
  const groups: SummaryChart[][] = [];
  for (let i = 0; i < s.charts.length; i += CHARTS_PER_SLIDE) groups.push(s.charts.slice(i, i + CHARTS_PER_SLIDE));
  if (!groups.length) groups.push([]);
  groups.forEach((charts, gi) => {
    const slide = pptx.addSlide();
    heading(slide, gi ? `${s.title} (continued)` : s.title, gi ? null : s.note);
    let top = 1.4;
    if (!gi) top = kpiRows(pptx, slide, s.kpis, M, top, W - 2 * M) + 0.05;
    const bottom = H - 0.6;
    const side = !gi && s.bullets.length ? 3.9 : 0;
    const area = W - 2 * M - (side ? side + 0.35 : 0);
    if (side) {
      slide.addText('What changed', { x: W - M - side, y: top, w: side, h: 0.32, fontFace: FONT, fontSize: 12, bold: true, color: INK });
      bullets(slide, s.bullets.map((b) => b.text), W - M - side, top + 0.38, side, bottom - top - 0.38, 12);
    }
    if (charts.length && bottom - top > 1.4) {
      const gap = 0.35, cw = (area - gap * (charts.length - 1)) / charts.length;
      charts.forEach((c, i) => chart(pptx, slide, c, tz, M + i * (cw + gap), top, cw, bottom - top));
    }
    footer(slide, d);
  });
}

/** The .pptx file. Pure code (pptxgenjs in Node or a browser): copied verbatim to the dashboard for mock mode. */
export async function buildDeck(d: DeckInput): Promise<Uint8Array> {
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.title = `${d.summaryName}: ${d.projectName}`;
  pptx.company = d.projectName;
  pptx.author = 'WGO';
  const r = d.report;

  // title
  const title = pptx.addSlide();
  title.addText(d.projectName, { x: M, y: 2.2, w: W - 2 * M, h: 0.45, fontFace: FONT, fontSize: 16, color: MUTED });
  title.addText(d.summaryName, { x: M, y: 2.65, w: W - 2 * M, h: 1, fontFace: FONT, fontSize: 40, bold: true, color: INK });
  title.addShape(pptx.ShapeType.rect, { x: M, y: 3.75, w: 0.9, h: 0.06, fill: { color: ACCENT }, line: { color: ACCENT, width: 0 } });
  title.addText(`${periodLabel(r.period, r.tz)}, compared with ${periodLabel(r.previous, r.tz)}`, { x: M, y: 3.95, w: W - 2 * M, h: 0.45, fontFace: FONT, fontSize: 16, color: INK });
  title.addText(`Generated ${new Intl.DateTimeFormat('en-GB', { timeZone: r.tz, dateStyle: 'long' }).format(new Date(r.generatedAt))} by WGO`, {
    x: M, y: H - 0.9, w: W - 2 * M, h: 0.35, fontFace: FONT, fontSize: 11, color: FAINT,
  });

  // highlights and headline KPIs
  const ok = r.sections.filter((s) => s.status === 'ok');
  const headline = ok.flatMap((s) => s.kpis.filter((k) => k.value != null).slice(0, 2)).slice(0, 6);
  if (r.highlights.length || headline.length) {
    const slide = pptx.addSlide();
    heading(slide, 'Highlights', null);
    const side = r.highlights.length ? 5.2 : 0;
    if (side) bullets(slide, r.highlights.map((h) => h.text), M, 1.35, side, H - 2.1, 15);
    const gx = side ? M + side + 0.4 : M, gw = W - M - gx;
    const cols = headline.length > 4 || !side ? 3 : 2, gap = 0.2, th = 1.45;
    const tw = (gw - gap * (cols - 1)) / cols;
    headline.forEach((k, i) => kpiTile(pptx, slide, k, gx + (i % cols) * (tw + gap), 1.4 + Math.floor(i / cols) * (th + gap), tw, th));
    footer(slide, d);
  }

  for (const s of r.sections) sectionSlides(pptx, d, s);
  return new Uint8Array((await pptx.write({ outputType: 'arraybuffer' })) as ArrayBuffer);
}
