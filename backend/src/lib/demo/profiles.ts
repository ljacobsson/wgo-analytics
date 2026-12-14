import type { LinkTaste } from './explore';

/**
 * The simulated visitors of an Instant Demo. Each one browses with its own device, pace and taste; the randomness
 * is within these ranges (lib/demo/visitor.ts), and which link a visitor follows comes from what the page offers
 * (lib/demo/explore.ts). None of this is a model of real visitors, and the report says so: it shows how the site
 * behaves when it's browsed, not what people would do on it.
 */

export type ProfileId = 'explorer' | 'mobile' | 'impatient' | 'customer' | 'curious';

export interface Profile {
  id: ProfileId;
  label: string;
  device: 'desktop' | 'mobile';
  pages: [number, number]; // how many pages it views, at most
  dwellMs: [number, number]; // time on each page
  scrollDepth: [number, number]; // how far down it scrolls, as a share of the page
  interactions: [number, number]; // disclosure widgets it opens per page
  /** leaves when a page takes longer than this to load (ms) */
  patienceMs: number;
  taste: LinkTaste;
  /** opens the navigation menu first when the page's nav links are hidden (mobile menus) */
  opensMenu: boolean;
  startDelayMs: [number, number];
}

const COMMERCIAL = /pric|plan|feature|product|solution|doc|guide|demo|customer|case.?stud|integrat|compare|enterprise|about|contact|support|faq/i;

export const PROFILES: Record<ProfileId, Profile> = {
  explorer: {
    id: 'explorer', label: 'The explorer', device: 'desktop',
    pages: [5, 8], dwellMs: [4_000, 8_000], scrollDepth: [0.5, 1], interactions: [0, 1], patienceMs: 15_000,
    taste: { regions: { nav: 4, header: 3, main: 1.5, footer: 0.6 } }, opensMenu: true, startDelayMs: [0, 600],
  },
  mobile: {
    id: 'mobile', label: 'The mobile visitor', device: 'mobile',
    pages: [3, 5], dwellMs: [4_000, 9_000], scrollDepth: [0.4, 0.9], interactions: [0, 1], patienceMs: 10_000,
    taste: { regions: { nav: 3, header: 2, main: 2, footer: 0.5 } }, opensMenu: true, startDelayMs: [300, 1_500],
  },
  impatient: {
    id: 'impatient', label: 'The impatient visitor', device: 'desktop',
    pages: [1, 2], dwellMs: [2_000, 5_000], scrollDepth: [0.1, 0.4], interactions: [0, 0], patienceMs: 3_000,
    taste: { regions: { nav: 2, header: 2, main: 1 } }, opensMenu: false, startDelayMs: [0, 400],
  },
  customer: {
    id: 'customer', label: 'The potential customer', device: 'desktop',
    pages: [4, 7], dwellMs: [5_000, 10_000], scrollDepth: [0.6, 1], interactions: [0, 2], patienceMs: 12_000,
    taste: { regions: { nav: 3, header: 2, main: 2, footer: 1 }, interest: COMMERCIAL, interestWeight: 8 }, opensMenu: true, startDelayMs: [500, 2_000],
  },
  curious: {
    id: 'curious', label: 'The curious visitor', device: 'desktop',
    pages: [3, 6], dwellMs: [5_000, 9_000], scrollDepth: [0.5, 1], interactions: [2, 4], patienceMs: 12_000,
    taste: { regions: { main: 4, aside: 2, nav: 1, header: 1, footer: 0.5 } }, opensMenu: true, startDelayMs: [800, 2_500],
  },
};

export const DEFAULT_VISITORS: ProfileId[] = ['explorer', 'mobile', 'impatient', 'customer', 'curious'];
