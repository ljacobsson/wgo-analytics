// Pure code, copied verbatim to dashboard/src/lib/summaries/pptx.ts (only the contract import differs): keep them the same.
import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';
import type { SummaryBarChart, SummaryChart, SummaryLineChart, SummaryRadarChart, SummaryUnit } from '../../api/contract';
import { ACCENT, clip, coverCrop, drawDeck, INK, MUTED, PREVIOUS, radarColors, RULE, type Box, type DeckInput, type Gradient, type Run, type ShapeOpts, type SlideImage, type Surface, type TextOpts } from './slides';

/**
 * The deck as a PowerPoint with native charts (editable in PowerPoint, Keynote and Google Slides), drawn from the
 * layout in slides.ts. Two things pptxgenjs can't write are patched into the file afterwards: the cover's gradient
 * background and rounded image corners (the phone's screen), both as plain DrawingML, so they stay editable too.
 */

export type { DeckInput } from './slides';

const FONT = 'Calibri';
const FORMAT: Record<SummaryUnit, string> = { count: '#,##0', percent: '0%', ms: '#,##0', score: '0', money: '#,##0', position: '0.0', number: '0.00' };
/** Marks an image whose corners are rounded after writing: its name carries the radius as a roundRect adjustment. */
const ROUND = 'wgo-round-';

function dayLabel(iso: string, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short' }).format(new Date(iso));
}

function lineChart(pptx: PptxGenJS, slide: PptxGenJS.Slide, c: SummaryLineChart, tz: string, b: Box): void {
  const labels = c.t.map((t) => dayLabel(t, tz));
  const values = (s: SummaryLineChart['series'][number]) => s.values.map((v) => (v == null ? (null as unknown as number) : v)); // null: a gap
  const common = {
    ...b, fontFace: FONT,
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

function barChart(pptx: PptxGenJS, slide: PptxGenJS.Slide, c: SummaryBarChart, b: Box): void {
  const rows = c.rows.slice(0, 8);
  const labels = rows.map((r) => clip(r.label, 42));
  const hasPrev = rows.some((r) => r.previous != null);
  const data = [{ name: 'This period', labels, values: rows.map((r) => r.value) }];
  if (hasPrev) data.push({ name: 'Previous period', labels, values: rows.map((r) => r.previous ?? 0) });
  slide.addChart(pptx.ChartType.bar, data, {
    ...b, fontFace: FONT, barDir: 'bar', barGrouping: 'clustered', barGapWidthPct: 60,
    catAxisOrientation: 'maxMin' as 'minMax', // biggest on top: written as given, though the types only list minMax
    chartColors: hasPrev ? [ACCENT, PREVIOUS] : [ACCENT],
    catAxisLabelFontSize: 9, valAxisLabelFontSize: 9, catAxisLabelColor: INK, valAxisLabelColor: MUTED,
    valAxisLabelFormatCode: FORMAT[c.unit], valGridLine: { color: RULE, size: 0.5 }, catAxisLineColor: RULE, valAxisLineShow: false,
    showValue: !hasPrev, dataLabelFormatCode: FORMAT[c.unit], dataLabelFontSize: 9, dataLabelColor: MUTED, dataLabelPosition: 'outEnd',
    showLegend: hasPrev, legendPos: 'b', legendFontSize: 9, legendColor: MUTED,
  });
}

/** A native radar chart: 0 doesn't, 0.5 partly, 1 covers it (can't tell is drawn as doesn't: a radar has no gaps). */
function radarChart(pptx: PptxGenJS, slide: PptxGenJS.Slide, c: SummaryRadarChart, b: Box): void {
  if (c.axes.length < 3) return;
  const labels = c.axes.map((a) => clip(a, 28));
  slide.addChart(pptx.ChartType.radar, c.series.map((x) => ({ name: x.label, labels, values: x.values.map((v) => v ?? 0) })), {
    ...b, fontFace: FONT, radarStyle: 'marker', chartColors: radarColors(c), lineSize: 2, lineDataSymbolSize: 5,
    valAxisMinVal: 0, valAxisMaxVal: 1, valAxisMajorUnit: 0.5, valAxisHidden: true, valGridLine: { color: RULE, size: 0.5 },
    catAxisLabelFontSize: 9, catAxisLabelColor: INK,
    showLegend: true, legendPos: 'b', legendFontSize: 9, legendColor: MUTED,
  });
}

const gradFill = (g: Gradient) =>
  `<a:gradFill rotWithShape="1"><a:gsLst>${g.stops.map((s) => `<a:gs pos="${Math.round(s.pos * 100000)}"><a:srgbClr val="${s.color}"/></a:gs>`).join('')}</a:gsLst><a:lin ang="${Math.round(g.angle * 60000)}" scaled="0"/></a:gradFill>`;

class PptxSurface implements Surface {
  private current: PptxGenJS.Slide | null = null;
  /** slide number (1-based) → its gradient background */
  readonly gradients = new Map<number, Gradient>();
  private count = 0;
  constructor(private readonly pptx: PptxGenJS) {}

  private get s(): PptxGenJS.Slide { return this.current!; }

  slide(background?: { color: string; gradient?: Gradient }): void {
    this.current = this.pptx.addSlide();
    this.count++;
    if (background) this.current.background = { color: background.color };
    if (background?.gradient) this.gradients.set(this.count, background.gradient);
  }

  text(b: Box, content: string | Run[], o: TextOpts): void {
    const body = typeof content === 'string' ? content : content.map((r) => ({ text: r.text, options: { ...(r.color ? { color: r.color } : {}), ...(r.bold != null ? { bold: r.bold } : {}) } }));
    this.s.addText(body, { ...b, fontFace: FONT, fontSize: o.size, color: o.color, bold: o.bold, align: o.align, valign: o.valign ?? 'middle' });
  }

  bullets(b: Box, items: string[], o: TextOpts & { indent: number; space: number }): void {
    if (!items.length) return;
    this.s.addText(items.map((t, i) => ({ text: t, options: { bullet: { indent: o.indent }, breakLine: i < items.length - 1, paraSpaceAfter: o.space } })), {
      ...b, fontFace: FONT, fontSize: o.size, color: o.color, valign: o.valign ?? 'top',
    });
  }

  shape(b: Box, o: ShapeOpts): void {
    const type = o.ellipse ? this.pptx.ShapeType.ellipse : o.radius ? this.pptx.ShapeType.roundRect : this.pptx.ShapeType.rect;
    this.s.addShape(type, {
      ...b, fill: o.transparent ? { color: 'FFFFFF', transparency: 100 } : { color: o.fill },
      line: o.line ? { color: o.line, width: o.lineWidth ?? 0.75 } : { type: 'none' },
      ...(o.radius && !o.ellipse ? { rectRadius: o.radius } : {}),
      ...(o.shadow ? { shadow: { type: 'outer', blur: o.shadow.blur, offset: o.shadow.offset, angle: o.shadow.angle, color: o.shadow.color, opacity: o.shadow.opacity } } : {}),
    });
  }

  image(b: Box, img: SlideImage, o: { radius?: number; alt: string }): void {
    const c = coverCrop(img, b);
    const adj = o.radius ? Math.round((o.radius / Math.min(b.w, b.h)) * 100000) : 0;
    this.s.addImage({
      data: img.data, x: b.x, y: b.y, w: c.w, h: c.h, altText: o.alt,
      sizing: { type: 'crop', x: c.x, y: 0, w: b.w, h: b.h },
      ...(adj ? { objectName: `${ROUND}${adj}` } : {}),
    });
  }

  chart(b: Box, c: SummaryChart, tz: string): void {
    if (c.kind === 'line') lineChart(this.pptx, this.s, c, tz, b);
    else if (c.kind === 'bars') barChart(this.pptx, this.s, c, b);
    else if (c.kind === 'radar') radarChart(this.pptx, this.s, c, b);
    // a matrix is drawn by slides.ts, from shapes and text
  }
}

/** The .pptx file. Pure code (pptxgenjs and JSZip, in Node or a browser): copied verbatim to the dashboard for mock mode. */
export async function buildDeck(d: DeckInput): Promise<Uint8Array> {
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.title = `${d.summaryName}: ${d.projectName}`;
  pptx.company = d.projectName;
  pptx.author = 'WGO';
  const surface = new PptxSurface(pptx);
  drawDeck(surface, d);
  const written = (await pptx.write({ outputType: 'arraybuffer' })) as ArrayBuffer;

  const zip = await JSZip.loadAsync(written);
  let patched = false;
  for (const f of Object.keys(zip.files).filter((x) => /^ppt\/slides\/slide\d+\.xml$/.test(x))) {
    const n = Number(/slide(\d+)\.xml$/.exec(f)![1]);
    const xml = await zip.file(f)!.async('string');
    const g = surface.gradients.get(n);
    let out = g ? xml.replace(/<p:bg>[\s\S]*?<\/p:bg>/, `<p:bg><p:bgPr>${gradFill(g)}<a:effectLst/></p:bgPr></p:bg>`) : xml;
    out = out.replace(new RegExp(`name="${ROUND}(\\d+)"([\\s\\S]*?)<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`, 'g'),
      (_m, adj: string, between: string) => `name="Screen"${between}<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val ${adj}"/></a:avLst></a:prstGeom>`);
    if (out !== xml) { zip.file(f, out); patched = true; }
  }
  if (!patched) return new Uint8Array(written);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
}
