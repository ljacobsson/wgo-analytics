/** Reports a demo funnel step to WGO's own tracker when the page has one; does nothing otherwise. */
export function demoTrack(name: string, props?: Record<string, unknown>): void {
  try {
    (window as unknown as { WGO?: { track?: (n: string, p?: object) => void } }).WGO?.track?.(name, props);
  } catch { /* analytics must never break the demo */ }
}
