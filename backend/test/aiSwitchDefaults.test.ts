/**
 * The install's AI switches (GitHub Agent, Site reviews, AI search) when no admin has chosen: off on a self-hosted
 * install, on in Workspaces mode (each workspace pays with its own keys). An admin's choice wins either way.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = new Map<string, unknown>();
vi.mock('../src/lib/db', () => ({
  query: vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('FROM install_settings')) {
      const v = settings.get(params![0] as string);
      return v === undefined ? [] : [{ value: v }];
    }
    return []; // the GitHub Agent's legacy check: no GitHub App, no project with it on
  }),
}));

const S = await import('../src/lib/installSettings');
const all = () => Promise.all([S.fixAgentOn(), S.siteReviewOn(), S.aiSearchOn()]);
// an admin flips all three (getSetting caches for 30 s, so forget what was read before)
const choose = (enabled: boolean) => {
  for (const k of ['fix_agent', 'site_review', 'ai_search']) settings.set(k, { enabled });
  S.forgetSettings();
};

describe('AI switch defaults', () => {
  const before = process.env.WORKSPACES;
  beforeEach(() => { settings.clear(); S.forgetSettings(); });
  afterEach(() => { if (before === undefined) delete process.env.WORKSPACES; else process.env.WORKSPACES = before; });

  it('are off on a self-hosted install until an admin turns them on', async () => {
    delete process.env.WORKSPACES;
    expect(await all()).toEqual([false, false, false]);
    choose(true);
    expect(await all()).toEqual([true, true, true]);
  });

  it('are on in Workspaces mode until an admin turns them off', async () => {
    process.env.WORKSPACES = 'true';
    expect(await all()).toEqual([true, true, true]);
    choose(false);
    expect(await all()).toEqual([false, false, false]);
  });
});
