/**
 * Account quotas - verifies the GET /v1/account-quotas reply
 *
 * Tests that mapQuotaSummary maps retrieveUserQuotaSummary groups to
 * fiveHour/weekly windows (skipping unknown windows, omitting missing ones,
 * clamping fractions), and that the reporter reports disabled, invalid and
 * failed accounts without a Google call or without failing the reply, and
 * reuses each account's result for 60 s, plus the shared Google-side cache and
 * back-off (#435).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapQuotaSummary, createAccountQuotaReporter, createQuotaSummaryFetcher, requestQuotaSummary } from './quota-summary.js';
import { applyQuotaSummaryToModels, getModelQuotas } from './model-api.js';
import { ANTIGRAVITY_ENDPOINT_FALLBACKS, MODEL_LIST_MAX_AGE_MS } from '../constants.js';
import { createFreshCache } from '../utils/fresh-cache.js';

// ─── Local types ──────────────────────────────────────────────────────────────

interface SummaryBucket {
  bucketId: string;
  window: string;
  resetTime?: string;
  remainingFraction: number;
}

interface SummaryGroup {
  displayName: string;
  description?: string;
  buckets: SummaryBucket[];
}

interface QuotaSummary {
  groups: SummaryGroup[];
  description?: string;
}

interface WindowQuota {
  remainingFraction: number;
  resetTime: string | null;
}

interface MappedGroup {
  id: string;
  name: string;
  windows: { fiveHour?: WindowQuota; weekly?: WindowQuota };
}

interface ModelQuota {
  remainingFraction: number;
  resetTime: string | null;
}

interface FetchOptions {
  refresh?: boolean;
}

interface FakeAccount {
  email: string;
  enabled?: boolean;
  isInvalid?: boolean;
  invalidReason?: string;
  subscription?: { tier: string; projectId?: string };
  refreshToken?: string;
  quota?: { lastChecked?: string; models: Record<string, Record<string, never>> };
}

interface ReporterAccount {
  email: string;
  enabled: boolean;
  status: string;
  tier: string | null;
  groups: MappedGroup[];
  models: string[] | null;
  error?: string;
}

interface ReporterReply {
  fetchedAt: string;
  accounts: ReporterAccount[];
}

interface QuotaReporter {
  getAccountQuotas(options?: FetchOptions): Promise<ReporterReply>;
}

type SummaryFetcher = (token: string, projectId: string, options?: FetchOptions) => Promise<QuotaSummary>;

interface HttpError extends Error {
  status?: number;
}

// The JS modules are not typed; narrow them to the shapes used here.
const mapSummary = mapQuotaSummary as (summary: unknown) => MappedGroup[];
const createReporter = createAccountQuotaReporter as unknown as (deps: {
  accountManager: unknown;
  fetchSummary?: SummaryFetcher;
  now: () => number;
}) => QuotaReporter;
const createFetcher = createQuotaSummaryFetcher as unknown as (deps: {
  now: () => number;
  request: (token: string, project: string) => Promise<unknown>;
}) => (token: string, project: string, options?: FetchOptions) => Promise<unknown>;
const requestSummary = requestQuotaSummary as (token: string, projectId: string) => Promise<unknown>;
const overlay = applyQuotaSummaryToModels as (
  quotas: Record<string, ModelQuota>,
  groups: MappedGroup[]
) => Record<string, ModelQuota>;
const loadModelQuotas = getModelQuotas as (
  token: string,
  projectId: string | null,
  deps: { fetchAvailableModels: () => Promise<unknown>; fetchQuotaSummary: () => Promise<unknown> }
) => Promise<Record<string, ModelQuota>>;

// ─── Fixtures and helpers ─────────────────────────────────────────────────────

const SUMMARY: QuotaSummary = {
  groups: [
    {
      displayName: 'Gemini Models',
      description: 'Models within this group: …',
      buckets: [
        { bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2026-11-28T09:22:04Z', remainingFraction: 0.95908904 },
        { bucketId: 'gemini-5h', window: '5h', resetTime: '2026-11-21T14:22:04Z', remainingFraction: 0.8442105 }
      ]
    },
    {
      displayName: 'Claude and GPT models',
      buckets: [
        { bucketId: '3p-weekly', window: 'weekly', resetTime: '2026-11-28T09:22:04Z', remainingFraction: 0.5 },
        { bucketId: '3p-5h', window: '5h', resetTime: '2026-11-21T14:22:04Z', remainingFraction: 0.25 }
      ]
    }
  ],
  description: 'Within each group, models share a weekly limit and a 5-hour limit.'
};

const MIN = 60_000;

/** Build a fake account manager and a counting fetcher */
function setup(accounts: FakeAccount[], fetchSummary: SummaryFetcher = async () => SUMMARY) {
  const calls: Array<{ token: string; projectId: string }> = [];
  const accountManager = {
    getAllAccounts: () => accounts,
    getTokenForAccount: async (account: FakeAccount) => `token-${account.email}`,
    getProjectForAccount: async (account: FakeAccount) => `project-${account.email}`
  };
  let clock = Date.parse('2026-11-21T12:00:00Z');
  const reporter = createReporter({
    accountManager,
    fetchSummary: async (token, projectId) => {
      calls.push({ token, projectId });
      return fetchSummary(token, projectId);
    },
    now: () => clock
  });
  return {
    reporter,
    calls,
    advance: (ms: number) => {
      clock += ms;
    }
  };
}

const failWith = (status: number): HttpError => Object.assign(new Error(`HTTP ${status}`), { status });

/** A summary fetcher with an injected clock and a scripted back end */
function gate(behaviour: (callNumber: number) => unknown) {
  const clock = { at: 1_000_000 };
  const calls: string[] = [];
  const fetcher = createFetcher({
    now: () => clock.at,
    request: async (_token, project) => {
      calls.push(project);
      return behaviour(calls.length);
    }
  });
  return { fetcher, calls, clock };
}

const swallow = (): void => undefined;

afterEach(() => {
  vi.unstubAllGlobals();
});

// ─── mapQuotaSummary ──────────────────────────────────────────────────────────

describe('mapQuotaSummary', () => {
  it('maps both groups to id, name, fiveHour and weekly windows', () => {
    expect(mapSummary(SUMMARY)).toEqual([
      {
        id: 'gemini',
        name: 'Gemini Models',
        windows: {
          weekly: { remainingFraction: 0.95908904, resetTime: '2026-11-28T09:22:04Z' },
          fiveHour: { remainingFraction: 0.8442105, resetTime: '2026-11-21T14:22:04Z' }
        }
      },
      {
        id: '3p',
        name: 'Claude and GPT models',
        windows: {
          weekly: { remainingFraction: 0.5, resetTime: '2026-11-28T09:22:04Z' },
          fiveHour: { remainingFraction: 0.25, resetTime: '2026-11-21T14:22:04Z' }
        }
      }
    ]);
  });

  it('skips a bucket with an unknown window', () => {
    const groups = mapSummary({
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-daily', window: 'daily', remainingFraction: 0.1 },
            { bucketId: 'gemini-5h', window: '5h', resetTime: 'r', remainingFraction: 0.7 }
          ]
        }
      ]
    });
    expect(groups).toEqual([{ id: 'gemini', name: 'Gemini Models', windows: { fiveHour: { remainingFraction: 0.7, resetTime: 'r' } } }]);
  });

  it('omits a missing window and maps a missing resetTime to null', () => {
    const groups = mapSummary({
      groups: [{ displayName: 'G', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.4 }] }]
    });
    expect(groups).toEqual([{ id: 'gemini', name: 'G', windows: { weekly: { remainingFraction: 0.4, resetTime: null } } }]);
    expect('fiveHour' in groups[0].windows).toBe(false);
  });

  it('clamps remainingFraction to 0-1', () => {
    const groups = mapSummary({
      groups: [
        {
          displayName: 'G',
          buckets: [
            { bucketId: 'x-5h', window: '5h', remainingFraction: 1.7 },
            { bucketId: 'x-weekly', window: 'weekly', remainingFraction: -0.2 }
          ]
        }
      ]
    });
    expect(groups[0].windows.fiveHour?.remainingFraction).toBe(1);
    expect(groups[0].windows.weekly?.remainingFraction).toBe(0);
  });

  it('maps an empty or malformed summary to no groups', () => {
    expect(mapSummary({})).toEqual([]);
    expect(mapSummary(null)).toEqual([]);
  });
});

// ─── Account quota reporter ───────────────────────────────────────────────────

describe('createAccountQuotaReporter', () => {
  it('gives disabled, invalid, failed and ok accounts each their status', async () => {
    const accounts: FakeAccount[] = [
      { email: 'a@example.com', enabled: true, subscription: { tier: 'ultra', projectId: 'secret-project' }, refreshToken: 'secret-refresh' },
      { email: 'b@example.com', enabled: false, subscription: { tier: 'pro' } },
      { email: 'c@example.com', isInvalid: true, invalidReason: 'Token revoked', subscription: { tier: 'ultra' } },
      { email: 'd@example.com', subscription: { tier: 'ultra' } }
    ];
    const { reporter, calls } = setup(accounts, async (token) => {
      if (token === 'token-d@example.com') throw new Error('HTTP 503');
      return SUMMARY;
    });
    const reply = await reporter.getAccountQuotas();

    expect(reply.fetchedAt).toBe('2026-11-21T12:00:00.000Z');
    expect(reply.accounts.map((a) => [a.email, a.enabled, a.status, a.tier])).toEqual([
      ['a@example.com', true, 'ok', 'ultra'],
      ['b@example.com', false, 'disabled', null],
      ['c@example.com', true, 'invalid', 'ultra'],
      ['d@example.com', true, 'error', 'ultra']
    ]);
    expect(reply.accounts[0].groups).toHaveLength(2);
    expect('error' in reply.accounts[0]).toBe(false);
    expect(reply.accounts[1].groups).toEqual([]);
    expect(reply.accounts[2].error).toBe('Token revoked');
    expect(reply.accounts[3].error).toBe('HTTP 503');
    expect(reply.accounts[3].groups).toEqual([]);
    expect(calls.map((c) => c.projectId), 'only enabled, valid accounts are fetched').toEqual([
      'project-a@example.com',
      'project-d@example.com'
    ]);

    const text = JSON.stringify(reply);
    expect(text.includes('secret') || text.includes('token-') || text.includes('project-'), `reply leaks a secret: ${text}`).toBe(false);
  });

  it('shortens a long error message', async () => {
    const { reporter } = setup([{ email: 'a@example.com' }], async () => {
      throw new Error('x'.repeat(500));
    });
    const reply = await reporter.getAccountQuotas();
    expect((reply.accounts[0].error ?? '').length).toBeLessThanOrEqual(121);
  });

  it('reports a tier that is not known as null', async () => {
    const { reporter } = setup([{ email: 'a@example.com' }]);
    const reply = await reporter.getAccountQuotas();
    expect(reply.accounts[0].tier).toBeNull();
  });

  it('reuses results within 60 s and fetches again after', async () => {
    const { reporter, calls, advance } = setup([{ email: 'a@example.com' }, { email: 'b@example.com' }]);
    await reporter.getAccountQuotas();
    expect(calls).toHaveLength(2);

    advance(59_000);
    await Promise.all([reporter.getAccountQuotas(), reporter.getAccountQuotas()]);
    expect(calls, 'cached within 60 s').toHaveLength(2);

    advance(1_000);
    const reply = await reporter.getAccountQuotas();
    expect(calls, 'fetched again at 60 s').toHaveLength(4);
    expect(reply.accounts[0].status).toBe('ok');
  });

  it('caches a failed result too, so a failing account costs one call per minute', async () => {
    const { reporter, calls, advance } = setup([{ email: 'a@example.com' }], async () => {
      throw new Error('HTTP 429');
    });
    await reporter.getAccountQuotas();
    advance(30_000);
    const reply = await reporter.getAccountQuotas();
    expect(calls).toHaveLength(1);
    expect(reply.accounts[0].error).toBe('HTTP 429');
  });

  it('models: sorted keys when the list is fresh, null when unknown or stale, read live past the cache', async () => {
    const fresh = (): string => new Date().toISOString();
    const stale = (): string => new Date(Date.now() - MODEL_LIST_MAX_AGE_MS - 60_000).toISOString();
    const withList: FakeAccount = { email: 'a@example.com', quota: { lastChecked: fresh(), models: { 'gemini-b': {}, 'claude-x': {}, 'gemini-a': {} } } };
    const noQuota: FakeAccount = { email: 'b@example.com' };
    const empty: FakeAccount = { email: 'c@example.com', quota: { lastChecked: fresh(), models: {} } };
    const disabled: FakeAccount = { email: 'd@example.com', enabled: false, quota: { lastChecked: fresh(), models: { z: {}, y: {} } } };
    const invalid: FakeAccount = { email: 'e@example.com', isInvalid: true, quota: { lastChecked: fresh(), models: {} } };
    const old: FakeAccount = { email: 'f@example.com', quota: { lastChecked: stale(), models: { m: {} } } };
    const unchecked: FakeAccount = { email: 'g@example.com', quota: { models: { m: {} } } };
    const { reporter, calls } = setup([withList, noQuota, empty, disabled, invalid, old, unchecked]);
    let reply = await reporter.getAccountQuotas();
    expect(reply.accounts.map((a) => a.models)).toEqual([['claude-x', 'gemini-a', 'gemini-b'], null, null, ['y', 'z'], null, null, null]);

    withList.quota = { lastChecked: withList.quota?.lastChecked, models: { 'gemini-4-neon-pro': {} } };
    reply = await reporter.getAccountQuotas();
    expect(reply.accounts[0].models, 'new list despite cached quota').toEqual(['gemini-4-neon-pro']);
    expect(calls, 'quota still served from cache').toHaveLength(5);
  });

  it('passes a refresh on, and reuses a refreshed reply for a minute', async () => {
    const seen: Array<FetchOptions | undefined> = [];
    const clock = { at: 5_000_000 };
    const accountManager = {
      getAllAccounts: () => [{ email: 'a@example.com', enabled: true }],
      getTokenForAccount: async () => 't',
      getProjectForAccount: async () => 'p'
    };
    const reporter = createReporter({
      accountManager,
      now: () => clock.at,
      fetchSummary: async (_token, _project, options) => {
        seen.push(options);
        return { groups: [] };
      }
    });
    await reporter.getAccountQuotas();
    await reporter.getAccountQuotas({ refresh: true });
    await reporter.getAccountQuotas({ refresh: true });
    expect(seen, 'two loads: the plain one and one refresh').toHaveLength(2);
    expect(seen[1]).toEqual({ refresh: true });
    clock.at += 61_000;
    await reporter.getAccountQuotas();
    expect(seen, 'a plain read after the reply cache expired').toHaveLength(3);
  });
});

// ─── applyQuotaSummaryToModels / getModelQuotas ───────────────────────────────

describe('applyQuotaSummaryToModels', () => {
  it('overlays the 3p 5h pool onto Claude models only', () => {
    const quotas: Record<string, ModelQuota> = {
      'claude-sonnet-5-5-high': { remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' },
      'claude-opus-5-5-high': { remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' },
      'gemini-4-neon-high': { remainingFraction: 0.73, resetTime: '2026-12-03T04:54:00Z' }
    };
    const groups = mapSummary(SUMMARY);
    const merged = overlay(quotas, groups);

    expect(merged['claude-sonnet-5-5-high']).toEqual({ remainingFraction: 0.25, resetTime: '2026-11-21T14:22:04Z' });
    expect(merged['claude-opus-5-5-high']).toEqual({ remainingFraction: 0.25, resetTime: '2026-11-21T14:22:04Z' });
    expect(merged['gemini-4-neon-high'], 'Gemini untouched').toEqual({ remainingFraction: 0.73, resetTime: '2026-12-03T04:54:00Z' });
  });

  it('uses the more constrained window (weekly < fiveHour and 0% tie)', () => {
    const quotas: Record<string, ModelQuota> = {
      'claude-sonnet-5-5-high': { remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' }
    };
    // Non-zero weekly lower than fiveHour -> picks weekly
    const lowWeekly = overlay(quotas, [
      {
        id: '3p',
        name: 'Claude and GPT models',
        windows: {
          fiveHour: { remainingFraction: 0.84, resetTime: '2026-12-03T04:59:00Z' },
          weekly: { remainingFraction: 0.13, resetTime: '2026-12-09T14:00:00Z' }
        }
      }
    ]);
    expect(lowWeekly['claude-sonnet-5-5-high']).toEqual({ remainingFraction: 0.13, resetTime: '2026-12-09T14:00:00Z' });

    // Both exhausted (0% tie) -> prefers weekly resetTime
    const bothZero = overlay(quotas, [
      {
        id: '3p',
        name: 'Claude and GPT models',
        windows: {
          fiveHour: { remainingFraction: 0, resetTime: '2026-12-03T04:59:00Z' },
          weekly: { remainingFraction: 0, resetTime: '2026-12-09T14:00:00Z' }
        }
      }
    ]);
    expect(bothZero['claude-sonnet-5-5-high']).toEqual({ remainingFraction: 0, resetTime: '2026-12-09T14:00:00Z' });
  });

  it('never inflates a stricter per-model Claude quota', () => {
    const quotas: Record<string, ModelQuota> = {
      'claude-opus-5-5-high': { remainingFraction: 0.1, resetTime: '2026-12-03T03:00:00Z' }
    };
    const groups = mapSummary(SUMMARY); // 3p fiveHour = 0.25
    const merged = overlay(quotas, groups);
    expect(merged['claude-opus-5-5-high']).toEqual({ remainingFraction: 0.1, resetTime: '2026-12-03T03:00:00Z' });
  });

  it('matches the Claude group by name fallback and handles a missing 5h window', () => {
    const quotas: Record<string, ModelQuota> = {
      'claude-sonnet-5-5-high': { remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' }
    };
    const groups: MappedGroup[] = [
      {
        id: 'third-party',
        name: 'Claude and GPT models',
        windows: {
          weekly: { remainingFraction: 0.4, resetTime: '2026-12-09T14:00:00Z' }
        }
      }
    ];
    const merged = overlay(quotas, groups);
    expect(merged['claude-sonnet-5-5-high']).toEqual({ remainingFraction: 0.4, resetTime: '2026-12-09T14:00:00Z' });
  });
});

describe('getModelQuotas', () => {
  it('overlays the summary when projectId is set and fails open on a summary error', async () => {
    let summaryMode: 'ok' | 'fail' = 'ok';
    let summaryCalls = 0;

    const deps = {
      fetchAvailableModels: async () => ({
        models: {
          'claude-sonnet-5-5-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' } },
          'gemini-4-neon-high': { quotaInfo: { remainingFraction: 0.73, resetTime: '2026-12-03T04:54:00Z' } }
        }
      }),
      fetchQuotaSummary: async () => {
        summaryCalls++;
        if (summaryMode === 'fail') throw new Error('HTTP 503');
        return SUMMARY;
      }
    };

    // Without projectId, summary is not called
    const noProj = await loadModelQuotas('fake-token', null, deps);
    expect(summaryCalls).toBe(0);
    expect(noProj['claude-sonnet-5-5-high'].remainingFraction).toBe(1);

    // With projectId, Claude quota is overlaid from 3p summary
    const withProj = await loadModelQuotas('fake-token', 'proj-1', deps);
    expect(summaryCalls).toBe(1);
    expect(withProj['claude-sonnet-5-5-high']).toEqual({ remainingFraction: 0.25, resetTime: '2026-11-21T14:22:04Z' });
    expect(withProj['gemini-4-neon-high']).toEqual({ remainingFraction: 0.73, resetTime: '2026-12-03T04:54:00Z' });

    // If retrieveUserQuotaSummary fails, falls back cleanly to fetchAvailableModels
    summaryMode = 'fail';
    const fallback = await loadModelQuotas('fake-token', 'proj-1', deps);
    expect(fallback['claude-sonnet-5-5-high']).toEqual({ remainingFraction: 1, resetTime: '2026-12-03T05:00:00Z' });
  });
});

// ─── Google-side cache and back-off (#435) ────────────────────────────────────

describe('createQuotaSummaryFetcher', () => {
  it('reuses a good summary for 15 minutes, for every caller', async () => {
    const { fetcher, calls, clock } = gate(() => ({ groups: [] }));
    await Promise.all([fetcher('t', 'p1'), fetcher('t', 'p1'), fetcher('t', 'p1')]);
    clock.at += 14 * MIN;
    await fetcher('t', 'p1');
    expect(calls, 'one call for the first 14 minutes').toHaveLength(1);
    clock.at += 2 * MIN;
    await fetcher('t', 'p1');
    expect(calls, 'asked again after 15 minutes').toHaveLength(2);
    await fetcher('t', 'p2');
    expect(calls, 'another account has its own entry').toHaveLength(3);
  });

  it('does not ask an account again for 24 hours after a 401 or 403', async () => {
    const { fetcher, calls, clock } = gate(() => {
      throw failWith(403);
    });
    for (let i = 0; i < 3; i++) {
      await expect(fetcher('t', 'p1')).rejects.toThrow();
    }
    clock.at += 23 * 60 * MIN;
    const error = await fetcher('t', 'p1').then(
      () => null,
      (e: Error) => e
    );
    expect(calls, 'one call in 23 hours').toHaveLength(1);
    expect(error?.message).toMatch(/HTTP 403/);
    expect(error?.message).toMatch(/not asked again/);
    clock.at += 2 * 60 * MIN;
    await fetcher('t', 'p1').then(swallow, swallow);
    expect(calls, 'asked again after 24 hours').toHaveLength(2);
  });

  it('backs off other errors from 15 minutes, doubling up to 6 hours', async () => {
    const { fetcher, calls, clock } = gate(() => {
      throw failWith(503);
    });
    const pauses: number[] = [];
    for (let i = 0; i < 6; i++) {
      await fetcher('t', 'p1').then(swallow, swallow);
      const before = clock.at;
      let waited = 0;
      while (calls.length === i + 1 && waited < 7 * 60 * MIN) {
        clock.at += MIN;
        waited += MIN;
        if (calls.length === i + 1) await fetcher('t', 'p1').then(swallow, swallow);
      }
      pauses.push((clock.at - before) / MIN);
    }
    expect(pauses.slice(0, 5), 'doubling').toEqual([15, 30, 60, 120, 240]);
    expect(pauses[5], `capped at 6 hours: ${pauses[5]}`).toBeLessThanOrEqual(360);
  });

  it('starts the pauses over after a success following errors', async () => {
    const { fetcher, calls, clock } = gate((n) => {
      if (n === 1) throw failWith(500);
      return { groups: [] };
    });
    await fetcher('t', 'p1').then(swallow, swallow);
    clock.at += 16 * MIN;
    await fetcher('t', 'p1');
    expect(calls).toHaveLength(2);
    clock.at += 16 * MIN;
    await fetcher('t', 'p1');
    expect(calls, 'normal 15 minute cadence again').toHaveLength(3);
  });

  it('looks at once on a refresh, but only once a minute per account', async () => {
    const { fetcher, calls, clock } = gate(() => ({ groups: [] }));
    await fetcher('t', 'p1');
    await fetcher('t', 'p1', { refresh: true });
    expect(calls, 'a refresh right after a look is answered from the cache').toHaveLength(1);
    clock.at += 61_000;
    await fetcher('t', 'p1', { refresh: true });
    expect(calls, 'a minute later a refresh asks Google').toHaveLength(2);
    await fetcher('t', 'p1');
    expect(calls, 'and the new answer serves everyone for 15 minutes').toHaveLength(2);
  });

  it('cannot lift the 24 hour pause after a 403 with a refresh, but can retry other errors', async () => {
    const refused = gate(() => {
      throw failWith(403);
    });
    await refused.fetcher('t', 'p1').catch(swallow);
    refused.clock.at += 5 * MIN;
    await refused.fetcher('t', 'p1', { refresh: true }).catch(swallow);
    expect(refused.calls, 'still paused').toHaveLength(1);

    const flaky = gate((n) => {
      if (n === 1) throw failWith(503);
      return { groups: [] };
    });
    await flaky.fetcher('t', 'p1').catch(swallow);
    flaky.clock.at += 5 * MIN;
    await flaky.fetcher('t', 'p1', { refresh: true });
    expect(flaky.calls, 'retried before the 15 minute pause ended').toHaveLength(2);
  });
});

describe('requestQuotaSummary', () => {
  it('does not try the second endpoint after a refusal (4xx but 429)', async () => {
    expect(ANTIGRAVITY_ENDPOINT_FALLBACKS.length, 'needs two endpoints to mean anything').toBeGreaterThan(1);
    const statuses = [403, 429, 503];
    for (const status of statuses) {
      const urls: string[] = [];
      vi.stubGlobal('fetch', async (url: string | URL) => {
        urls.push(String(url));
        return new Response('x', { status });
      });
      await expect(requestSummary('t', 'p')).rejects.toThrow();
      const expected = status === 403 ? 1 : ANTIGRAVITY_ENDPOINT_FALLBACKS.length;
      expect(urls, `status ${status}`).toHaveLength(expected);
    }
  });
});

// ─── Fresh cache ──────────────────────────────────────────────────────────────

describe('createFreshCache', () => {
  it('reuses results, shares loads and limits refreshes', async () => {
    const clock = { at: 0 };
    const cache = createFreshCache({ ttlMs: 5 * MIN, minRefreshMs: MIN, now: () => clock.at });
    let loads = 0;
    const load = async (): Promise<number> => ++loads;
    const [a, b] = await Promise.all([cache.get('k', load), cache.get('k', load)]);
    expect([a, b, loads], 'two callers, one load').toEqual([1, 1, 1]);
    clock.at += 4 * MIN;
    expect(await cache.get('k', load), 'reused within 5 minutes').toBe(1);
    expect(await cache.get('k', load, { refresh: true }), 'a refresh after a minute loads').toBe(2);
    expect(await cache.get('k', load, { refresh: true }), 'but not twice within a minute').toBe(2);
    clock.at += 6 * MIN;
    expect(await cache.get('k', load), 'expired after 5 minutes').toBe(3);
    expect(await cache.get('other', load), 'keys are separate').toBe(4);
  });

  it('keeps a failure only for the short time, and does not repeat a throwing load at once', async () => {
    interface LoadResult {
      error?: string;
      ok?: boolean;
    }
    const clock = { at: 0 };
    const cache = createFreshCache({
      ttlMs: 5 * MIN,
      minRefreshMs: MIN,
      isFailure: (r: LoadResult) => r.error !== undefined,
      now: () => clock.at
    });
    let loads = 0;
    const load = async (): Promise<LoadResult> => (++loads === 1 ? { error: 'x' } : { ok: true });
    await cache.get('k', load);
    clock.at += 30_000;
    expect((await cache.get('k', load)).error, 'failure reused for a short while').toBe('x');
    clock.at += 31_000;
    expect((await cache.get('k', load)).ok, 'and then tried again, long before 5 minutes').toBe(true);

    let throws = 0;
    const boom = async (): Promise<LoadResult> => {
      throws++;
      throw new Error('boom');
    };
    await expect(cache.get('t', boom)).rejects.toThrow();
    await expect(cache.get('t', boom)).rejects.toThrow('boom');
    expect(throws, 'the second call did not load again').toBe(1);
  });
});
