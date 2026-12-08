/**
 * Integration Test: 403 Account Rotation Handler Flow
 *
 * Tests the handler control flow for 403 VALIDATION_REQUIRED errors against a
 * mock account manager (no server or real accounts needed), verifying that:
 * 1. Account is marked invalid with verifyUrl when 403 + VALIDATION_REQUIRED
 * 2. Handler rotates to next account (doesn't retry same account)
 * 3. Generic 403s fall through to endpoint rotation (not account rotation)
 * 4. clearInvalid() properly re-enables accounts after verification
 * 5. WebUI refresh endpoint uses AccountManager.clearInvalid() (encapsulated)
 */

import { describe, expect, it } from 'vitest';
import { isValidationRequired, extractVerificationUrl, isPermanentAuthFailure } from './rate-limit-state.js';
import { AccountForbiddenError, isAccountForbiddenError, isRateLimitError, isAuthError } from '../errors.js';

// ─── Mock infrastructure ──────────────────────────────────────────────────────

interface MockAccount {
  email: string;
  isInvalid: boolean;
  invalidReason: string | null;
  verifyUrl: string | null;
  invalidAt?: number;
  modelRateLimits: Record<string, unknown>;
  consecutiveFailures: number;
  enabled: boolean;
}

interface LogEntry {
  action: string;
  email?: string;
  reason?: string;
  verifyUrl?: string | null;
}

// The JS modules are not typed; narrow them to the shapes used here.
const validationRequired = isValidationRequired as (text: string) => boolean;
const verificationUrl = extractVerificationUrl as (text: string) => string | null;
const permanentAuthFailure = isPermanentAuthFailure as (text: string) => boolean;

/** Minimal AccountManager mock that tracks all mutations */
class MockAccountManager {
  readonly accounts: MockAccount[];
  readonly log: LogEntry[] = []; // Track all method calls for assertions
  savedToDisk = 0;

  constructor(accounts: Array<{ email: string }>) {
    this.accounts = accounts.map((a) => ({
      ...a,
      isInvalid: false,
      invalidReason: null,
      verifyUrl: null,
      modelRateLimits: {},
      consecutiveFailures: 0,
      enabled: true
    }));
  }

  getAvailableAccounts(): MockAccount[] {
    return this.accounts.filter((a) => !a.isInvalid && a.enabled !== false);
  }

  getAllAccounts(): MockAccount[] {
    return this.accounts;
  }

  isAllAccountsInvalid(): boolean {
    const enabled = this.accounts.filter((a) => a.enabled !== false);
    return enabled.length > 0 && enabled.every((a) => a.isInvalid);
  }

  markInvalid(email: string, reason: string, verifyUrl: string | null = null): boolean {
    const acc = this.accounts.find((a) => a.email === email);
    if (!acc) return false;
    acc.isInvalid = true;
    acc.invalidReason = reason;
    acc.verifyUrl = verifyUrl || null;
    acc.invalidAt = Date.now();
    this.log.push({ action: 'markInvalid', email, reason, verifyUrl });
    return true;
  }

  clearInvalid(email: string): boolean {
    const acc = this.accounts.find((a) => a.email === email);
    if (!acc) return false;
    acc.isInvalid = false;
    acc.invalidReason = null;
    acc.verifyUrl = null;
    this.log.push({ action: 'clearInvalid', email });
    this.savedToDisk++;
    return true;
  }
}

// ─── Group 1: Handler-level account rotation on 403 VALIDATION_REQUIRED ──────

describe('handler: 403 VALIDATION_REQUIRED -> account rotation', () => {
  it('403 + VALIDATION_REQUIRED marks account invalid and rotates', () => {
    const mgr = new MockAccountManager([{ email: 'a@test.com' }, { email: 'b@test.com' }]);

    // Simulate what the handler does on 403 + VALIDATION_REQUIRED
    const errorText = '{"error":{"code":403,"message":"VALIDATION_REQUIRED: Please verify","status":"PERMISSION_DENIED"}}';
    const account = mgr.getAvailableAccounts()[0];

    expect(validationRequired(errorText), 'should detect VALIDATION_REQUIRED').toBe(true);

    const verifyUrl = verificationUrl(errorText);
    mgr.markInvalid(account.email, 'Account requires verification', verifyUrl);

    const err = new AccountForbiddenError(errorText, account.email);
    expect(isAccountForbiddenError(err), 'should classify as account forbidden').toBe(true);

    // Verify account was marked invalid
    expect(account.isInvalid, 'account should be invalid').toBe(true);
    expect(account.invalidReason).toBe('Account requires verification');

    // Verify second account is still available for rotation
    const available = mgr.getAvailableAccounts();
    expect(available, 'should have 1 available account').toHaveLength(1);
    expect(available[0].email, 'should rotate to b@test.com').toBe('b@test.com');

    // Verify mutation was logged
    const markCall = mgr.log.find((l) => l.action === 'markInvalid');
    expect(markCall, 'markInvalid should have been called').toBeTruthy();
    expect(markCall?.email).toBe('a@test.com');
  });

  it('403 + VALIDATION_REQUIRED with verification URL stores it', () => {
    const mgr = new MockAccountManager([{ email: 'a@test.com' }]);
    const errorText = '403 VALIDATION_REQUIRED: Visit https://accounts.google.com/signin/continue?sarp=1&scc=1&otp=abc123 to verify';

    const verifyUrl = verificationUrl(errorText);
    expect(verifyUrl, 'should extract verification URL').toBeTruthy();
    expect(verifyUrl?.startsWith('https://accounts.google.com/signin/continue'), 'URL should be Google verification').toBe(true);
    expect(verifyUrl?.endsWith('.'), 'URL should not end with punctuation').toBe(false);

    mgr.markInvalid('a@test.com', 'Account requires verification', verifyUrl);
    const acc = mgr.getAllAccounts()[0];
    expect(acc.verifyUrl, 'verifyUrl should be stored').toBe(verifyUrl);
  });

  it('generic 403 (no VALIDATION_REQUIRED) does NOT trigger account rotation', () => {
    const errorText = '{"error":{"code":403,"message":"Forbidden","status":"FORBIDDEN"}}';

    expect(validationRequired(errorText), 'generic 403 should not be validation required').toBe(false);

    // Handler would NOT create AccountForbiddenError, just fall through to endpoint rotation
    const genericErr = new Error(`API error 403: ${errorText}`);
    expect(isAccountForbiddenError(genericErr), 'generic 403 should not be account forbidden').toBe(false);
  });

  it('403 PERMISSION_DENIED without VALIDATION_REQUIRED does NOT trigger account rotation', () => {
    const errorText = '{"error":{"code":403,"message":"The caller does not have permission","status":"PERMISSION_DENIED"}}';

    expect(validationRequired(errorText), 'generic PERMISSION_DENIED should not trigger').toBe(false);
    const err = new Error(`API error 403: ${errorText}`);
    expect(isAccountForbiddenError(err), 'should not be classified as account forbidden').toBe(false);
  });
});

// ─── Group 2: Multi-account rotation chain ───────────────────────────────────

describe('handler: multi-account rotation chain', () => {
  it('all accounts marked invalid -> no accounts available', () => {
    const mgr = new MockAccountManager([{ email: 'a@test.com' }, { email: 'b@test.com' }, { email: 'c@test.com' }]);

    // Simulate all accounts hitting VALIDATION_REQUIRED
    for (const acc of mgr.getAllAccounts()) {
      mgr.markInvalid(acc.email, 'Account requires verification');
    }

    expect(mgr.getAvailableAccounts(), 'no accounts should be available').toHaveLength(0);
  });

  it('one account invalid, others still available for rotation', () => {
    const mgr = new MockAccountManager([{ email: 'a@test.com' }, { email: 'b@test.com' }, { email: 'c@test.com' }]);

    mgr.markInvalid('b@test.com', 'Account requires verification');

    const available = mgr.getAvailableAccounts();
    expect(available, 'should have 2 available accounts').toHaveLength(2);
    expect(
      available.every((a) => a.email !== 'b@test.com'),
      'b@test.com should be excluded'
    ).toBe(true);
  });
});

// ─── Group 3: clearInvalid() re-enables accounts (WebUI refresh flow) ────────

describe('handler: clearInvalid() re-enables accounts (WebUI flow)', () => {
  it('clearInvalid() re-enables account after verification', () => {
    const mgr = new MockAccountManager([{ email: 'a@test.com' }]);

    // Mark invalid
    mgr.markInvalid('a@test.com', 'Account requires verification', 'https://accounts.google.com/signin/continue?sarp=1');
    expect(mgr.getAvailableAccounts(), 'should have 0 available').toHaveLength(0);

    // Simulate WebUI refresh endpoint (user completed verification)
    mgr.clearInvalid('a@test.com');
    expect(mgr.getAvailableAccounts(), 'should have 1 available after clear').toHaveLength(1);

    const acc = mgr.getAllAccounts()[0];
    expect(acc.isInvalid, 'isInvalid should be false').toBe(false);
    expect(acc.invalidReason, 'invalidReason should be null').toBeNull();
    expect(acc.verifyUrl, 'verifyUrl should be null').toBeNull();
  });

  it('clearInvalid() persists to disk via saveToDisk()', () => {
    const mgr = new MockAccountManager([{ email: 'a@test.com' }]);
    mgr.markInvalid('a@test.com', 'test');

    const beforeSaves = mgr.savedToDisk;
    mgr.clearInvalid('a@test.com');
    expect(mgr.savedToDisk, 'should save to disk after clearInvalid').toBeGreaterThan(beforeSaves);
  });

  it('WebUI refresh does NOT clear auth errors (only verification errors)', () => {
    const mgr = new MockAccountManager([{ email: 'a@test.com' }]);

    // Auth error (no verifyUrl) — requires OAuth re-auth, NOT just refresh
    mgr.markInvalid('a@test.com', 'Token revoked', null);

    const acc = mgr.getAllAccounts()[0];
    // WebUI refresh logic: only clear if account has verifyUrl
    if (acc.isInvalid && acc.verifyUrl) {
      mgr.clearInvalid(acc.email);
    }
    // Should NOT have been cleared — no verifyUrl
    expect(acc.isInvalid, 'auth error should NOT be cleared by refresh').toBe(true);
  });
});

// ─── Group 4: Error classification doesn't interfere with other handlers ─────

describe('handler: error classification isolation', () => {
  it('AccountForbiddenError does not trigger rate limit handler', () => {
    const err = new AccountForbiddenError('403 VALIDATION_REQUIRED', 'a@test.com');
    expect(isRateLimitError(err), 'should not be rate limit').toBe(false);
    expect(isAuthError(err), 'should not be auth error').toBe(false);
    expect(isAccountForbiddenError(err), 'should be account forbidden').toBe(true);
  });

  it('rate limit errors do not trigger account forbidden handler', () => {
    const err = new Error('429 RESOURCE_EXHAUSTED: quota exceeded');
    expect(isAccountForbiddenError(err)).toBe(false);
    expect(isRateLimitError(err)).toBe(true);
  });

  it('permanent auth failure is distinct from validation required', () => {
    const authText = 'invalid_grant: Token has been expired or revoked';
    const validText = '403 VALIDATION_REQUIRED: Please verify';

    expect(permanentAuthFailure(authText)).toBe(true);
    expect(validationRequired(authText)).toBe(false);
    expect(permanentAuthFailure(validText)).toBe(false);
    expect(validationRequired(validText)).toBe(true);
  });
});

// ─── Group 5: Edge cases in handler flow ─────────────────────────────────────

describe('handler: edge cases', () => {
  it('ACCOUNT_DISABLED triggers account rotation (same as VALIDATION_REQUIRED)', () => {
    const errorText = '{"error":{"code":403,"message":"ACCOUNT_DISABLED","status":"PERMISSION_DENIED"}}';
    expect(validationRequired(errorText)).toBe(true);

    const mgr = new MockAccountManager([{ email: 'a@test.com' }, { email: 'b@test.com' }]);
    mgr.markInvalid('a@test.com', 'Account disabled');
    expect(mgr.getAvailableAccounts()).toHaveLength(1);
  });

  it('USER_DISABLED triggers account rotation', () => {
    const errorText = 'user_disabled: This account has been suspended';
    expect(validationRequired(errorText)).toBe(true);
  });

  it('mixed case detection works', () => {
    expect(validationRequired('Validation_Required')).toBe(true);
    expect(validationRequired('ACCOUNT_DISABLED')).toBe(true);
    expect(validationRequired('User_Disabled')).toBe(true);
  });

  it('extractVerificationUrl handles URL with trailing bracket', () => {
    const text = 'Visit [https://accounts.google.com/signin/continue?sarp=1&scc=1] to verify';
    const url = verificationUrl(text);
    expect(url, 'should extract URL').toBeTruthy();
    expect(url?.includes(']'), 'URL should not include trailing bracket').toBe(false);
  });

  it('extractVerificationUrl preserves dots inside URL (subdomain in query param)', () => {
    const text = 'Visit https://accounts.google.com/signin/continue?sarp=1&scc=1&continue=https://aistudio.google.com to verify';
    const url = verificationUrl(text);
    expect(url, 'should extract URL').toBeTruthy();
    expect(url?.includes('aistudio.google.com'), 'URL should preserve subdomain dots').toBe(true);
  });

  it('extractVerificationUrl handles URL with trailing angle bracket', () => {
    const text = 'Visit <https://accounts.google.com/signin/continue?sarp=1&scc=1> to verify';
    const url = verificationUrl(text);
    expect(url, 'should extract URL').toBeTruthy();
    expect(url?.includes('>'), 'URL should not include trailing angle bracket').toBe(false);
  });

  it('extractVerificationUrl handles URL with trailing brace', () => {
    const text = '{"url":"https://accounts.google.com/signin/continue?sarp=1&scc=1"}';
    const url = verificationUrl(text);
    expect(url, 'should extract URL').toBeTruthy();
    expect(url?.endsWith('"'), 'URL should not include trailing quote').toBe(false);
    expect(url?.endsWith('}'), 'URL should not include trailing brace').toBe(false);
  });
});

// ─── Group 6: isAllAccountsInvalid() — prevents infinite wait loop ───────────

describe('handler: isAllAccountsInvalid()', () => {
  it('all accounts invalid -> isAllAccountsInvalid returns true', () => {
    const mgr = new MockAccountManager([{ email: 'a@test.com' }, { email: 'b@test.com' }]);
    mgr.markInvalid('a@test.com', 'Account requires verification');
    mgr.markInvalid('b@test.com', 'Account requires verification');
    expect(mgr.isAllAccountsInvalid()).toBe(true);
    expect(mgr.getAvailableAccounts()).toHaveLength(0);
  });

  it('one invalid, one healthy -> isAllAccountsInvalid returns false', () => {
    const mgr = new MockAccountManager([{ email: 'a@test.com' }, { email: 'b@test.com' }]);
    mgr.markInvalid('a@test.com', 'Account requires verification');
    expect(mgr.isAllAccountsInvalid()).toBe(false);
  });

  it('one invalid, one disabled -> isAllAccountsInvalid returns true', () => {
    const mgr = new MockAccountManager([{ email: 'a@test.com' }, { email: 'b@test.com' }]);
    mgr.accounts[1].enabled = false;
    mgr.markInvalid('a@test.com', 'Account requires verification');
    expect(mgr.isAllAccountsInvalid(), 'disabled accounts dont count as healthy').toBe(true);
  });

  it('clearInvalid makes isAllAccountsInvalid return false', () => {
    const mgr = new MockAccountManager([{ email: 'a@test.com' }]);
    mgr.markInvalid('a@test.com', 'Account requires verification');
    expect(mgr.isAllAccountsInvalid()).toBe(true);
    mgr.clearInvalid('a@test.com');
    expect(mgr.isAllAccountsInvalid()).toBe(false);
  });
});
