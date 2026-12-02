import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseServiceAccountKey, serviceAccountAssertion, GSC_SCOPE } from '../src/lib/google';
import { addDays, pagePath, ptDay, ptMidnight } from '../src/lib/searchConsole';

describe('Pacific Time days (as Search Console counts them)', () => {
  it('finds the day of an instant', () => {
    expect(ptDay(Date.parse('2026-12-02T07:59:59Z'))).toBe('2026-12-01'); // PST: UTC-8
    expect(ptDay(Date.parse('2026-12-02T08:00:00Z'))).toBe('2026-12-02');
    expect(ptDay(Date.parse('2026-07-02T06:59:59Z'))).toBe('2026-07-01'); // PDT: UTC-7
    expect(ptDay(Date.parse('2026-07-02T07:00:00Z'))).toBe('2026-07-02');
  });

  it('finds when a day starts, in winter, in summer and on DST changes', () => {
    expect(new Date(ptMidnight('2026-12-02')).toISOString()).toBe('2026-12-02T08:00:00.000Z');
    expect(new Date(ptMidnight('2026-07-02')).toISOString()).toBe('2026-07-02T07:00:00.000Z');
    expect(new Date(ptMidnight('2026-03-08')).toISOString()).toBe('2026-03-08T08:00:00.000Z'); // DST starts at 2:00 that day
    expect(new Date(ptMidnight('2026-03-09')).toISOString()).toBe('2026-03-09T07:00:00.000Z');
    expect(new Date(ptMidnight('2026-11-01')).toISOString()).toBe('2026-11-01T07:00:00.000Z'); // DST ends at 2:00 that day
    expect(new Date(ptMidnight('2026-11-02')).toISOString()).toBe('2026-11-02T08:00:00.000Z');
  });

  it('adds days across months and years', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
});

describe('page URLs', () => {
  it('fold into the path WGO stores for pageviews', () => {
    expect(pagePath('https://www.example.com/pricing?ref=x')).toBe('/pricing');
    expect(pagePath('https://www.example.com/pricing#:~:text=Free%20plan')).toBe('/pricing');
    expect(pagePath('https://www.example.com')).toBe('/');
    expect(pagePath('not a url')).toBeNull();
  });
});

describe('service account keys', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const file = { type: 'service_account', client_email: 'wgo@proj.iam.gserviceaccount.com', private_key: pem, token_uri: 'https://oauth2.googleapis.com/token', private_key_id: 'x' };

  it('accepts the downloaded JSON file and rejects anything else', () => {
    expect(parseServiceAccountKey(JSON.stringify(file))).toEqual({ client_email: file.client_email, private_key: pem, token_uri: file.token_uri });
    expect(() => parseServiceAccountKey('{nope')).toThrow(/isn’t JSON/);
    expect(() => parseServiceAccountKey(JSON.stringify({ ...file, type: 'authorized_user' }))).toThrow(/isn’t a service account key/);
    expect(() => parseServiceAccountKey(JSON.stringify({ ...file, private_key: 'x' }))).toThrow(/isn’t a service account key/);
    // a token URI that isn't Google's is never used
    expect(parseServiceAccountKey(JSON.stringify({ ...file, token_uri: 'https://evil.example/token' })).token_uri).toBe('https://oauth2.googleapis.com/token');
  });

  it('signs a JWT assertion for read-only Search Console access', () => {
    const now = Date.parse('2026-12-02T12:00:00Z');
    const jwt = serviceAccountAssertion(parseServiceAccountKey(file), now);
    const [h, p, sig] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({
      iss: file.client_email, scope: GSC_SCOPE, aud: file.token_uri, iat: now / 1000, exp: now / 1000 + 3600,
    });
    expect(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, sig, 'base64url')).toBe(true);
  });
});
