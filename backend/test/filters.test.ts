import { describe, expect, it } from 'vitest';
import { filterSql, isVisitField, parseFilters } from '../src/lib/filters';
import { matchesFilter } from '../src/lib/filterMatch';
import type { AnalyticsEvent } from '../src/contract';

const compile = (filters: unknown, scope: 'events' | 'logs' | 'spans' = 'events', base: unknown[] = ['pid', 'from', 'to']) => {
  const params = [...base];
  const sql = filterSql(parseFilters(JSON.stringify(filters)), scope, params);
  return { sql, params: params.slice(base.length) };
};

describe('filter compiler', () => {
  it('compiles nothing to nothing', () => {
    expect(compile([])).toEqual({ sql: '', params: [] });
    expect(parseFilters(undefined)).toEqual([]);
  });

  it('numbers its placeholders after the params already bound', () => {
    const { sql, params } = compile([{ field: 'path', op: 'eq', value: '/cart' }]);
    expect(sql).toBe(' AND (path = $4)');
    expect(params).toEqual(['/cart']);
  });

  it('maps every operator', () => {
    const ops = {
      eq: 'path = $4', neq: 'path IS DISTINCT FROM $4', contains: "path ILIKE $4 ESCAPE '\\'", not_contains: "(path IS NULL OR path NOT ILIKE $4 ESCAPE '\\')",
      starts_with: "path ILIKE $4 ESCAPE '\\'", ends_with: "path ILIKE $4 ESCAPE '\\'", set: "NULLIF(path, '') IS NOT NULL", not_set: "NULLIF(path, '') IS NULL",
    };
    for (const [op, sql] of Object.entries(ops)) expect(compile([{ field: 'path', op, value: 'x' }]).sql).toBe(` AND (${sql})`);
    expect(compile([{ field: 'path', op: 'contains', value: '50%_off' }]).params).toEqual(['%50\\%\\_off%']);
    expect(compile([{ field: 'path', op: 'starts_with', value: '/a' }]).params).toEqual(['/a%']);
    expect(compile([{ field: 'path', op: 'ends_with', value: '.png' }]).params).toEqual(['%.png']);
  });

  it('filters on the referrer host, as the referrer breakdown groups it', () => {
    expect(compile([{ field: 'referrerHost', op: 'eq', value: 'www.example.se' }]))
      .toEqual({ sql: " AND (NULLIF(split_part(referrer, '/', 3), '') = $4)", params: ['www.example.se'] });
    const ev = (referrer: string | null) => ({ referrer }) as AnalyticsEvent;
    const host = (value: string) => ({ field: 'referrerHost', op: 'eq' as const, value });
    expect(matchesFilter(ev('https://www.example.se/'), host('www.example.se'))).toBe(true);
    expect(matchesFilter(ev('https://www.example.se/a/b'), host('www.example.se'))).toBe(true);
    expect(matchesFilter(ev('https://www.example.se.evil.com/'), host('www.example.se'))).toBe(false);
    expect(matchesFilter(ev(null), { field: 'referrerHost', op: 'not_set' })).toBe(true);
  });

  it('compiles visit fields to whole visits, negated operators to the visits without a match', () => {
    const { sql, params } = compile([{ field: 'visitReferrer', op: 'eq', value: 'www.example.se' }]);
    expect(sql).toMatch(/^ AND \(session_id IN \(SELECT session_id FROM events WHERE session_id IS NOT NULL AND \(CASE WHEN type = 'pageview' .* = \$4\)\)\)$/);
    expect(params).toEqual(['www.example.se']);
    expect(compile([{ field: 'visitReferrer', op: 'neq', value: 'x' }]).sql).toMatch(/session_id NOT IN \(.* = \$4\)\)\)$/);
    expect(compile([{ field: 'visitReferrer', op: 'not_set' }]).sql).toMatch(/session_id NOT IN \(.*IS NOT NULL\)\)\)$/);
    expect(compile([{ field: 'visitReferrer', op: 'starts_with', value: 'www' }]).sql).toMatch(/session_id IN \(.*ILIKE \$4/);
  });

  it('compiles campaign fields as visit fields', () => {
    expect(compile([{ field: 'utmCampaign', op: 'eq', value: 'spring' }])).toEqual({
      sql: ' AND (session_id IN (SELECT session_id FROM events WHERE session_id IS NOT NULL AND (utm_campaign = $4)))', params: ['spring'],
    });
    // visits without a campaign
    expect(compile([{ field: 'utmSource', op: 'not_set' }]).sql).toBe(" AND (session_id NOT IN (SELECT session_id FROM events WHERE session_id IS NOT NULL AND (NULLIF(utm_source, '') IS NOT NULL)))");
  });

  it('compiles the AI source as a visit field and pageviewAiSource as a field of the landing pageview', () => {
    const visit = compile([{ field: 'aiSource', op: 'eq', value: 'chatgpt' }]);
    expect(visit.sql).toMatch(/^ AND \(session_id IN \(SELECT session_id FROM events WHERE session_id IS NOT NULL AND \(CASE WHEN type = 'pageview' .*regexp_extract.* = \$4\)\)\)$/);
    expect(visit.params).toEqual(['chatgpt']);
    expect(compile([{ field: 'aiSource', op: 'set' }]).sql).toMatch(/^ AND \(session_id IN \(.*IS NOT NULL\)\)\)$/);
    expect(compile([{ field: 'aiSource', op: 'not_set' }]).sql).toMatch(/^ AND \(session_id NOT IN \(/);
    expect(compile([{ field: 'pageviewAiSource', op: 'eq', value: 'chatgpt' }]).sql).toMatch(/^ AND \(CASE WHEN type = 'pageview' .* = \$4\)$/);
    expect(isVisitField('events', 'aiSource')).toBe(true);
    expect(isVisitField('events', 'pageviewAiSource')).toBe(false); // so match triggers can use it

    const pv = (referrer: string | null, utmSource: string | null = null, url = 'https://pingis.net/ranking') =>
      ({ type: 'pageview', referrer, url, utmSource }) as AnalyticsEvent;
    const from = (value: string) => ({ field: 'pageviewAiSource', op: 'eq' as const, value });
    expect(matchesFilter(pv('https://chatgpt.com/'), from('chatgpt'))).toBe(true);
    expect(matchesFilter(pv(null, 'chatgpt.com'), from('chatgpt'))).toBe(true);
    expect(matchesFilter(pv('android-app://com.openai.chatgpt/'), from('chatgpt'))).toBe(true);
    expect(matchesFilter(pv('https://www.perplexity.ai/search/x'), from('chatgpt'))).toBe(false);
    expect(matchesFilter(pv('https://www.google.com/'), { field: 'pageviewAiSource', op: 'set' })).toBe(false);
    // an in-app navigation is no arrival, whatever its URL carries
    expect(matchesFilter(pv('https://pingis.net/', 'chatgpt.com'), { field: 'pageviewAiSource', op: 'set' })).toBe(false);
    expect(matchesFilter({ ...pv('https://chatgpt.com/'), type: 'click' } as AnalyticsEvent, { field: 'pageviewAiSource', op: 'set' })).toBe(false);
  });

  it('compares numeric columns as numbers and numeric-looking values numerically', () => {
    expect(compile([{ field: 'httpStatus', op: 'gte', value: '500' }])).toEqual({ sql: ' AND (http_status >= $4)', params: [500] });
    expect(compile([{ field: 'httpStatus', op: 'starts_with', value: '5' }]).sql).toBe(" AND ((http_status)::text ILIKE $4 ESCAPE '\\')");
    const json = compile([{ field: 'props.props.value', op: 'gt', value: '10' }]);
    expect(json.sql).toContain('::double END) > $5');
    expect(json.params).toEqual(['$."props"."value"', 10]);
    // non-numeric value: text ordering (ISO dates)
    expect(compile([{ field: 'props.signupDate', op: 'lt', value: '2026-01-01' }]).sql).toContain('< $5');
  });

  it('binds JSON paths as parameters: nested for event props, a single key for OTel attributes', () => {
    expect(compile([{ field: 'props.props.plan', op: 'eq', value: 'pro' }]).params).toEqual(['$."props"."plan"', 'pro']);
    expect(compile([{ field: 'attributes.http.route', op: 'eq', value: '/x' }], 'logs').params).toEqual(['$."http.route"', '/x']);
    expect(compile([{ field: 'resource.service.version', op: 'set' }], 'spans').params).toEqual(['$."service.version"']);
    // quotes and backslashes inside a key are escaped within the quoted path segment
    expect(compile([{ field: 'props.a"b\\c', op: 'set' }]).params).toEqual(['$."a\\"b\\\\c"']);
  });

  it('never interpolates user input into SQL', () => {
    const evil = "x'); DROP TABLE events; --";
    const { sql, params } = compile([{ field: 'props.' + evil, op: 'eq', value: evil }]);
    expect(sql).not.toContain('DROP');
    expect(params).toContain(evil);
    expect(() => compile([{ field: evil, op: 'eq', value: '1' }])).toThrow(/Unknown field/);
    expect(() => compile([{ field: 'path', op: 'eq; DROP', value: '1' }])).toThrow(/Unknown filter op/);
  });

  it('rejects malformed input', () => {
    expect(() => parseFilters('{')).toThrow();
    expect(() => parseFilters('{"field":"path"}')).toThrow(/array/);
    expect(() => parseFilters(JSON.stringify([{ field: 'path', op: 'eq' }]))).toThrow(/needs a value/);
    expect(() => parseFilters(JSON.stringify(Array.from({ length: 21 }, () => ({ field: 'path', op: 'set' }))))).toThrow(/At most/);
    expect(() => compile([{ field: 'body', op: 'eq', value: 'x' }], 'events')).toThrow(/Unknown field/); // logs-only field
  });
});
