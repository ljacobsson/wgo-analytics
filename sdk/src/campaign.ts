/** The campaign a pageview's URL carries: utm_* parameters, and which kind of ad click ID it had (never the ID). */
export interface CampaignData { source?: string; medium?: string; campaign?: string; term?: string; content?: string; click?: string }

const UTM = ['source', 'medium', 'campaign', 'term', 'content'] as const
/** Ad click IDs added by auto-tagging; the backend reads them as source google or bing, medium cpc. */
const CLICK_IDS = ['gclid', 'gbraid', 'wbraid', 'msclkid']

/**
 * Reads the campaign from a query string before the SDK strips it (captureQueryParams is off by default), so only
 * these values leave the page. Undefined when there is none.
 */
export function campaignOf(search: string): CampaignData | undefined {
  try {
    const q = new URLSearchParams(search)
    const c: CampaignData = {}
    for (const k of UTM) {
      const v = q.get('utm_' + k)
      if (v) c[k] = v.slice(0, 200)
    }
    const click = CLICK_IDS.find((k) => q.get(k))
    if (click) c.click = click
    return Object.keys(c).length ? c : undefined
  } catch {
    return undefined
  }
}
