/**
 * The quota check notices a Terms of Service ban.
 *
 * loadCodeAssist and fetchAvailableModels threw ACCOUNT_BANNED inside their
 * own try, and their own catch swallowed it, so the background model-list
 * refresh, /account-limits and /health never marked a banned account: only a
 * chat request did.
 *
 * retrieveUserQuotaSummary is left as it was: its answers are shared by every
 * account on the same project (free accounts share one), so a ban there can't
 * be pinned on one account.
 *
 * Only Google's ToS ban message counts. Other 403s (VALIDATION_REQUIRED, a
 * bare refusal) are not a ban, and a normal answer never clears a saved mark.
 * No test here makes a call that the proxy didn't already make.
 *
 * Tests:
 * 1. tier and model list calls report the ban and stop there
 * 2. other 403s are not a ban
 * 3. refreshAccountQuota marks the account banned (background refresh and /account-limits)
 * 4. the shared quota summary never marks an account
 * 5. a normal answer never clears a saved ban mark
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSubscriptionTier, fetchAvailableModels, getModelQuotas } from '../cloudcode/model-api.js';
import { requestQuotaSummary, createAccountQuotaReporter } from '../cloudcode/quota-summary.js';
import { refreshAccountQuota, ModelCatalogRefresher } from './model-catalog.js';

// ─── Local types ──────────────────────────────────────────────────────────────

interface FakeAccount {
  email: string;
  isInvalid?: boolean;
  invalidReason?: string;
}

interface MarkedAccount {
  email: string;
  reason: string;
}

interface FakeManager {
  marked: MarkedAccount[];
  getAllAccounts(): FakeAccount[];
  getTokenForAccount(): Promise<string>;
  getProjectForAccount(): Promise<string>;
  saveToDisk(): Promise<void>;
  markInvalid(email: string, reason: string): void;
}

interface RouteResult {
  status: number;
  body: string | Record<string, unknown>;
}

interface StatusError extends Error {
  status?: number;
}

interface RefreshResult {
  status: string;
}

interface RefreshAllResult {
  failed: number;
  skipped: number;
}

// The JS modules are not typed; narrow them to the shapes used here.
const loadTier = getSubscriptionTier as (token: string) => Promise<{ tier: string; projectId: string | null }>;
const loadModels = fetchAvailableModels as (token: string, projectId?: string) => Promise<unknown>;
const loadQuotas = getModelQuotas as (
  token: string,
  projectId: string,
  deps: { fetchAvailableModels: () => Promise<unknown>; fetchQuotaSummary: () => Promise<unknown> }
) => Promise<Record<string, { remainingFraction: number } | undefined>>;
const requestSummary = requestQuotaSummary as (token: string, projectId: string) => Promise<unknown>;
const createReporter = createAccountQuotaReporter as unknown as (deps: {
  accountManager: FakeManager;
  fetchSummary: () => Promise<unknown>;
}) => { getAccountQuotas(): Promise<{ accounts: Array<{ status: string }> }> };
const refreshQuota = refreshAccountQuota as (
  manager: FakeManager,
  account: FakeAccount,
  deps?: {
    getSubscriptionTier: () => Promise<{ tier: string; projectId: string }>;
    getModelQuotas: () => Promise<Record<string, { remainingFraction: number; resetTime: null }>>;
  }
) => Promise<RefreshResult>;
const Refresher = ModelCatalogRefresher as unknown as new (
  manager: FakeManager,
  options: { intervalMs: number; staggerMs: number }
) => { refreshAll(): Promise<RefreshAllResult> };

// ─── Fixtures and helpers ─────────────────────────────────────────────────────

const BANNED = 'Account banned — Gemini disabled for Terms of Service violation';

// The 403 body Google sends for a ToS ban (#283)
const TOS_BAN_BODY = JSON.stringify({
  error: {
    code: 403,
    message: 'Gemini has been disabled in this account for violation of Terms of Service. If you believe this is an error, contact gemini-code-assist-user-feedback@google.com.',
    status: 'PERMISSION_DENIED'
  }
});
// What the banned test account gets from retrieveUserQuotaSummary today
const VALIDATION_BODY = JSON.stringify({
  error: {
    code: 403,
    message: 'Verify your account to continue.',
    status: 'PERMISSION_DENIED',
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'VALIDATION_REQUIRED', domain: 'cloudcode-pa.googleapis.com' }]
  }
});

/** Stub global fetch: route(url) -> { status, body }. Returns the list of called URLs. */
function stubFetch(route: (url: string) => RouteResult): string[] {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string | URL) => {
    calls.push(String(url));
    const { status, body } = route(String(url));
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' }
    });
  });
  return calls;
}

const method = (url: string): string => url.split(':').pop() ?? '';
const isBanError = (e: unknown): boolean => e instanceof Error && e.message.startsWith('ACCOUNT_BANNED:');

/** Run a call that is expected to fail and return what it threw (null when it did not throw) */
async function captureError(call: () => Promise<unknown>): Promise<StatusError | null> {
  try {
    await call();
    return null;
  } catch (e) {
    return e as StatusError;
  }
}

function fakeManager(accounts: FakeAccount[]): FakeManager {
  const marked: MarkedAccount[] = [];
  return {
    marked,
    getAllAccounts: () => accounts,
    getTokenForAccount: async () => 'token',
    getProjectForAccount: async () => 'project-1',
    saveToDisk: async () => {},
    markInvalid(email, reason) {
      marked.push({ email, reason });
      const a = accounts.find((x) => x.email === email);
      if (a) {
        a.isInvalid = true;
        a.invalidReason = reason;
      }
    }
  };
}

beforeEach(() => {
  // The tests stub global fetch; an outbound proxy setting would route calls
  // through undici instead, so turn it off for these tests.
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    vi.stubEnv(k, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('quota check notices a ToS ban', () => {
  describe('1. calls report the ban and stop there', () => {
    it('loadCodeAssist ToS 403 -> ACCOUNT_BANNED, second endpoint not asked', async () => {
      const calls = stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
      const err = await captureError(() => loadTier('token'));
      expect(isBanError(err), `expected ACCOUNT_BANNED, got ${err ? err.message : 'no error (default tier)'}`).toBe(true);
      expect(calls, `expected 1 call, got ${calls.length}`).toHaveLength(1);
    });

    it('fetchAvailableModels ToS 403 -> ACCOUNT_BANNED, second endpoint not asked', async () => {
      const calls = stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
      const err = await captureError(() => loadModels('token', 'project-1'));
      expect(isBanError(err), `expected ACCOUNT_BANNED, got ${err ? err.message : 'no error'}`).toBe(true);
      expect(calls, `expected 1 call, got ${calls.length}`).toHaveLength(1);
    });
  });

  describe('2. other 403s are not a ban', () => {
    it('loadCodeAssist VALIDATION_REQUIRED -> default tier, no ban', async () => {
      stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
      const r = await loadTier('token');
      expect(r.tier === 'free' && r.projectId === null, JSON.stringify(r)).toBe(true);
    });

    it('fetchAvailableModels VALIDATION_REQUIRED -> ordinary failure', async () => {
      stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
      const err = await captureError(() => loadModels('token'));
      expect(err, 'expected a failure').not.toBeNull();
      expect(isBanError(err), `expected ordinary failure, got ${err?.message}`).toBe(false);
    });

    it('retrieveUserQuotaSummary VALIDATION_REQUIRED -> HTTP 403, no ban', async () => {
      stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
      const err = await captureError(() => requestSummary('token', 'project-1'));
      expect(err?.message).toBe('HTTP 403');
      expect(err?.status).toBe(403);
    });
  });

  describe('3. refreshAccountQuota marks the account banned', () => {
    it('ban on loadCodeAssist -> banned, model list not asked', async () => {
      const calls = stubFetch((url) =>
        method(url) === 'loadCodeAssist' ? { status: 403, body: TOS_BAN_BODY } : { status: 200, body: { models: {} } }
      );
      const account: FakeAccount = { email: 'a@example.com' };
      const am = fakeManager([account]);
      const r = await refreshQuota(am, account);
      expect(r.status, JSON.stringify(r)).toBe('banned');
      expect(am.marked, JSON.stringify(am.marked)).toHaveLength(1);
      expect(am.marked[0].reason).toBe(BANNED);
      expect(
        calls.some((u) => method(u) === 'fetchAvailableModels'),
        'no model-list call after a ban'
      ).toBe(false);
    });

    it('ban on fetchAvailableModels -> banned', async () => {
      stubFetch((url) =>
        method(url) === 'loadCodeAssist'
          ? { status: 200, body: { cloudaicompanionProject: 'project-1', currentTier: { id: 'free-tier' } } }
          : { status: 403, body: TOS_BAN_BODY }
      );
      const account: FakeAccount = { email: 'b@example.com' };
      const am = fakeManager([account]);
      const r = await refreshQuota(am, account);
      expect(r.status, JSON.stringify(r)).toBe('banned');
      expect(am.marked, JSON.stringify(am.marked)).toHaveLength(1);
    });

    it('VALIDATION_REQUIRED on both -> error, not marked', async () => {
      stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
      const account: FakeAccount = { email: 'c@example.com' };
      const am = fakeManager([account]);
      const r = await refreshQuota(am, account);
      expect(r.status, JSON.stringify(r)).toBe('error');
      expect(am.marked, 'not marked').toHaveLength(0);
      expect(account.isInvalid, 'not marked').toBeFalsy();
    });

    it('background refresher marks a banned account', async () => {
      stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
      const account: FakeAccount = { email: 'd@example.com' };
      const am = fakeManager([account]);
      const refresher = new Refresher(am, { intervalMs: 0, staggerMs: 0 });
      const r = await refresher.refreshAll();
      expect(r.failed, JSON.stringify(r)).toBe(1);
      expect(account.isInvalid, 'marked banned').toBe(true);
      expect(account.invalidReason, 'marked banned').toBe(BANNED);
    });
  });

  describe('4. the shared quota summary never marks an account', () => {
    it('retrieveUserQuotaSummary ToS 403 -> plain HTTP 403, one call', async () => {
      const calls = stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
      const err = await captureError(() => requestSummary('token', 'project-1'));
      expect(err?.message).toBe('HTTP 403');
      expect(isBanError(err)).toBe(false);
      expect(calls, `expected 1 call, got ${calls.length}`).toHaveLength(1);
    });

    it('/v1/account-quotas reporter: a refused summary is an error, not a mark', async () => {
      const account: FakeAccount = { email: 'e@example.com' };
      const am = fakeManager([account]);
      const reporter = createReporter({
        accountManager: am,
        fetchSummary: async () => {
          throw Object.assign(new Error('HTTP 403'), { status: 403 });
        }
      });
      const reply = await reporter.getAccountQuotas();
      expect(am.marked, 'not marked').toHaveLength(0);
      expect(account.isInvalid, 'not marked').toBeFalsy();
      expect(reply.accounts[0].status, JSON.stringify(reply.accounts[0])).toBe('error');
    });

    it('a failed summary overlay still falls back to the model list', async () => {
      const q = await loadQuotas('token', 'project-1', {
        fetchAvailableModels: async () => ({ models: { 'claude-sonnet-4-6': { quotaInfo: { remainingFraction: 1 } } } }),
        fetchQuotaSummary: async () => {
          throw Object.assign(new Error('HTTP 403'), { status: 403 });
        }
      });
      expect(q['claude-sonnet-4-6']?.remainingFraction, JSON.stringify(q)).toBe(1);
    });
  });

  describe('5. a normal answer never clears a saved ban', () => {
    it('refreshAccountQuota with good answers leaves the mark alone', async () => {
      const account: FakeAccount = { email: 'g@example.com', isInvalid: true, invalidReason: BANNED };
      const am = fakeManager([account]);
      const r = await refreshQuota(am, account, {
        getSubscriptionTier: async () => ({ tier: 'free', projectId: 'project-1' }),
        getModelQuotas: async () => ({ 'gemini-3-flash': { remainingFraction: 1, resetTime: null } })
      });
      expect(r.status, JSON.stringify(r)).toBe('ok');
      expect(account.isInvalid, 'mark kept').toBe(true);
      expect(account.invalidReason, 'mark kept').toBe(BANNED);
    });

    it('background refresher skips a banned account (no Google call)', async () => {
      const calls = stubFetch(() => ({ status: 200, body: {} }));
      const account: FakeAccount = { email: 'h@example.com', isInvalid: true, invalidReason: BANNED };
      const am = fakeManager([account]);
      const refresher = new Refresher(am, { intervalMs: 0, staggerMs: 0 });
      const r = await refresher.refreshAll();
      expect(r.skipped, `${JSON.stringify(r)} calls=${calls.length}`).toBe(1);
      expect(calls, `${JSON.stringify(r)} calls=${calls.length}`).toHaveLength(0);
      expect(account.isInvalid, 'mark kept').toBe(true);
    });
  });
});
