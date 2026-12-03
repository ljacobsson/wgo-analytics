import { describe, expect, it } from 'vitest';
import { AI_SOURCES } from '../src/contract';
import { AI_SOURCE_DEFS, PAGEVIEW_AI_SOURCE_SQL, aiSourceLabel, aiSourceOf, aiSourceOfHost, aiSourceOfUtm, aiSourceSql } from '../src/lib/aiSources';

describe('aiSourceOfHost', () => {
  it('recognises the assistants by referrer host, subdomains, app referrers, case, port and trailing dot', () => {
    const cases: Array<[string, string]> = [
      ['chatgpt.com', 'chatgpt'], ['CHATGPT.COM', 'chatgpt'], ['chat.openai.com', 'chatgpt'], ['chatgpt.com:443', 'chatgpt'],
      ['chatgpt.com.', 'chatgpt'], ['com.openai.chatgpt', 'chatgpt'],
      ['claude.ai', 'claude'], ['com.anthropic.claude', 'claude'],
      ['perplexity.ai', 'perplexity'], ['www.perplexity.ai', 'perplexity'], ['ai.perplexity.app.android', 'perplexity'],
      ['gemini.google.com', 'gemini'], ['bard.google.com', 'gemini'], ['com.google.android.apps.bard', 'gemini'],
      ['copilot.microsoft.com', 'copilot'], ['copilot.cloud.microsoft', 'copilot'],
      ['grok.com', 'grok'], ['chat.deepseek.com', 'deepseek'], ['chat.mistral.ai', 'mistral'], ['www.meta.ai', 'meta'],
      ['you.com', 'you'], ['www.phind.com', 'phind'], ['poe.com', 'poe'],
    ];
    for (const [h, id] of cases) expect(aiSourceOfHost(h), h).toBe(id);
  });

  it('leaves out hosts that are search, ambiguous or merely look alike', () => {
    for (const h of [
      'www.google.com', 'google.com', 'www.bing.com', 'bing.com', 'edgeservices.bing.com', 'x.com', 'kagi.com', 'duckduckgo.com',
      'com.google.android.googlequicksearchbox', 'deepseek.com', 'mistral.ai', 'openai.com', 'microsoft.com',
      'notchatgpt.com', 'chatgpt.com.evil.net', 'fakeclaude.ai', 'myyou.com', 'pingis.net', '', 'chatgpt',
    ]) expect(aiSourceOfHost(h), h).toBeNull();
    expect(aiSourceOfHost(null)).toBeNull();
    expect(aiSourceOfHost(undefined)).toBeNull();
  });
});

describe('aiSourceOfUtm and aiSourceOf', () => {
  it('reads utm_source case-insensitively and exactly', () => {
    expect(aiSourceOfUtm('chatgpt.com')).toBe('chatgpt');
    expect(aiSourceOfUtm(' ChatGPT.com ')).toBe('chatgpt');
    expect(aiSourceOfUtm('perplexity')).toBe('perplexity');
    expect(aiSourceOfUtm('newsletter')).toBeNull();
    expect(aiSourceOfUtm('chatgpt.com/foo')).toBeNull();
    expect(aiSourceOfUtm(null)).toBeNull();
  });

  it('prefers the referrer, falls back to utm_source', () => {
    expect(aiSourceOf('chatgpt.com', 'chatgpt.com')).toBe('chatgpt');
    expect(aiSourceOf(null, 'chatgpt.com')).toBe('chatgpt'); // app or privacy settings dropped the referrer
    expect(aiSourceOf('perplexity.ai', 'chatgpt.com')).toBe('perplexity');
    expect(aiSourceOf('www.google.com', 'chatgpt.com')).toBe('chatgpt');
    expect(aiSourceOf('www.google.com', 'newsletter')).toBeNull();
    expect(aiSourceOf(null, null)).toBeNull();
  });
});

describe('the registry', () => {
  it('has exactly the contract\'s sources, each once, with labels', () => {
    expect(AI_SOURCE_DEFS.map((d) => d.id).sort()).toEqual(AI_SOURCES.map((s) => s.id).sort());
    expect(aiSourceLabel('chatgpt')).toBe('ChatGPT');
    expect(aiSourceLabel('unknown')).toBe('unknown');
  });
  it('lists every host and utm_source once, in lower case', () => {
    const hosts = AI_SOURCE_DEFS.flatMap((d) => d.hosts);
    const utms = AI_SOURCE_DEFS.flatMap((d) => d.utmSources);
    expect(new Set(hosts).size).toBe(hosts.length);
    expect(new Set(utms).size).toBe(utms.length);
    for (const v of [...hosts, ...utms]) expect(v).toBe(v.toLowerCase().trim());
  });
});

describe('query-time classification (DuckDB)', async () => {
  const { DuckDBInstance } = await import('@duckdb/node-api');
  const db = await (await DuckDBInstance.create(':memory:')).connect();

  const HOSTS = [
    'chatgpt.com', 'CHATGPT.COM', 'chat.openai.com', 'chatgpt.com:443', 'chatgpt.com.', 'com.openai.chatgpt', 'claude.ai', 'www.perplexity.ai',
    'gemini.google.com', 'copilot.cloud.microsoft', 'grok.com', 'www.meta.ai', 'www.google.com', 'edgeservices.bing.com', 'notchatgpt.com',
    'chatgpt.com.evil.net', 'deepseek.com', 'pingis.net', '', null,
  ];
  const UTMS = ['chatgpt.com', ' ChatGPT.com ', 'perplexity', 'newsletter', '', null];

  it('aiSourceSql agrees with aiSourceOf', async () => {
    for (const h of HOSTS) {
      for (const u of UTMS) {
        const r = await db.runAndReadAll(`SELECT ${aiSourceSql('$1::VARCHAR', '$2::VARCHAR')} AS s`, [h, u]);
        expect(r.getRowObjects()[0].s ?? null, `${h} / ${u}`).toBe(aiSourceOf(h, u));
      }
    }
  });

  it('classifies landing pageviews only: external or missing referrer, not in-app navigations or other events', async () => {
    await db.run(`CREATE OR REPLACE TABLE events AS SELECT * FROM (VALUES
      ('chatgpt-ref', 'pageview', 'https://chatgpt.com/', 'https://pingis.net/ranking?utm_source=chatgpt.com', 'chatgpt.com'),
      ('chatgpt-utm', 'pageview', NULL, 'https://pingis.net/?utm_source=chatgpt.com', 'chatgpt.com'),
      ('android-app', 'pageview', 'android-app://com.openai.chatgpt/', 'https://pingis.net/', NULL),
      ('gemini', 'pageview', 'https://gemini.google.com/app', 'https://pingis.net/', NULL),
      ('google', 'pageview', 'https://www.google.com/', 'https://pingis.net/', NULL),
      ('direct', 'pageview', NULL, 'https://pingis.net/', NULL),
      ('in-app', 'pageview', 'https://pingis.net/', 'https://pingis.net/x?utm_source=chatgpt.com', 'chatgpt.com'),
      ('click', 'click', NULL, 'https://pingis.net/', NULL)
    ) AS t(id, type, referrer, url, utm_source)`);
    const rows = (await db.runAndReadAll(`SELECT id, ${PAGEVIEW_AI_SOURCE_SQL} AS s FROM events ORDER BY id`)).getRowObjects();
    expect(Object.fromEntries(rows.map((r) => [r.id, r.s ?? null]))).toEqual({
      'android-app': 'chatgpt', 'chatgpt-ref': 'chatgpt', 'chatgpt-utm': 'chatgpt', click: null, direct: null, gemini: 'gemini', google: null, 'in-app': null,
    });
  });
});
