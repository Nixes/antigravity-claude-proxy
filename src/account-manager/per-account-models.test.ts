/**
 * Per-account model availability (#420)
 *
 * Accounts on different tiers offer different models. A model that only some
 * accounts list in quota.models must be routed only to those accounts, and
 * "all rate-limited" must only consider them. Everything fails open when no
 * account has quota data for the model.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    accountOffersModel,
    anyAccountOffersModel,
    isAllRateLimited,
    getAvailableAccounts,
} from './rate-limits.js';
import { StickyStrategy } from './strategies/sticky-strategy.js';
import { RoundRobinStrategy } from './strategies/round-robin-strategy.js';
import { HybridStrategy } from './strategies/hybrid-strategy.js';
import { ModelCatalogRefresher, refreshAccountQuota } from './model-catalog.js';

interface ModelRateLimit {
    isRateLimited: boolean;
    resetTime: number;
}

interface ModelQuotaEntry {
    remainingFraction: number;
    resetTime?: number | null;
}

interface AccountQuota {
    models: Record<string, ModelQuotaEntry>;
    lastChecked: number | string | null | undefined;
}

interface TestAccount {
    email: string;
    enabled?: boolean;
    isInvalid?: boolean;
    modelRateLimits: Record<string, ModelRateLimit>;
    quota: AccountQuota;
    subscription?: { tier: string };
}

interface SelectionResult {
    account: TestAccount | null;
    index: number;
}

interface AccountSelector {
    setAllAccounts(accounts: TestAccount[]): void;
    selectAccount(accounts: TestAccount[], modelId: string, options?: { currentIndex: number }): SelectionResult;
}

interface ManagerCalls {
    tokens: string[];
    saves: number;
    invalid: string[];
}

interface FakeManagerOptions {
    tokenFails?: string[];
}

interface FakeManager {
    calls: ManagerCalls;
    getAllAccounts: () => TestAccount[];
    getTokenForAccount: (acc: TestAccount) => Promise<string>;
    saveToDisk: () => Promise<void>;
    markInvalid: (email: string) => void;
}

interface FetchLogEntry {
    email: string;
    at: number;
}

type Catalog = Record<string, string[] | Error>;

const CARBON = 'gemini-4-carbon-high';
const SHARED = 'gemini-3-flash';

function quota(models: string[]): AccountQuota {
    const out: Record<string, ModelQuotaEntry> = {};
    for (const m of models) out[m] = { remainingFraction: 0.9, resetTime: null };
    return { models: out, lastChecked: Date.now() };
}

function makeAccounts(): TestAccount[] {
    return [
        { email: 'ultra-1@test', enabled: true, modelRateLimits: {}, quota: quota([CARBON, SHARED]) },
        { email: 'ultra-2@test', enabled: true, modelRateLimits: {}, quota: quota([CARBON, SHARED]) },
        { email: 'pro-1@test', enabled: true, modelRateLimits: {}, quota: quota([SHARED]) },
        { email: 'pro-2@test', enabled: true, modelRateLimits: {}, quota: quota([SHARED]) },
    ];
}

const limited = (): ModelRateLimit => ({ isRateLimited: true, resetTime: Date.now() + 60_000 });

describe('accountOffersModel', () => {
    it('is true for accounts that list the model', () => {
        const a = makeAccounts();
        expect(accountOffersModel(a, a[0], CARBON)).toBeTruthy();
        expect(accountOffersModel(a, a[2], CARBON)).toBeFalsy(); // pro account must not be offered Carbon
        expect(accountOffersModel(a, a[2], SHARED)).toBeTruthy();
    });

    it('fails open for an account without quota data', () => {
        const a = makeAccounts();
        a[2].quota = { models: {}, lastChecked: null };
        expect(accountOffersModel(a, a[2], CARBON)).toBeTruthy();
    });

    it('fails open when no account lists the model', () => {
        const a = makeAccounts();
        expect(accountOffersModel(a, a[2], 'gemini-9-new')).toBeTruthy();
    });

    it('an old saved list does not leave an account out', () => {
        // pro-1's refresh has been failing for two days, so its saved list may be out of date
        const a = makeAccounts();
        a[2].quota.lastChecked = Date.now() - 2 * 24 * 60 * 60 * 1000;
        // an account with only an old list must fail open
        expect(accountOffersModel(a, a[2], CARBON)).toBeTruthy();
        // a recent list still counts
        a[2].quota.lastChecked = Date.now() - 60 * 1000;
        // a recent list still excludes the account
        expect(accountOffersModel(a, a[2], CARBON)).toBeFalsy();
    });

    it('old lists on other accounts do not exclude anyone', () => {
        // Only ultra accounts list Carbon, and their lists are old: fail open for pro-1
        const a = makeAccounts();
        a[0].quota.lastChecked = Date.now() - 2 * 24 * 60 * 60 * 1000;
        a[1].quota.lastChecked = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
        // nobody lists it in a recent list, so fail open
        expect(accountOffersModel(a, a[2], CARBON)).toBeTruthy();
    });

    it('a list without lastChecked is not used', () => {
        const a = makeAccounts();
        delete (a[2].quota as Partial<AccountQuota>).lastChecked;
        expect(accountOffersModel(a, a[2], CARBON)).toBeTruthy();
    });

    it('ignores disabled/invalid accounts as the only listers', () => {
        const a = makeAccounts();
        a[0].enabled = false;
        a[1].isInvalid = true;
        // nobody usable lists it, so fail open
        expect(accountOffersModel(a, a[2], CARBON)).toBeTruthy();
    });
});

describe('anyAccountOffersModel', () => {
    it('is true when some usable account lists it', () => {
        const a = makeAccounts();
        expect(anyAccountOffersModel(a, CARBON)).toBeTruthy();
        expect(anyAccountOffersModel(a, 'gemini-9-new')).toBeFalsy();
        a[0].enabled = false;
        a[1].enabled = false;
        // disabled accounts do not count
        expect(anyAccountOffersModel(a, CARBON)).toBeFalsy();
    });
});

describe('getAvailableAccounts', () => {
    it('returns only Carbon accounts for Carbon, all for shared model', () => {
        const a = makeAccounts();
        const carbon = (getAvailableAccounts(a, CARBON) as TestAccount[]).map((x) => x.email);
        expect(carbon).toHaveLength(2);
        expect(carbon.every((e) => e.startsWith('ultra'))).toBe(true);
        expect(getAvailableAccounts(a, SHARED)).toHaveLength(4);
    });
});

describe('isAllRateLimited', () => {
    it('is true when every account that offers the model is limited', () => {
        const a = makeAccounts();
        a[0].modelRateLimits[CARBON] = limited();
        a[1].modelRateLimits[CARBON] = limited();
        // should wait for the Carbon reset, not use a pro account
        expect(isAllRateLimited(a, CARBON)).toBeTruthy();
        expect(isAllRateLimited(a, SHARED)).toBeFalsy();
    });

    it('is false while one Carbon account is free', () => {
        const a = makeAccounts();
        a[0].modelRateLimits[CARBON] = limited();
        expect(isAllRateLimited(a, CARBON)).toBeFalsy();
    });
});

const strategies: Array<[string, new () => AccountSelector]> = [
    ['Sticky', StickyStrategy],
    ['RoundRobin', RoundRobinStrategy],
    ['Hybrid', HybridStrategy],
];

describe.each(strategies)('%s strategy with per-account models', (_name, Strategy) => {
    it('200 Carbon selections only pick Carbon accounts', () => {
        const a = makeAccounts();
        const s = new Strategy();
        s.setAllAccounts(a);
        let idx = 2; // start on a pro account, like the reporter's account 7
        for (let i = 0; i < 200; i++) {
            const r = s.selectAccount(a, CARBON, { currentIndex: idx });
            expect(r.account, 'expected an account').toBeTruthy();
            expect(r.account?.email.startsWith('ultra'), `picked ${r.account?.email}`).toBe(true);
            idx = r.index;
        }
    });

    it('shared model can still use pro accounts', () => {
        const a = makeAccounts();
        a[0].modelRateLimits[SHARED] = limited();
        a[1].modelRateLimits[SHARED] = limited();
        const s = new Strategy();
        s.setAllAccounts(a);
        const r = s.selectAccount(a, SHARED, { currentIndex: 0 });
        expect(r.account, 'expected an account').toBeTruthy();
        expect(r.account?.email.startsWith('pro'), `picked ${r.account?.email}`).toBe(true);
    });

    it('no Carbon account free -> no pro account picked', () => {
        const a = makeAccounts();
        a[0].modelRateLimits[CARBON] = limited();
        a[1].modelRateLimits[CARBON] = limited();
        const s = new Strategy();
        s.setAllAccounts(a);
        const r = s.selectAccount(a, CARBON, { currentIndex: 2 });
        expect(!r.account || r.account.email.startsWith('ultra'), `picked ${r.account?.email}`).toBe(true);
    });
});

describe('strategy without setAllAccounts', () => {
    it('keeps old behaviour (fails open)', () => {
        const a = makeAccounts();
        const s = new RoundRobinStrategy() as unknown as AccountSelector;
        const r = s.selectAccount(a, CARBON, { currentIndex: 1 });
        expect(r.account, 'expected an account').toBeTruthy();
    });
});

// ---- Background model-list refresh (no dashboard needed) ----

function fakeManager(accounts: TestAccount[], opts: FakeManagerOptions = {}): FakeManager {
    const calls: ManagerCalls = { tokens: [], saves: 0, invalid: [] };
    return {
        calls,
        getAllAccounts: () => accounts,
        getTokenForAccount: async (acc) => {
            calls.tokens.push(acc.email);
            if (opts.tokenFails?.includes(acc.email)) throw new Error('token refresh failed');
            return 'tok-' + acc.email;
        },
        saveToDisk: async () => {
            calls.saves++;
        },
        markInvalid: (email) => {
            calls.invalid.push(email);
            const a = accounts.find((x) => x.email === email);
            if (a) a.isInvalid = true;
        },
    };
}

function fakeDeps(catalog: Catalog, log: FetchLogEntry[] = []) {
    return {
        getSubscriptionTier: async (token: string) => ({ tier: 'pro', projectId: 'p-' + token }),
        getModelQuotas: async (token: string) => {
            const email = token.replace('tok-', '');
            log.push({ email, at: Date.now() });
            const entry = catalog[email];
            if (entry instanceof Error) throw entry;
            return Object.fromEntries(entry.map((m) => [m, { remainingFraction: 1, resetTime: null }]));
        },
    };
}

const bare = (email: string, extra: Partial<TestAccount> = {}): TestAccount => ({
    email,
    enabled: true,
    modelRateLimits: {},
    quota: { models: {}, lastChecked: null },
    ...extra,
});

describe('ModelCatalogRefresher', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('refreshAll fills quota.models for every account, so routing works without the dashboard', async () => {
        const accounts = [bare('ultra-1@test'), bare('pro-1@test')];
        const mgr = fakeManager(accounts);
        const r = new ModelCatalogRefresher(mgr, {
            staggerMs: 0,
            deps: fakeDeps({ 'ultra-1@test': [CARBON, SHARED], 'pro-1@test': [SHARED] }),
        });
        // Before: no lists, everything fails open
        expect(accountOffersModel(accounts, accounts[1], CARBON), 'fails open before refresh').toBeTruthy();
        const res = await r.refreshAll();
        expect(res.refreshed).toBe(2);
        expect(res.failed).toBe(0);
        expect(CARBON in accounts[0].quota.models).toBe(true);
        expect(CARBON in accounts[1].quota.models).toBe(false);
        expect(accounts[0].subscription?.tier).toBe('pro');
        // pro account excluded after refresh
        expect(accountOffersModel(accounts, accounts[1], CARBON)).toBeFalsy();
        // Carbon valid after refresh
        expect(anyAccountOffersModel(accounts, CARBON)).toBeTruthy();
        expect(mgr.calls.saves, 'saved to disk').toBe(2);
    });

    it('refreshAll skips disabled, invalid and fresh accounts', async () => {
        const fresh: AccountQuota = { models: { [SHARED]: { remainingFraction: 1 } }, lastChecked: Date.now() };
        const accounts = [
            bare('a@test', { enabled: false }),
            bare('b@test', { isInvalid: true }),
            bare('c@test', { quota: fresh }),
            bare('d@test'),
        ];
        const mgr = fakeManager(accounts);
        const r = new ModelCatalogRefresher(mgr, { staggerMs: 0, deps: fakeDeps({ 'd@test': [SHARED] }) });
        const res = await r.refreshAll();
        expect(res.refreshed).toBe(1);
        expect(res.skipped).toBe(3);
        expect(mgr.calls.tokens.join()).toBe('d@test');
    });

    it('refreshAll fails open: a failed fetch keeps the old list and does not throw', async () => {
        const old: AccountQuota = { models: { [CARBON]: { remainingFraction: 1 } }, lastChecked: 1 };
        const accounts = [bare('a@test', { quota: old }), bare('b@test')];
        const mgr = fakeManager(accounts, { tokenFails: ['b@test'] });
        const r = new ModelCatalogRefresher(mgr, {
            staggerMs: 0,
            deps: fakeDeps({ 'a@test': new Error('Google down') }),
        });
        const res = await r.refreshAll();
        expect(res.failed).toBe(2);
        expect(res.refreshed).toBe(0);
        expect(accounts[0].quota, 'old list kept').toBe(old);
        // still no list, routing fails open
        expect(Object.keys(accounts[1].quota.models)).toHaveLength(0);
    });

    it('refreshAll marks a banned account invalid', async () => {
        const accounts = [bare('banned@test')];
        const mgr = fakeManager(accounts);
        const r = new ModelCatalogRefresher(mgr, {
            staggerMs: 0,
            deps: fakeDeps({ 'banned@test': new Error('ACCOUNT_BANNED: disabled') }),
        });
        await r.refreshAll();
        expect(mgr.calls.invalid.join()).toBe('banned@test');
    });

    it('refreshAll waits between accounts and runs one pass at a time', async () => {
        vi.useFakeTimers();
        const accounts = [bare('a@test'), bare('b@test'), bare('c@test')];
        const log: FetchLogEntry[] = [];
        const mgr = fakeManager(accounts);
        const r = new ModelCatalogRefresher(mgr, {
            staggerMs: 60,
            deps: fakeDeps({ 'a@test': [SHARED], 'b@test': [SHARED], 'c@test': [SHARED] }, log),
        });
        const both = Promise.all([r.refreshAll(), r.refreshAll()]);
        await vi.advanceTimersByTimeAsync(500);
        const [x, y] = await both;
        // second call shares the running pass
        expect(x).toBe(y);
        expect(log, `fetched ${log.length} times`).toHaveLength(3);
        // calls are staggered
        expect(log[1].at - log[0].at).toBeGreaterThanOrEqual(50);
        expect(log[2].at - log[1].at).toBeGreaterThanOrEqual(50);
    });

    it('refreshAccountQuota returns the same shape /account-limits uses', async () => {
        const acc = bare('a@test');
        const r = await refreshAccountQuota(fakeManager([acc]), acc, fakeDeps({ 'a@test': [SHARED] }));
        expect(r.status).toBe('ok');
        expect(r.quotas && SHARED in r.quotas).toBe(true);
    });

    it('start() runs a first pass by itself and stop() clears timers', async () => {
        vi.useFakeTimers();
        const accounts = [bare('a@test')];
        const mgr = fakeManager(accounts);
        const r = new ModelCatalogRefresher(mgr, {
            staggerMs: 0,
            initialDelayMs: 10,
            intervalMs: 60_000,
            deps: fakeDeps({ 'a@test': [SHARED] }),
        });
        r.start();
        await vi.advanceTimersByTimeAsync(80);
        r.stop();
        // first pass ran without anyone calling /account-limits
        expect(SHARED in accounts[0].quota.models).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
});
