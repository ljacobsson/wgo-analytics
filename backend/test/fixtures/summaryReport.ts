import type { SummaryReport } from '../../src/contract';
import { kpi } from '../../src/lib/summaries/trend';

/** A small executive summary report: SEO with three charts, and Google Ads not connected. */
const days = Array.from({ length: 7 }, (_, i) => new Date(Date.UTC(2026, 11, 7 + i)).toISOString());

export const sampleReport = (): SummaryReport => ({
  generatedAt: '2026-12-14T06:00:00.000Z', range: 'last_week', tz: 'UTC',
  period: { from: '2026-12-07T00:00:00.000Z', to: '2026-12-14T00:00:00.000Z' },
  previous: { from: '2026-11-30T00:00:00.000Z', to: '2026-12-07T00:00:00.000Z' },
  highlights: [{ text: 'Search clicks up 18% to 1,830', tone: 'good', weight: 1, section: 'seo' }],
  sections: [
    {
      id: 'seo', title: 'Google Search (SEO)', page: 'search', status: 'ok', note: null,
      kpis: [
        kpi({ id: 'clicks', label: 'Search clicks', unit: 'count', better: 'up' }, { value: 1830, previous: 1550 }),
        kpi({ id: 'ctr', label: 'Click-through rate', unit: 'percent', better: 'up' }, { value: 0.042, previous: 0.039 }),
        kpi({ id: 'position', label: 'Avg. position', unit: 'position', better: 'down' }, { value: 6.4, previous: 8.1 }),
      ],
      charts: [
        { id: 'daily', title: 'Search clicks per day', kind: 'line', unit: 'count', t: days, series: [
          { label: 'This period', values: [200, 250, 270, 260, 300, null, null] },
          { label: 'Previous period', values: [210, 220, 230, 200, 240, 250, 200], previous: true },
        ] },
        { id: 'queries', title: 'Top search queries (clicks)', kind: 'bars', unit: 'count', rows: [
          { label: 'analytics & tracking', value: 300, previous: 200, change: 0.5 },
          { label: 'wgo', value: 120, previous: 0, change: null },
        ] },
        { id: 'pages', title: 'Top landing pages', kind: 'bars', unit: 'count', rows: [{ label: '/', value: 900, previous: null, change: null }] },
      ],
      bullets: [{ text: 'Search clicks up 18% to 1,830', tone: 'good', weight: 1 }],
    },
    { id: 'paid', title: 'Google Ads', page: 'google-ads', status: 'not_connected', note: 'Google Ads isn’t connected.', kpis: [], charts: [], bullets: [] },
  ],
});
