import type { Geo } from './geo';

/**
 * Simulated locations for Instant Demo visitors (docs/instant-demo.md). Every simulated browser runs in the same AWS
 * region, so the location CloudFront derives from its IP is the same for all of them, and says nothing. Instead each
 * visitor gets a place: its browser runs in that place's time zone (lib/demo/visitor.ts), and ingest gives a demo
 * project's events the place of the time zone the SDK reports (`ctx.tz`). Demo projects only: everywhere else the
 * location comes from CloudFront. The dashboard labels these locations as simulated.
 *
 * One city per time zone, so the time zone alone says where.
 */

export interface Place { tz: string; country: string; region: string; city: string; lat: number; lon: number; weight: number }

export const PLACES: readonly Place[] = [
  { tz: 'America/New_York', country: 'US', region: 'New York', city: 'New York', lat: 40.7, lon: -74.0, weight: 12 },
  { tz: 'America/Chicago', country: 'US', region: 'Illinois', city: 'Chicago', lat: 41.9, lon: -87.6, weight: 7 },
  { tz: 'America/Denver', country: 'US', region: 'Colorado', city: 'Denver', lat: 39.7, lon: -105.0, weight: 3 },
  { tz: 'America/Los_Angeles', country: 'US', region: 'California', city: 'Los Angeles', lat: 34.1, lon: -118.2, weight: 9 },
  { tz: 'America/Toronto', country: 'CA', region: 'Ontario', city: 'Toronto', lat: 43.7, lon: -79.4, weight: 4 },
  { tz: 'America/Vancouver', country: 'CA', region: 'British Columbia', city: 'Vancouver', lat: 49.3, lon: -123.1, weight: 2 },
  { tz: 'America/Mexico_City', country: 'MX', region: 'Mexico City', city: 'Mexico City', lat: 19.4, lon: -99.1, weight: 2 },
  { tz: 'America/Sao_Paulo', country: 'BR', region: 'São Paulo', city: 'São Paulo', lat: -23.6, lon: -46.6, weight: 4 },
  { tz: 'America/Argentina/Buenos_Aires', country: 'AR', region: 'Buenos Aires', city: 'Buenos Aires', lat: -34.6, lon: -58.4, weight: 1 },
  { tz: 'Europe/London', country: 'GB', region: 'England', city: 'London', lat: 51.5, lon: -0.1, weight: 9 },
  { tz: 'Europe/Dublin', country: 'IE', region: 'Leinster', city: 'Dublin', lat: 53.3, lon: -6.3, weight: 1 },
  { tz: 'Europe/Berlin', country: 'DE', region: 'Berlin', city: 'Berlin', lat: 52.5, lon: 13.4, weight: 6 },
  { tz: 'Europe/Paris', country: 'FR', region: 'Île-de-France', city: 'Paris', lat: 48.9, lon: 2.4, weight: 5 },
  { tz: 'Europe/Madrid', country: 'ES', region: 'Madrid', city: 'Madrid', lat: 40.4, lon: -3.7, weight: 3 },
  { tz: 'Europe/Lisbon', country: 'PT', region: 'Lisbon', city: 'Lisbon', lat: 38.7, lon: -9.1, weight: 1 },
  { tz: 'Europe/Rome', country: 'IT', region: 'Lazio', city: 'Rome', lat: 41.9, lon: 12.5, weight: 3 },
  { tz: 'Europe/Amsterdam', country: 'NL', region: 'North Holland', city: 'Amsterdam', lat: 52.4, lon: 4.9, weight: 3 },
  { tz: 'Europe/Brussels', country: 'BE', region: 'Brussels', city: 'Brussels', lat: 50.8, lon: 4.4, weight: 1 },
  { tz: 'Europe/Zurich', country: 'CH', region: 'Zurich', city: 'Zurich', lat: 47.4, lon: 8.5, weight: 1 },
  { tz: 'Europe/Vienna', country: 'AT', region: 'Vienna', city: 'Vienna', lat: 48.2, lon: 16.4, weight: 1 },
  { tz: 'Europe/Stockholm', country: 'SE', region: 'Stockholm', city: 'Stockholm', lat: 59.3, lon: 18.1, weight: 2 },
  { tz: 'Europe/Oslo', country: 'NO', region: 'Oslo', city: 'Oslo', lat: 59.9, lon: 10.8, weight: 1 },
  { tz: 'Europe/Copenhagen', country: 'DK', region: 'Capital Region', city: 'Copenhagen', lat: 55.7, lon: 12.6, weight: 1 },
  { tz: 'Europe/Helsinki', country: 'FI', region: 'Uusimaa', city: 'Helsinki', lat: 60.2, lon: 24.9, weight: 1 },
  { tz: 'Europe/Warsaw', country: 'PL', region: 'Masovia', city: 'Warsaw', lat: 52.2, lon: 21.0, weight: 2 },
  { tz: 'Asia/Kolkata', country: 'IN', region: 'Karnataka', city: 'Bengaluru', lat: 13.0, lon: 77.6, weight: 5 },
  { tz: 'Asia/Singapore', country: 'SG', region: 'Singapore', city: 'Singapore', lat: 1.3, lon: 103.8, weight: 2 },
  { tz: 'Asia/Tokyo', country: 'JP', region: 'Tokyo', city: 'Tokyo', lat: 35.7, lon: 139.7, weight: 3 },
  { tz: 'Asia/Seoul', country: 'KR', region: 'Seoul', city: 'Seoul', lat: 37.6, lon: 127.0, weight: 1 },
  { tz: 'Australia/Sydney', country: 'AU', region: 'New South Wales', city: 'Sydney', lat: -33.9, lon: 151.2, weight: 3 },
  { tz: 'Pacific/Auckland', country: 'NZ', region: 'Auckland', city: 'Auckland', lat: -36.8, lon: 174.8, weight: 1 },
  { tz: 'Africa/Johannesburg', country: 'ZA', region: 'Gauteng', city: 'Johannesburg', lat: -26.2, lon: 28.0, weight: 1 },
];

const BY_TZ = new Map(PLACES.map((p) => [p.tz, p]));
/** share of a country-code site's visitors from that country; the rest come from everywhere */
export const HOME_SHARE = 0.6;

/** The simulated place of a demo visitor's browser time zone, or null (an unknown zone keeps the edge's location). */
export function placeGeo(tz: unknown): Geo | null {
  const p = typeof tz === 'string' ? BY_TZ.get(tz) : undefined;
  return p ? { country: p.country, region: p.region, city: p.city, lat: p.lat, lon: p.lon } : null;
}

/** The country a site's domain points at (`.se` → SE, `.co.uk` → GB), if we have places there. */
export function homeCountry(host: string): string | null {
  const tld = host.toLowerCase().replace(/\.$/, '').split('.').pop() ?? '';
  const cc = tld === 'uk' ? 'GB' : tld.toUpperCase();
  return /^[A-Z]{2}$/.test(cc) && PLACES.some((p) => p.country === cc) ? cc : null;
}

const weighted = (list: readonly Place[], x: number): Place => {
  let t = x * list.reduce((s, p) => s + p.weight, 0);
  for (const p of list) if ((t -= p.weight) < 0) return p;
  return list[list.length - 1];
};

/** A visitor's place: mostly the site's own country for a country-code domain, else a spread weighted by traffic. */
export function pickPlace(r: { next(): number }, host: string): Place {
  const home = homeCountry(host);
  const local = home ? PLACES.filter((p) => p.country === home) : [];
  return local.length && r.next() < HOME_SHARE ? weighted(local, r.next()) : weighted(PLACES, r.next());
}
