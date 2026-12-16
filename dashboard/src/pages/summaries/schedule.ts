import type { SummaryInput } from '../../api/contract';

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;

/** "Every Monday at 07:00 (Europe/Stockholm)", or "Runs when you start it". */
export function scheduleText(s: Pick<SummaryInput, 'schedule' | 'weekday' | 'monthday' | 'hour' | 'config'>): string {
  const at = `at ${hh(s.hour)} (${s.config.tz})`;
  switch (s.schedule) {
    case 'daily': return `Every day ${at}`;
    case 'weekly': return `Every ${WEEKDAYS[s.weekday] ?? 'Monday'} ${at}`;
    case 'monthly': return `On the ${ordinal(s.monthday)} of every month ${at}`;
    default: return 'Runs when you start it';
  }
}
