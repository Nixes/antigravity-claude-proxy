/**
 * Account selection strategies - unit tests
 *
 * Covers the strategy pattern implementation for account selection:
 * - HealthTracker: health score tracking with passive recovery
 * - TokenBucketTracker: token bucket rate limiting
 * - QuotaTracker: quota freshness and scoring
 * - BaseStrategy / StickyStrategy / RoundRobinStrategy / HybridStrategy
 * - Strategy factory: createStrategy, isValidStrategy, getStrategyLabel
 * - Rate limit helpers: isAllRateLimited, getMinWaitTimeMs
 *
 * Date is faked with a fixed system time so token regeneration (which is
 * driven by Date.now()) cannot introduce timing flakiness.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealthTracker } from './trackers/health-tracker.js';
import { TokenBucketTracker } from './trackers/token-bucket-tracker.js';
import { QuotaTracker } from './trackers/quota-tracker.js';
import { StickyStrategy } from './sticky-strategy.js';
import { RoundRobinStrategy } from './round-robin-strategy.js';
import { HybridStrategy } from './hybrid-strategy.js';
import { BaseStrategy } from './base-strategy.js';
import {
    createStrategy,
    isValidStrategy,
    getStrategyLabel,
    STRATEGY_NAMES,
    DEFAULT_STRATEGY,
} from './index.js';
import { isAllRateLimited, getMinWaitTimeMs } from '../rate-limits.js';

interface ModelRateLimit {
    isRateLimited: boolean;
    resetTime: number;
}

interface ModelQuota {
    remainingFraction: number;
}

interface AccountQuota {
    models?: Record<string, ModelQuota>;
    lastChecked?: number;
}

interface MockAccount {
    email: string;
    enabled?: boolean;
    isInvalid?: boolean;
    lastUsed?: number;
    modelRateLimits?: Record<string, ModelRateLimit>;
    quota?: AccountQuota;
}

const FIXED_NOW = new Date('2026-01-01T12:00:00.000Z').getTime();

/** Helper to create mock accounts, staggered by one minute of last use. */
function createMockAccounts(count = 3, options: Partial<MockAccount> = {}): MockAccount[] {
    return Array.from({ length: count }, (_, i) => ({
        email: `account${i + 1}@example.com`,
        enabled: true,
        isInvalid: false,
        lastUsed: Date.now() - i * 60000,
        modelRateLimits: {},
        ...options,
    }));
}

/** Minimal concrete strategy for exercising BaseStrategy helpers. */
class TestStrategy extends BaseStrategy {
    selectAccount(): { account: null; index: number } {
        return { account: null, index: 0 };
    }
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_NOW);
});

afterEach(() => {
    vi.useRealTimers();
});

describe('HealthTracker', () => {
    it('initial score is 70 by default', () => {
        const tracker = new HealthTracker();
        expect(tracker.getScore('new@example.com')).toBe(70);
    });

    it('custom initial score', () => {
        const tracker = new HealthTracker({ initial: 80 });
        expect(tracker.getScore('new@example.com')).toBe(80);
    });

    it('recordSuccess increases score', () => {
        const tracker = new HealthTracker({ initial: 70, successReward: 1 });
        tracker.recordSuccess('test@example.com');
        expect(tracker.getScore('test@example.com')).toBe(71);
    });

    it('recordRateLimit decreases score', () => {
        const tracker = new HealthTracker({ initial: 70, rateLimitPenalty: -10 });
        tracker.recordRateLimit('test@example.com');
        expect(tracker.getScore('test@example.com')).toBe(60);
    });

    it('recordFailure decreases score', () => {
        const tracker = new HealthTracker({ initial: 70, failurePenalty: -20 });
        tracker.recordFailure('test@example.com');
        expect(tracker.getScore('test@example.com')).toBe(50);
    });

    it('score cannot exceed maxScore', () => {
        const tracker = new HealthTracker({ initial: 99, maxScore: 100, successReward: 5 });
        tracker.recordSuccess('test@example.com');
        expect(tracker.getScore('test@example.com')).toBe(100);
    });

    it('score cannot go below 0', () => {
        const tracker = new HealthTracker({ initial: 10, failurePenalty: -50 });
        tracker.recordFailure('test@example.com');
        expect(tracker.getScore('test@example.com')).toBe(0);
    });

    it('isUsable returns true when score >= minUsable', () => {
        const tracker = new HealthTracker({ initial: 50, minUsable: 50 });
        expect(tracker.isUsable('test@example.com')).toBe(true);
    });

    it('isUsable returns false when score < minUsable', () => {
        const tracker = new HealthTracker({ initial: 49, minUsable: 50 });
        expect(tracker.isUsable('test@example.com')).toBe(false);
    });

    it('reset restores initial score', () => {
        const tracker = new HealthTracker({ initial: 70 });
        tracker.recordFailure('test@example.com'); // Score drops
        tracker.reset('test@example.com');
        expect(tracker.getScore('test@example.com')).toBe(70);
    });

    it('clear removes all scores', () => {
        const tracker = new HealthTracker({ initial: 70 });
        tracker.recordSuccess('a@example.com');
        tracker.recordSuccess('b@example.com');
        tracker.clear();
        // After clear, new accounts should get initial score
        expect(tracker.getScore('a@example.com')).toBe(70);
        expect(tracker.getScore('b@example.com')).toBe(70);
    });

    it('getConsecutiveFailures returns 0 for new account', () => {
        const tracker = new HealthTracker();
        expect(tracker.getConsecutiveFailures('new@example.com')).toBe(0);
    });

    it('recordRateLimit increments consecutiveFailures', () => {
        const tracker = new HealthTracker();
        tracker.recordRateLimit('test@example.com');
        expect(tracker.getConsecutiveFailures('test@example.com')).toBe(1);
        tracker.recordRateLimit('test@example.com');
        expect(tracker.getConsecutiveFailures('test@example.com')).toBe(2);
    });

    it('recordFailure increments consecutiveFailures', () => {
        const tracker = new HealthTracker();
        tracker.recordFailure('test@example.com');
        expect(tracker.getConsecutiveFailures('test@example.com')).toBe(1);
    });

    it('recordSuccess resets consecutiveFailures', () => {
        const tracker = new HealthTracker();
        tracker.recordRateLimit('test@example.com');
        tracker.recordRateLimit('test@example.com');
        expect(tracker.getConsecutiveFailures('test@example.com')).toBe(2);
        tracker.recordSuccess('test@example.com');
        expect(tracker.getConsecutiveFailures('test@example.com')).toBe(0);
    });

    it('reset clears consecutiveFailures', () => {
        const tracker = new HealthTracker();
        tracker.recordFailure('test@example.com');
        tracker.recordFailure('test@example.com');
        expect(tracker.getConsecutiveFailures('test@example.com')).toBe(2);
        tracker.reset('test@example.com');
        expect(tracker.getConsecutiveFailures('test@example.com')).toBe(0);
    });
});

describe('TokenBucketTracker', () => {
    it('initial tokens is 50 by default', () => {
        const tracker = new TokenBucketTracker();
        expect(tracker.getTokens('new@example.com')).toBe(50);
    });

    it('custom initial tokens', () => {
        const tracker = new TokenBucketTracker({ initialTokens: 30 });
        expect(tracker.getTokens('new@example.com')).toBe(30);
    });

    it('consume decreases tokens', () => {
        const tracker = new TokenBucketTracker({ initialTokens: 10, maxTokens: 10 });
        const consumed = tracker.consume('test@example.com');
        expect(consumed).toBe(true);
        expect(tracker.getTokens('test@example.com')).toBe(9);
    });

    it('consume fails when no tokens', () => {
        const tracker = new TokenBucketTracker({ initialTokens: 0, maxTokens: 10 });
        expect(tracker.consume('test@example.com')).toBe(false);
    });

    it('hasTokens returns true when tokens > 0', () => {
        const tracker = new TokenBucketTracker({ initialTokens: 1 });
        expect(tracker.hasTokens('test@example.com')).toBe(true);
    });

    it('hasTokens returns false when tokens < 1', () => {
        const tracker = new TokenBucketTracker({ initialTokens: 0 });
        expect(tracker.hasTokens('test@example.com')).toBe(false);
    });

    it('refund increases tokens', () => {
        const tracker = new TokenBucketTracker({ initialTokens: 5, maxTokens: 10 });
        tracker.consume('test@example.com'); // 5 -> 4
        tracker.refund('test@example.com'); // 4 -> 5
        expect(tracker.getTokens('test@example.com')).toBe(5);
    });

    it('refund cannot exceed maxTokens', () => {
        const tracker = new TokenBucketTracker({ initialTokens: 10, maxTokens: 10 });
        tracker.refund('test@example.com');
        expect(tracker.getTokens('test@example.com')).toBe(10);
    });

    it('getMaxTokens returns configured max', () => {
        const tracker = new TokenBucketTracker({ maxTokens: 100 });
        expect(tracker.getMaxTokens()).toBe(100);
    });

    it('reset restores initial tokens', () => {
        const tracker = new TokenBucketTracker({ initialTokens: 50, maxTokens: 50 });
        tracker.consume('test@example.com');
        tracker.consume('test@example.com');
        tracker.reset('test@example.com');
        expect(tracker.getTokens('test@example.com')).toBe(50);
    });
});

describe('QuotaTracker', () => {
    it('getQuotaFraction returns null for missing data', () => {
        const tracker = new QuotaTracker();
        const account: MockAccount = { email: 'test@example.com' };
        expect(tracker.getQuotaFraction(account, 'model')).toBeNull();
    });

    it('getQuotaFraction returns correct value', () => {
        const tracker = new QuotaTracker();
        const account: MockAccount = {
            email: 'test@example.com',
            quota: {
                models: { model: { remainingFraction: 0.75 } },
                lastChecked: Date.now(),
            },
        };
        expect(tracker.getQuotaFraction(account, 'model')).toBe(0.75);
    });

    it('isQuotaFresh returns false when no lastChecked', () => {
        const tracker = new QuotaTracker();
        const account: MockAccount = { email: 'test@example.com' };
        expect(tracker.isQuotaFresh(account)).toBe(false);
    });

    it('isQuotaFresh returns true for recent data', () => {
        const tracker = new QuotaTracker({ staleMs: 300000 }); // 5 min
        const account: MockAccount = {
            email: 'test@example.com',
            quota: { lastChecked: Date.now() - 60000 }, // 1 min ago
        };
        expect(tracker.isQuotaFresh(account)).toBe(true);
    });

    it('isQuotaFresh returns false for stale data', () => {
        const tracker = new QuotaTracker({ staleMs: 300000 }); // 5 min
        const account: MockAccount = {
            email: 'test@example.com',
            quota: { lastChecked: Date.now() - 600000 }, // 10 min ago
        };
        expect(tracker.isQuotaFresh(account)).toBe(false);
    });

    it('isQuotaCritical returns false for unknown quota', () => {
        const tracker = new QuotaTracker({ criticalThreshold: 0.05 });
        const account: MockAccount = { email: 'test@example.com' };
        expect(tracker.isQuotaCritical(account, 'model')).toBe(false);
    });

    it('isQuotaCritical returns true when quota <= threshold', () => {
        const tracker = new QuotaTracker({ criticalThreshold: 0.05 });
        const account: MockAccount = {
            email: 'test@example.com',
            quota: {
                models: { model: { remainingFraction: 0.04 } },
                lastChecked: Date.now(),
            },
        };
        expect(tracker.isQuotaCritical(account, 'model')).toBe(true);
    });

    it('isQuotaCritical returns false when quota > threshold', () => {
        const tracker = new QuotaTracker({ criticalThreshold: 0.05 });
        const account: MockAccount = {
            email: 'test@example.com',
            quota: {
                models: { model: { remainingFraction: 0.1 } },
                lastChecked: Date.now(),
            },
        };
        expect(tracker.isQuotaCritical(account, 'model')).toBe(false);
    });

    it('isQuotaCritical returns false for stale data', () => {
        const tracker = new QuotaTracker({ criticalThreshold: 0.05, staleMs: 300000 });
        const account: MockAccount = {
            email: 'test@example.com',
            quota: {
                models: { model: { remainingFraction: 0.01 } },
                lastChecked: Date.now() - 600000, // 10 min ago (stale)
            },
        };
        expect(tracker.isQuotaCritical(account, 'model')).toBe(false);
    });

    it('isQuotaLow returns true for low but not critical quota', () => {
        const tracker = new QuotaTracker({ lowThreshold: 0.1, criticalThreshold: 0.05 });
        const account: MockAccount = {
            email: 'test@example.com',
            quota: {
                models: { model: { remainingFraction: 0.08 } },
                lastChecked: Date.now(),
            },
        };
        expect(tracker.isQuotaLow(account, 'model')).toBe(true);
    });

    it('isQuotaLow returns false for critical quota', () => {
        const tracker = new QuotaTracker({ lowThreshold: 0.1, criticalThreshold: 0.05 });
        const account: MockAccount = {
            email: 'test@example.com',
            quota: {
                models: { model: { remainingFraction: 0.03 } },
                lastChecked: Date.now(),
            },
        };
        expect(tracker.isQuotaLow(account, 'model')).toBe(false);
    });

    it('getScore returns unknownScore for missing quota', () => {
        const tracker = new QuotaTracker({ unknownScore: 50 });
        const account: MockAccount = { email: 'test@example.com' };
        expect(tracker.getScore(account, 'model')).toBe(50);
    });

    it('getScore returns 0-100 based on fraction', () => {
        const tracker = new QuotaTracker();
        const account: MockAccount = {
            email: 'test@example.com',
            quota: {
                models: { model: { remainingFraction: 0.75 } },
                lastChecked: Date.now(),
            },
        };
        expect(tracker.getScore(account, 'model')).toBe(75);
    });

    it('getScore applies penalty for stale data', () => {
        const tracker = new QuotaTracker({ staleMs: 300000 });
        const account: MockAccount = {
            email: 'test@example.com',
            quota: {
                models: { model: { remainingFraction: 1.0 } },
                lastChecked: Date.now() - 600000, // 10 min ago
            },
        };
        expect(tracker.getScore(account, 'model')).toBe(90);
    });
});

describe('BaseStrategy', () => {
    it('cannot be instantiated directly', () => {
        expect(() => new BaseStrategy()).toThrow(/abstract/);
    });

    it('isAccountUsable returns false for null account', () => {
        const strategy = new TestStrategy();
        expect(strategy.isAccountUsable(null, 'model')).toBe(false);
    });

    it('isAccountUsable returns false for invalid account', () => {
        const strategy = new TestStrategy();
        const account: MockAccount = { email: 'test@example.com', isInvalid: true };
        expect(strategy.isAccountUsable(account, 'model')).toBe(false);
    });

    it('isAccountUsable returns false for disabled account', () => {
        const strategy = new TestStrategy();
        const account: MockAccount = { email: 'test@example.com', enabled: false };
        expect(strategy.isAccountUsable(account, 'model')).toBe(false);
    });

    it('isAccountUsable returns false for rate-limited model', () => {
        const strategy = new TestStrategy();
        const account: MockAccount = {
            email: 'test@example.com',
            modelRateLimits: {
                'claude-sonnet': {
                    isRateLimited: true,
                    resetTime: Date.now() + 60000, // 1 minute in future
                },
            },
        };
        expect(strategy.isAccountUsable(account, 'claude-sonnet')).toBe(false);
    });

    it('isAccountUsable returns true for expired rate limit', () => {
        const strategy = new TestStrategy();
        const account: MockAccount = {
            email: 'test@example.com',
            modelRateLimits: {
                'claude-sonnet': {
                    isRateLimited: true,
                    resetTime: Date.now() - 1000, // 1 second in past
                },
            },
        };
        expect(strategy.isAccountUsable(account, 'claude-sonnet')).toBe(true);
    });

    it('getUsableAccounts filters correctly', () => {
        const strategy = new TestStrategy();
        const accounts: MockAccount[] = [
            { email: 'a@example.com', enabled: true },
            { email: 'b@example.com', enabled: false },
            { email: 'c@example.com', enabled: true, isInvalid: true },
            { email: 'd@example.com', enabled: true },
        ];
        const usable = strategy.getUsableAccounts(accounts, 'model');
        expect(usable).toHaveLength(2);
        expect(usable[0].account.email).toBe('a@example.com');
        expect(usable[1].account.email).toBe('d@example.com');
    });
});

describe('StickyStrategy', () => {
    it('returns null for empty accounts', () => {
        const strategy = new StickyStrategy();
        const result = strategy.selectAccount([], 'model', { currentIndex: 0 });
        expect(result.account).toBeNull();
    });

    it('keeps using current account when available', () => {
        const strategy = new StickyStrategy();
        const accounts = createMockAccounts(3);

        const result1 = strategy.selectAccount(accounts, 'model', { currentIndex: 0 });
        expect(result1.account.email).toBe('account1@example.com');
        expect(result1.index).toBe(0);

        const result2 = strategy.selectAccount(accounts, 'model', { currentIndex: 0 });
        expect(result2.account.email).toBe('account1@example.com');
        expect(result2.index).toBe(0);
    });

    it('switches when current account is rate-limited', () => {
        const strategy = new StickyStrategy();
        const accounts = createMockAccounts(3);
        // Rate-limit account1 for 5 minutes (longer than MAX_WAIT)
        accounts[0].modelRateLimits = {
            model: { isRateLimited: true, resetTime: Date.now() + 300000 },
        };

        const result = strategy.selectAccount(accounts, 'model', { currentIndex: 0 });
        expect(result.account.email).toBe('account2@example.com');
        expect(result.index).toBe(1);
    });

    it('returns waitMs when current account has short rate limit', () => {
        const strategy = new StickyStrategy();
        const accounts = createMockAccounts(1); // Only one account
        // Rate-limit for 30 seconds (less than MAX_WAIT of 2 minutes)
        accounts[0].modelRateLimits = {
            model: { isRateLimited: true, resetTime: Date.now() + 30000 },
        };

        const result = strategy.selectAccount(accounts, 'model', { currentIndex: 0 });
        expect(result.account).toBeNull();
        expect(result.waitMs).toBeGreaterThanOrEqual(29000);
        expect(result.waitMs).toBeLessThanOrEqual(31000);
    });

    it('switches when current account is disabled', () => {
        const strategy = new StickyStrategy();
        const accounts = createMockAccounts(3);
        accounts[0].enabled = false;

        const result = strategy.selectAccount(accounts, 'model', { currentIndex: 0 });
        expect(result.account.email).toBe('account2@example.com');
    });

    it('switches when current account is invalid', () => {
        const strategy = new StickyStrategy();
        const accounts = createMockAccounts(3);
        accounts[0].isInvalid = true;

        const result = strategy.selectAccount(accounts, 'model', { currentIndex: 0 });
        expect(result.account.email).toBe('account2@example.com');
    });

    it('wraps around when at end of list', () => {
        const strategy = new StickyStrategy();
        const accounts = createMockAccounts(3);
        accounts[2].isInvalid = true; // Last account invalid

        const result = strategy.selectAccount(accounts, 'model', { currentIndex: 2 });
        expect(result.account.email).toBe('account1@example.com');
        expect(result.index).toBe(0);
    });

    it('clamps invalid currentIndex', () => {
        const strategy = new StickyStrategy();
        const accounts = createMockAccounts(3);

        const result = strategy.selectAccount(accounts, 'model', { currentIndex: 10 });
        expect(result.account.email).toBe('account1@example.com');
        expect(result.index).toBe(0);
    });
});

describe('RoundRobinStrategy', () => {
    it('returns null for empty accounts', () => {
        const strategy = new RoundRobinStrategy();
        const result = strategy.selectAccount([], 'model');
        expect(result.account).toBeNull();
    });

    it('rotates through accounts', () => {
        const strategy = new RoundRobinStrategy();
        const accounts = createMockAccounts(3);

        const r1 = strategy.selectAccount(accounts, 'model');
        const r2 = strategy.selectAccount(accounts, 'model');
        const r3 = strategy.selectAccount(accounts, 'model');
        const r4 = strategy.selectAccount(accounts, 'model');

        // First call starts at cursor 0, looks at (0+1)%3 = 1
        // Then cursor becomes 1, next looks at (1+1)%3 = 2
        // Then cursor becomes 2, next looks at (2+1)%3 = 0
        // Then cursor becomes 0, next looks at (0+1)%3 = 1
        expect(r1.account.email).toBe('account2@example.com');
        expect(r2.account.email).toBe('account3@example.com');
        expect(r3.account.email).toBe('account1@example.com');
        expect(r4.account.email).toBe('account2@example.com');
    });

    it('skips unavailable accounts', () => {
        const strategy = new RoundRobinStrategy();
        const accounts = createMockAccounts(3);
        accounts[1].enabled = false; // Disable account2

        const r1 = strategy.selectAccount(accounts, 'model');
        const r2 = strategy.selectAccount(accounts, 'model');
        const r3 = strategy.selectAccount(accounts, 'model');

        // account2 is skipped
        expect(r1.account.email).toBe('account3@example.com');
        expect(r2.account.email).toBe('account1@example.com');
        expect(r3.account.email).toBe('account3@example.com');
    });

    it('returns null when all accounts unavailable', () => {
        const strategy = new RoundRobinStrategy();
        const accounts = createMockAccounts(3);
        accounts.forEach((a) => {
            a.enabled = false;
        });

        const result = strategy.selectAccount(accounts, 'model');
        expect(result.account).toBeNull();
    });

    it('resetCursor resets position', () => {
        const strategy = new RoundRobinStrategy();
        const accounts = createMockAccounts(3);

        strategy.selectAccount(accounts, 'model'); // Moves cursor
        strategy.selectAccount(accounts, 'model'); // Moves cursor
        strategy.resetCursor();

        const result = strategy.selectAccount(accounts, 'model');
        expect(result.account.email).toBe('account2@example.com');
    });
});

describe('HybridStrategy', () => {
    it('returns null for empty accounts', () => {
        const strategy = new HybridStrategy();
        const result = strategy.selectAccount([], 'model');
        expect(result.account).toBeNull();
    });

    it('selects best scored account', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 70 },
            tokenBucket: { initialTokens: 50, maxTokens: 50 },
        });
        const accounts = createMockAccounts(3);
        // Make account3 older (higher LRU score)
        accounts[2].lastUsed = Date.now() - 3600000; // 1 hour ago

        const result = strategy.selectAccount(accounts, 'model');
        // account3 should win due to higher LRU score
        expect(result.account.email).toBe('account3@example.com');
    });

    it('uses emergency fallback for unhealthy accounts', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 40, minUsable: 50 },
            tokenBucket: { initialTokens: 50, maxTokens: 50 },
        });
        const accounts = createMockAccounts(3);

        // All accounts start with health 40, which is below minUsable 50
        // But emergency fallback should still return an account
        const result = strategy.selectAccount(accounts, 'model');
        expect(result.account).not.toBeNull();
        expect(result.account).toBeDefined();
        // waitMs indicates fallback was used (250ms for emergency)
        expect(result.waitMs).toBeGreaterThanOrEqual(250);
    });

    it('uses last resort fallback for accounts without tokens', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 70 },
            tokenBucket: { initialTokens: 0, maxTokens: 50 },
        });
        const accounts = createMockAccounts(3);

        // No tokens, but last resort fallback should still return an account
        const result = strategy.selectAccount(accounts, 'model');
        expect(result.account).not.toBeNull();
        expect(result.account).toBeDefined();
        // waitMs indicates fallback was used (500ms for lastResort)
        expect(result.waitMs).toBeGreaterThanOrEqual(500);
    });

    it('consumes token on selection', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 70 },
            tokenBucket: { initialTokens: 10, maxTokens: 50 },
        });
        const accounts = createMockAccounts(1);

        strategy.selectAccount(accounts, 'model');
        const tracker = strategy.getTokenBucketTracker();
        // Date is frozen, so no regeneration can occur between consume and read.
        expect(tracker.getTokens(accounts[0].email)).toBe(9);
    });

    it('token regeneration follows the (faked) clock after consumption', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 70 },
            tokenBucket: { initialTokens: 10, maxTokens: 50, tokensPerMinute: 6 },
        });
        const accounts = createMockAccounts(1);

        strategy.selectAccount(accounts, 'model');
        const tracker = strategy.getTokenBucketTracker();
        expect(tracker.getTokens(accounts[0].email)).toBe(9);

        // One minute later, tokensPerMinute (6) tokens have regenerated.
        vi.setSystemTime(FIXED_NOW + 60000);
        expect(tracker.getTokens(accounts[0].email)).toBe(15);
    });

    it('onSuccess increases health', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 70, successReward: 5 },
        });
        const account: MockAccount = { email: 'test@example.com' };

        strategy.onSuccess(account, 'model');
        const tracker = strategy.getHealthTracker();
        expect(tracker.getScore('test@example.com')).toBe(75);
    });

    it('onRateLimit decreases health', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 70, rateLimitPenalty: -10 },
        });
        const account: MockAccount = { email: 'test@example.com' };

        strategy.onRateLimit(account, 'model');
        const tracker = strategy.getHealthTracker();
        expect(tracker.getScore('test@example.com')).toBe(60);
    });

    it('onFailure decreases health and refunds token', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 70, failurePenalty: -20 },
            tokenBucket: { initialTokens: 10, maxTokens: 50 },
        });
        const accounts = createMockAccounts(1);

        // First consume a token
        strategy.selectAccount(accounts, 'model');
        const tokensBefore: number = strategy.getTokenBucketTracker().getTokens(accounts[0].email);

        // Then fail
        strategy.onFailure(accounts[0], 'model');

        const healthTracker = strategy.getHealthTracker();
        const tokenTracker = strategy.getTokenBucketTracker();

        expect(healthTracker.getScore(accounts[0].email)).toBe(50);
        expect(tokenTracker.getTokens(accounts[0].email)).toBe(tokensBefore + 1);
    });

    it('scoring formula weights work correctly', () => {
        // Test that health, tokens, and LRU all contribute to score
        const strategy = new HybridStrategy({
            healthScore: { initial: 100 },
            tokenBucket: { initialTokens: 50, maxTokens: 50 },
            weights: { health: 2, tokens: 5, lru: 0.1 },
        });

        const accounts: MockAccount[] = [
            { email: 'high-health@example.com', enabled: true, lastUsed: Date.now() },
            { email: 'old-account@example.com', enabled: true, lastUsed: Date.now() - 3600000 },
        ];

        // Both have same health and tokens, but old-account has higher LRU
        const result = strategy.selectAccount(accounts, 'model');
        expect(result.account.email).toBe('old-account@example.com');
    });

    it('filters out accounts with critical quota', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 70 },
            tokenBucket: { initialTokens: 50, maxTokens: 50 },
            quota: { criticalThreshold: 0.05, staleMs: 300000 },
        });

        const accounts: MockAccount[] = [
            {
                email: 'critical@example.com',
                enabled: true,
                lastUsed: Date.now() - 3600000, // Older (would normally win LRU)
                quota: {
                    models: { model: { remainingFraction: 0.02 } },
                    lastChecked: Date.now(),
                },
            },
            {
                email: 'healthy@example.com',
                enabled: true,
                lastUsed: Date.now(),
            },
        ];

        const result = strategy.selectAccount(accounts, 'model');
        expect(result.account.email).toBe('healthy@example.com');
    });

    it('prefers higher quota accounts', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 70 },
            tokenBucket: { initialTokens: 50, maxTokens: 50 },
            quota: { weight: 3 },
            weights: { health: 2, tokens: 5, quota: 3, lru: 0.1 },
        });

        // Create accounts with same lastUsed (equal LRU)
        const now = Date.now();
        const accounts: MockAccount[] = [
            {
                email: 'low-quota@example.com',
                enabled: true,
                lastUsed: now,
                quota: {
                    models: { model: { remainingFraction: 0.2 } },
                    lastChecked: now,
                },
            },
            {
                email: 'high-quota@example.com',
                enabled: true,
                lastUsed: now,
                quota: {
                    models: { model: { remainingFraction: 0.8 } },
                    lastChecked: now,
                },
            },
        ];

        const result = strategy.selectAccount(accounts, 'model');
        expect(result.account.email).toBe('high-quota@example.com');
    });

    it('falls back when all accounts have critical quota', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 70 },
            tokenBucket: { initialTokens: 50, maxTokens: 50 },
            quota: { criticalThreshold: 0.05, staleMs: 300000 },
        });

        const accounts: MockAccount[] = [
            {
                email: 'critical1@example.com',
                enabled: true,
                lastUsed: Date.now() - 60000,
                quota: {
                    models: { model: { remainingFraction: 0.02 } },
                    lastChecked: Date.now(),
                },
            },
            {
                email: 'critical2@example.com',
                enabled: true,
                lastUsed: Date.now(),
                quota: {
                    models: { model: { remainingFraction: 0.01 } },
                    lastChecked: Date.now(),
                },
            },
        ];

        // Should fall back and select an account even though all are critical
        const result = strategy.selectAccount(accounts, 'model');
        expect(result.account).not.toBeNull();
    });

    it('getQuotaTracker returns tracker', () => {
        const strategy = new HybridStrategy();
        expect(strategy.getQuotaTracker()).toBeInstanceOf(QuotaTracker);
    });
});

describe('Strategy factory', () => {
    it('createStrategy creates StickyStrategy for "sticky"', () => {
        expect(createStrategy('sticky')).toBeInstanceOf(StickyStrategy);
    });

    it('createStrategy creates RoundRobinStrategy for "round-robin"', () => {
        expect(createStrategy('round-robin')).toBeInstanceOf(RoundRobinStrategy);
    });

    it('createStrategy creates RoundRobinStrategy for "roundrobin"', () => {
        expect(createStrategy('roundrobin')).toBeInstanceOf(RoundRobinStrategy);
    });

    it('createStrategy creates HybridStrategy for "hybrid"', () => {
        expect(createStrategy('hybrid')).toBeInstanceOf(HybridStrategy);
    });

    it('createStrategy falls back to HybridStrategy for unknown strategy', () => {
        expect(createStrategy('unknown')).toBeInstanceOf(HybridStrategy);
    });

    it('createStrategy uses default when null', () => {
        expect(createStrategy(null)).toBeInstanceOf(HybridStrategy);
    });

    it('createStrategy is case-insensitive', () => {
        expect(createStrategy('STICKY')).toBeInstanceOf(StickyStrategy);
        expect(createStrategy('Hybrid')).toBeInstanceOf(HybridStrategy);
        expect(createStrategy('ROUND-ROBIN')).toBeInstanceOf(RoundRobinStrategy);
    });

    it('isValidStrategy returns true for valid strategies', () => {
        expect(isValidStrategy('sticky')).toBe(true);
        expect(isValidStrategy('round-robin')).toBe(true);
        expect(isValidStrategy('hybrid')).toBe(true);
        expect(isValidStrategy('roundrobin')).toBe(true);
    });

    it('isValidStrategy returns false for invalid strategies', () => {
        expect(isValidStrategy('invalid')).toBe(false);
        expect(isValidStrategy('')).toBe(false);
        expect(isValidStrategy(null)).toBe(false);
        expect(isValidStrategy(undefined)).toBe(false);
    });

    it('getStrategyLabel returns correct labels', () => {
        expect(getStrategyLabel('sticky')).toBe('Sticky (Cache Optimized)');
        expect(getStrategyLabel('round-robin')).toBe('Round Robin (Load Balanced)');
        expect(getStrategyLabel('roundrobin')).toBe('Round Robin (Load Balanced)');
        expect(getStrategyLabel('hybrid')).toBe('Hybrid (Smart Distribution)');
    });

    it('getStrategyLabel returns default label for unknown', () => {
        expect(getStrategyLabel('unknown')).toBe('Hybrid (Smart Distribution)');
        expect(getStrategyLabel(null)).toBe('Hybrid (Smart Distribution)');
    });

    it('STRATEGY_NAMES contains all valid strategies', () => {
        expect(STRATEGY_NAMES).toEqual(['sticky', 'round-robin', 'hybrid']);
    });

    it('DEFAULT_STRATEGY is hybrid', () => {
        expect(DEFAULT_STRATEGY).toBe('hybrid');
    });
});

describe('Integration', () => {
    it('Hybrid strategy recovers from rate limits', () => {
        const strategy = new HybridStrategy({
            healthScore: { initial: 70, rateLimitPenalty: -10, minUsable: 50 },
        });
        const accounts = createMockAccounts(2);

        // Rate limit first account multiple times
        for (let i = 0; i < 3; i++) {
            strategy.onRateLimit(accounts[0], 'model');
        }

        // Health of first account should be 40 (below minUsable 50)
        const healthTracker = strategy.getHealthTracker();
        expect(healthTracker.getScore(accounts[0].email)).toBe(40);
        expect(healthTracker.isUsable(accounts[0].email)).toBe(false);

        // Selection should prefer second account
        const result = strategy.selectAccount(accounts, 'model');
        expect(result.account.email).toBe('account2@example.com');
    });

    it('Token exhaustion triggers last resort fallback', () => {
        const strategy = new HybridStrategy({
            tokenBucket: { initialTokens: 2, maxTokens: 10 },
        });
        const accounts = createMockAccounts(1);

        // Consume all tokens
        strategy.selectAccount(accounts, 'model'); // 2 -> 1
        strategy.selectAccount(accounts, 'model'); // 1 -> 0

        // Third request should use last resort fallback (not null)
        const result = strategy.selectAccount(accounts, 'model');
        expect(result.account).not.toBeNull();
        expect(result.account).toBeDefined();
        // waitMs indicates fallback was used (500ms for lastResort)
        expect(result.waitMs).toBeGreaterThanOrEqual(500);
    });

    it('Multi-model rate limiting is independent', () => {
        const strategy = new StickyStrategy();
        const accounts = createMockAccounts(2);

        // Rate limit account1 for model-a only
        accounts[0].modelRateLimits = {
            'model-a': { isRateLimited: true, resetTime: Date.now() + 300000 },
        };

        // model-a should switch to account2
        const resultA = strategy.selectAccount(accounts, 'model-a', { currentIndex: 0 });
        expect(resultA.account.email).toBe('account2@example.com');

        // model-b should still use account1
        const resultB = strategy.selectAccount(accounts, 'model-b', { currentIndex: 0 });
        expect(resultB.account.email).toBe('account1@example.com');
    });
});

describe('Rate limit helpers', () => {
    it('getMinWaitTimeMs ignores disabled accounts when calculating shortest wait', () => {
        const now = Date.now();
        const accounts: MockAccount[] = [
            {
                email: 'disabled@example.com',
                enabled: false,
                modelRateLimits: {
                    'model-a': { isRateLimited: true, resetTime: now + 5000 }, // 5s wait on disabled account
                },
            },
            {
                email: 'enabled@example.com',
                enabled: true,
                modelRateLimits: {
                    'model-a': { isRateLimited: true, resetTime: now + 45000 }, // 45s wait on enabled account
                },
            },
        ];

        const waitMs: number = getMinWaitTimeMs(accounts, 'model-a');
        expect(waitMs).toBeGreaterThanOrEqual(40000);
        expect(waitMs).toBeLessThanOrEqual(46000);
    });

    it('getMinWaitTimeMs ignores invalid accounts when calculating shortest wait', () => {
        const now = Date.now();
        const accounts: MockAccount[] = [
            {
                email: 'invalid@example.com',
                enabled: true,
                isInvalid: true,
                modelRateLimits: {
                    'model-a': { isRateLimited: true, resetTime: now + 5000 },
                },
            },
            {
                email: 'enabled@example.com',
                enabled: true,
                modelRateLimits: {
                    'model-a': { isRateLimited: true, resetTime: now + 60000 },
                },
            },
        ];

        const waitMs: number = getMinWaitTimeMs(accounts, 'model-a');
        expect(waitMs).toBeGreaterThanOrEqual(55000);
        expect(waitMs).toBeLessThanOrEqual(61000);
    });

    it('getMinWaitTimeMs returns 0 when not all accounts are rate-limited', () => {
        const accounts: MockAccount[] = [
            { email: 'ready@example.com', enabled: true },
            {
                email: 'limited@example.com',
                enabled: true,
                modelRateLimits: { 'model-a': { isRateLimited: true, resetTime: Date.now() + 30000 } },
            },
        ];

        expect(getMinWaitTimeMs(accounts, 'model-a')).toBe(0);
    });

    it('isAllRateLimited correctly treats disabled and invalid accounts as unavailable', () => {
        const accounts: MockAccount[] = [
            { email: 'disabled@example.com', enabled: false },
            { email: 'invalid@example.com', enabled: true, isInvalid: true },
            {
                email: 'limited@example.com',
                enabled: true,
                modelRateLimits: { 'model-a': { isRateLimited: true, resetTime: Date.now() + 30000 } },
            },
        ];

        expect(isAllRateLimited(accounts, 'model-a')).toBe(true);
    });
});
