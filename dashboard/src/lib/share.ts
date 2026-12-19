import { dashboardBase } from './kiosk';

/**
 * A public dashboard link: the dashboard opened at #/share/<token> shows that one dashboard, signed out
 * (share/SharedDashboardApp.tsx). Decided once at load, like kiosk mode.
 */
export const SHARE_TOKEN: string | null = window.location.hash.match(/^#\/share\/(dsh_[A-Za-z0-9]+)/)?.[1] ?? null;
export const shareUrl = (token: string) => `${dashboardBase()}/#/share/${token}`;
