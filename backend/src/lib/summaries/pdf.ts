import { launchBrowser } from '../screenshot';

/**
 * The deck as a PDF: our own HTML (html.ts) printed by headless Chromium, the same way demo/publish.ts renders its
 * share card. JavaScript is off and every request but data: URLs is aborted (the fonts and screenshots are inlined),
 * with a proxy that goes nowhere behind that, so nothing in a report can make the browser fetch anything.
 */
export async function renderPdf(html: string): Promise<Uint8Array> {
  const { browser } = await launchBrowser({ width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false, isLandscape: true }, { args: ['--proxy-server=127.0.0.1:9', '--proxy-bypass-list=<-loopback>'] });
  try {
    // the subset of puppeteer's Page this needs (lib/screenshot.ts types only what the crawlers use)
    const page = (await browser.newPage()) as unknown as {
      setJavaScriptEnabled(on: boolean): Promise<void>;
      setRequestInterception(on: boolean): Promise<void>;
      on(event: 'request', fn: (r: { url(): string; continue(): Promise<void>; abort(): Promise<void> }) => void): void;
      setContent(html: string, opts: { waitUntil: string; timeout: number }): Promise<void>;
      pdf(opts: { width: string; height: string; printBackground: boolean; preferCSSPageSize: boolean }): Promise<Uint8Array>;
    };
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', (r) => void (r.url().startsWith('data:') ? r.continue() : r.abort()).catch(() => undefined));
    await page.setContent(html, { waitUntil: 'load', timeout: 30_000 });
    return await page.pdf({ width: '13.333in', height: '7.5in', printBackground: true, preferCSSPageSize: true });
  } finally {
    await browser.close().catch(() => undefined);
  }
}
