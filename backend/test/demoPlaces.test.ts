import { describe, expect, it } from 'vitest';
import { homeCountry, pickPlace, placeGeo, PLACES } from '../src/lib/demoPlaces';
import { rng } from '../src/lib/demo/explore';

describe('demo places', () => {
  it('has one place per time zone, each a zone the browser knows', () => {
    expect(new Set(PLACES.map((p) => p.tz)).size).toBe(PLACES.length);
    for (const p of PLACES) expect(() => new Intl.DateTimeFormat('en', { timeZone: p.tz })).not.toThrow();
  });

  it('maps a time zone to its place, and nothing else', () => {
    expect(placeGeo('Europe/Stockholm')).toEqual({ country: 'SE', region: 'Stockholm', city: 'Stockholm', lat: 59.3, lon: 18.1 });
    expect(placeGeo('Mars/Olympus')).toBeNull();
    expect(placeGeo(42)).toBeNull();
    expect(placeGeo(undefined)).toBeNull();
  });

  it('reads the home country from a country-code domain', () => {
    expect(homeCountry('sockerbiten.org')).toBeNull();
    expect(homeCountry('www.example.se')).toBe('SE');
    expect(homeCountry('shop.example.co.uk')).toBe('GB');
    expect(homeCountry('example.io')).toBeNull(); // not a country we have places in
  });

  it('sends most of a country-code site\'s visitors from there, and spreads the rest', () => {
    const r = rng(7);
    const se = Array.from({ length: 400 }, () => pickPlace(r, 'example.se').country);
    const share = se.filter((c) => c === 'SE').length / se.length;
    expect(share).toBeGreaterThan(0.5);
    expect(share).toBeLessThan(0.75);
    const com = Array.from({ length: 400 }, () => pickPlace(r, 'example.com').country);
    expect(new Set(com).size).toBeGreaterThan(10);
    expect(com.filter((c) => c === 'US').length).toBeGreaterThan(80);
  });
});
