import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { buildDeck } from '../src/lib/summaries/pptx';
import { sampleReport } from './fixtures/summaryReport';

describe('buildDeck', () => {
  it('writes a deck with native charts and the numbers', async () => {
    const buf = await buildDeck({ projectName: 'Acme', summaryName: 'Weekly summary', report: sampleReport() });
    const zip = await JSZip.loadAsync(buf);
    const slides = Object.keys(zip.files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f));
    // title, highlights, SEO (2 charts), SEO continued (1 chart), Google Ads (not connected)
    expect(slides).toHaveLength(5);
    const charts = Object.keys(zip.files).filter((f) => /^ppt\/charts\/chart\d+\.xml$/.test(f));
    expect(charts).toHaveLength(3);
    const text = (await Promise.all(slides.map((s) => zip.file(s)!.async('string')))).join('\n');
    expect(text).toContain('Weekly summary');
    expect(text).toContain('7–13 Dec 2026, compared with 30 Nov – 6 Dec 2026');
    expect(text).toContain('1,830');
    expect(text).toContain('▲ +18%');
    expect(text).toContain('Google Ads isn’t connected.');
    expect(text).toContain('Top search queries (clicks)');
    const chartXml = (await Promise.all(charts.map((c) => zip.file(c)!.async('string')))).join('\n');
    expect(chartXml).toContain('analytics &amp; tracking');
    expect(chartXml).toContain('prstDash val="dash"'); // the previous period, dashed
    expect(chartXml).toContain('dispBlanksAs val="gap"');
  });
});
