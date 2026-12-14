import { describe, expect, it } from 'vitest';
import { dimensions, MAX_SVG, sniff, svgText, vetImage, vetSvg, withBrand } from '../src/lib/outreachImages';

const ok = (t: string) => !/https?:\/\/|Rivalco/i.test(t);

describe('outreach images: what the model asks for', () => {
  it('keeps a card with a headline, a screenshot with a focus, and drops the rest', () => {
    expect(vetImage({ kind: 'card', headline: '  Light for   long evenings ', subline: 'Warm, dimmable', alt: 'A card' }, ok, 'Angle'))
      .toEqual({ kind: 'card', headline: 'Light for long evenings', subline: 'Warm, dimmable', focus: '', alt: 'A card' });
    expect(vetImage({ kind: 'screenshot', focus: 'Reading lamps', headline: 'ignored' }, ok, 'The angle'))
      .toEqual({ kind: 'screenshot', headline: '', subline: '', focus: 'Reading lamps', alt: 'The angle' }); // alt falls back to the angle
    expect(vetImage({ kind: 'none' }, ok, 'a')).toBeNull();
    expect(vetImage(undefined, ok, 'a')).toBeNull();
    expect(vetImage({ kind: 'card', headline: 'ab' }, ok, 'a')).toBeNull(); // too short
    expect(vetImage({ kind: 'card', headline: 'Better than Rivalco' }, ok, 'a')).toBeNull(); // a competitor
    expect(vetImage({ kind: 'card', headline: 'See https://x.test' }, ok, 'a')).toBeNull(); // a link
    expect(vetImage({ kind: 'card', headline: 'x'.repeat(200) }, ok, 'a')!.headline).toHaveLength(70);
  });

  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 675"><defs><marker id="a"><path d="M0 0L10 5z"/></marker></defs>'
    + '<rect x="10" y="10" width="100" height="80" style="fill: var(--accent)"/><line x1="0" y1="0" x2="9" y2="9" marker-end="url(#a)"/>'
    + '<text class="heading" font-size="40">Ask &amp; play</text></svg>';

  it('keeps a drawing whose SVG is plain shapes and text, or one asked for in words', () => {
    expect(vetImage({ kind: 'drawing', svg: ` ${SVG} `, alt: 'Three steps', headline: 'ignored' }, ok, 'a'))
      .toEqual({ kind: 'drawing', headline: '', subline: '', focus: '', alt: 'Three steps', svg: SVG, ask: '' });
    expect(vetImage({ kind: 'drawing', ask: 'Claude writing a quiz that a family plays on the TV' }, ok, 'a'))
      .toMatchObject({ kind: 'drawing', svg: '', ask: 'Claude writing a quiz that a family plays on the TV' });
    expect(vetImage({ kind: 'drawing' }, ok, 'a')).toBeNull(); // nothing to draw
    expect(vetImage({ kind: 'drawing', svg: SVG.replace('Ask &amp; play', 'Better than Rivalco') }, ok, 'a')).toBeNull(); // its text follows the post rules
    expect(svgText(SVG)).toBe('Ask & play');
  });

  it('refuses SVG that could run code, load anything or isn’t one drawing', () => {
    const inside = (x: string) => SVG.replace('</svg>', `${x}</svg>`);
    for (const bad of [
      inside('<script>alert(1)</script>'), inside('<rect onload="alert(1)"/>'), inside('<foreignObject><div>x</div></foreignObject>'),
      inside('<image href="https://evil.test/a.png"/>'), inside('<style>@import url(https://evil.test/a.css)</style>'), inside('<use href="#a"/>'),
      inside('<rect style="fill: url(https://evil.test/p)"/>'), inside('<a href="javascript:alert(1)"><rect/></a>'), inside('<animate attributeName="x"/>'),
      inside('<text>visit https://evil.test</text>'), `<!DOCTYPE svg [<!ENTITY x "y">]>${SVG}`, `<div>${SVG}</div>`, `${SVG}<svg></svg>x`,
      SVG.replace('</svg>', `<!-- ${'x'.repeat(MAX_SVG)} --></svg>`), '', 42,
    ]) expect(vetSvg(bad), String(bad).slice(-60)).toBeNull();
    expect(vetSvg(SVG)).toBe(SVG);
  });
});

describe('outreach images: uploads', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 4, 0xb0, 0, 0, 2, 0x76]);
  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00]);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x02, 0xa3, 0x04, 0xb0, 3, 0, 0]);
  const webp = new Uint8Array([...'RIFF'].map((c) => c.charCodeAt(0)).concat([0, 0, 0, 0], [...'WEBP'].map((c) => c.charCodeAt(0))));
  it('tells the kind by the first bytes', () => {
    expect([sniff(png), sniff(gif), sniff(jpeg), sniff(webp), sniff(new Uint8Array([60, 115, 118, 103]))]).toEqual(['image/png', 'image/gif', 'image/jpeg', 'image/webp', null]);
  });
  it('reads PNG, GIF and JPEG dimensions', () => {
    expect(dimensions(png, 'image/png')).toEqual({ width: 1200, height: 630 });
    expect(dimensions(gif, 'image/gif')).toEqual({ width: 320, height: 240 });
    expect(dimensions(jpeg, 'image/jpeg')).toEqual({ width: 1200, height: 675 });
    expect(dimensions(new Uint8Array([0xff, 0xd8]), 'image/jpeg')).toBeNull();
  });
});

describe('outreach images: the brand book', () => {
  const site = { headingFont: 'Georgia, serif', headingWeight: 700, bodyFont: 'system-ui', bg: [255, 255, 255], text: [20, 20, 20], accent: [37, 99, 235], siteName: 'Acme' };
  it('puts the company context’s colours and fonts over what the page uses, the page’s fonts as the fallback', () => {
    expect(withBrand(site, { accent: '#0f62fe', bg: '#fafafa', text: '#111', headingFont: 'Söhne', bodyFont: 'Inter' })).toEqual({
      ...site, accent: [15, 98, 254], bg: [250, 250, 250], text: [17, 17, 17], headingFont: '"Söhne", Georgia, serif', bodyFont: '"Inter", system-ui',
    });
  });
  it('ignores what isn’t a colour or a font name, and works without a brand book', () => {
    expect(withBrand(site, { accent: 'red', headingFont: 'x; } body { display: none' })).toEqual(site);
    expect(withBrand(site, null)).toBe(site);
  });
});
