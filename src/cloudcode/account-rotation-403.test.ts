/**
 * Test for 403 VALIDATION_REQUIRED Account Rotation (Issue #248)
 *
 * Validates that when an account receives a 403 PERMISSION_DENIED / VALIDATION_REQUIRED
 * error, the proxy rotates to the next account instead of only cycling through endpoints.
 *
 * Tests:
 * 1. isValidationRequired() correctly detects account-level 403 errors
 * 2. isAccountForbiddenError() correctly classifies errors for account rotation
 * 3. AccountForbiddenError class works correctly
 * 4. Non-validation 403 errors (e.g., 404-like) still fall through to endpoint rotation
 */

import { describe, expect, it } from 'vitest';
import { AccountForbiddenError, isAccountForbiddenError, isRateLimitError, isAuthError } from '../errors.js';
import {
  isValidationRequired,
  extractVerificationUrl,
  isPermanentAuthFailure,
  isModelCapacityExhausted
} from './rate-limit-state.js';
import { markInvalid } from '../account-manager/rate-limits.js';

// ─── Local types ──────────────────────────────────────────────────────────────

interface TestAccount {
  email: string;
  enabled: boolean;
  isInvalid?: boolean;
  invalidReason?: string | null;
  verifyUrl?: string | null;
  invalidAt?: number;
}

// The JS modules are not typed; narrow them to the shapes used here.
const validationRequired = isValidationRequired as (text: string | null) => boolean;
const verificationUrl = extractVerificationUrl as (text: string | null) => string | null;
const permanentAuthFailure = isPermanentAuthFailure as (text: string) => boolean;
const capacityExhausted = isModelCapacityExhausted as (text: string) => boolean;
const markAccountInvalid = markInvalid as (accounts: TestAccount[], email: string, reason: string, verifyUrl?: string) => boolean;

const makeAccounts = (): TestAccount[] => [{ email: 'test@example.com', enabled: true }];

// ─── Group 1: isValidationRequired() detection ───────────────────────────────

describe('isValidationRequired() detection', () => {
  it('detects VALIDATION_REQUIRED in error text', () => {
    expect(
      validationRequired('{"error":{"code":403,"message":"VALIDATION_REQUIRED: Please complete account validation","status":"PERMISSION_DENIED"}}')
    ).toBe(true);
  });

  it('does NOT match generic PERMISSION_DENIED (too broad)', () => {
    expect(
      validationRequired('{"error":{"code":403,"message":"Request had insufficient authentication scopes.","status":"PERMISSION_DENIED"}}')
    ).toBe(false);
  });

  it('does NOT match generic "forbidden" (too broad)', () => {
    expect(validationRequired('{"error":{"code":403,"message":"Forbidden: some generic error"}}')).toBe(false);
  });

  it('does NOT match generic ACCESS_DENIED (too broad)', () => {
    expect(validationRequired('{"error":{"code":403,"message":"Access denied for this account"}}')).toBe(false);
  });

  it('detects ACCOUNT_DISABLED in error text', () => {
    expect(validationRequired('{"error":{"code":403,"message":"account_disabled: This account has been disabled"}}')).toBe(true);
  });

  it('detects USER_DISABLED in error text', () => {
    expect(validationRequired('{"error":{"code":403,"message":"user_disabled: User account is disabled"}}')).toBe(true);
  });

  it('does NOT detect generic 404 error', () => {
    expect(validationRequired('{"error":{"code":404,"message":"Resource not found"}}')).toBe(false);
  });

  it('does NOT detect rate limit errors', () => {
    expect(validationRequired('{"error":{"code":429,"message":"RESOURCE_EXHAUSTED: Quota exceeded"}}')).toBe(false);
  });

  it('does NOT detect empty string', () => {
    expect(validationRequired('')).toBe(false);
  });

  it('does NOT detect null', () => {
    expect(validationRequired(null)).toBe(false);
  });

  it('does NOT detect capacity exhausted', () => {
    expect(validationRequired('{"error":{"code":429,"message":"MODEL_CAPACITY_EXHAUSTED"}}')).toBe(false);
  });
});

// ─── Group 2: AccountForbiddenError class ────────────────────────────────────

describe('AccountForbiddenError class', () => {
  it('creates AccountForbiddenError with correct properties', () => {
    const err = new AccountForbiddenError('Test forbidden', 'test@example.com');
    expect(err.name).toBe('AccountForbiddenError');
    expect(err.code).toBe('ACCOUNT_FORBIDDEN');
    expect(err.accountEmail).toBe('test@example.com');
    expect(err.retryable).toBe(false);
    expect(err.message.includes('Test forbidden')).toBe(true);
  });

  it('is an instance of Error', () => {
    const err = new AccountForbiddenError('Test');
    expect(err instanceof Error).toBe(true);
  });

  it('toJSON includes metadata', () => {
    const err = new AccountForbiddenError('Test', 'user@test.com');
    const json = err.toJSON();
    expect(json.code).toBe('ACCOUNT_FORBIDDEN');
    expect(json.accountEmail).toBe('user@test.com');
  });
});

// ─── Group 3: isAccountForbiddenError() classification ───────────────────────

describe('isAccountForbiddenError() classification', () => {
  it('detects AccountForbiddenError instance', () => {
    expect(isAccountForbiddenError(new AccountForbiddenError('Test'))).toBe(true);
  });

  it('detects ACCOUNT_FORBIDDEN in error message', () => {
    expect(isAccountForbiddenError(new Error('ACCOUNT_FORBIDDEN: validation required'))).toBe(true);
  });

  it('does NOT match VALIDATION_REQUIRED plain string (use AccountForbiddenError class instead)', () => {
    expect(isAccountForbiddenError(new Error('403 VALIDATION_REQUIRED: Please complete validation'))).toBe(false);
  });

  it('does NOT match generic 403 + PERMISSION_DENIED (too broad)', () => {
    expect(isAccountForbiddenError(new Error('API error 403: PERMISSION_DENIED'))).toBe(false);
  });

  it('does NOT match generic 403 + FORBIDDEN (too broad)', () => {
    expect(isAccountForbiddenError(new Error('API error 403: Forbidden'))).toBe(false);
  });

  it('does NOT classify rate limit errors as forbidden', () => {
    expect(isAccountForbiddenError(new Error('429 RESOURCE_EXHAUSTED'))).toBe(false);
  });

  it('does NOT classify auth errors as forbidden', () => {
    expect(isAccountForbiddenError(new Error('AUTH_INVALID: token expired'))).toBe(false);
  });

  it('does NOT classify 500 errors as forbidden', () => {
    expect(isAccountForbiddenError(new Error('API error 500: Internal server error'))).toBe(false);
  });

  it('does NOT classify generic errors as forbidden', () => {
    expect(isAccountForbiddenError(new Error('Something went wrong'))).toBe(false);
  });
});

// ─── Group 4: Error classification mutual exclusivity ────────────────────────

describe('error classification mutual exclusivity', () => {
  it('ACCOUNT_FORBIDDEN is not a rate limit error', () => {
    expect(isRateLimitError(new AccountForbiddenError('Test'))).toBe(false);
  });

  it('ACCOUNT_FORBIDDEN is not an auth error', () => {
    expect(isAuthError(new AccountForbiddenError('Test'))).toBe(false);
  });

  it('rate limit error is not account forbidden', () => {
    const err = new Error('429 RESOURCE_EXHAUSTED: quota exceeded');
    expect(isRateLimitError(err)).toBe(true);
    expect(isAccountForbiddenError(err)).toBe(false);
  });

  it('auth error is not account forbidden', () => {
    const err = new Error('AUTH_INVALID: invalid grant');
    expect(isAuthError(err)).toBe(true);
    expect(isAccountForbiddenError(err)).toBe(false);
  });
});

// ─── Group 5: isValidationRequired vs other detectors (no overlap) ───────────

describe('detector mutual exclusivity', () => {
  it('VALIDATION_REQUIRED is not permanent auth failure', () => {
    const text = '{"error":{"code":403,"message":"VALIDATION_REQUIRED","status":"PERMISSION_DENIED"}}';
    expect(validationRequired(text)).toBe(true);
    expect(permanentAuthFailure(text)).toBe(false);
  });

  it('VALIDATION_REQUIRED is not model capacity exhausted', () => {
    const text = '{"error":{"code":403,"message":"VALIDATION_REQUIRED","status":"PERMISSION_DENIED"}}';
    expect(validationRequired(text)).toBe(true);
    expect(capacityExhausted(text)).toBe(false);
  });

  it('permanent auth failure is not validation required (unless it also says permission_denied)', () => {
    const text = '{"error":{"message":"invalid_grant: Token has been expired or revoked"}}';
    expect(permanentAuthFailure(text)).toBe(true);
    // This should NOT be validation required since it's a token issue
    expect(validationRequired(text)).toBe(false);
  });
});

// ─── Group 6: extractVerificationUrl() ───────────────────────────────────────

describe('extractVerificationUrl()', () => {
  it('extracts Google verification URL from error message', () => {
    const errorText =
      '{"error":{"code":403,"message":"To continue, verify your account at\\n\\nhttps://accounts.google.com/signin/continue?sarp=1&scc=1&continue=https://aistudio.google.com\\n\\nLearn more","status":"PERMISSION_DENIED"}}';
    const url = verificationUrl(errorText);
    expect(url, 'Should extract URL').not.toBeNull();
    expect(url?.startsWith('https://accounts.google.com/signin/continue'), 'URL should start with Google signin').toBe(true);
  });

  it('extracts URL with complex query parameters', () => {
    const errorText = 'Error: https://accounts.google.com/signin/continue?sarp=1&scc=1&continue=https%3A%2F%2Faistudio.google.com&foo=bar end';
    const url = verificationUrl(errorText);
    expect(url, 'Should extract URL').not.toBeNull();
    expect(url?.includes('sarp=1'), 'Should include query params').toBe(true);
  });

  it('returns null when no verification URL present', () => {
    const errorText = '{"error":{"code":403,"message":"Generic permission denied","status":"PERMISSION_DENIED"}}';
    expect(verificationUrl(errorText), 'Should return null for no URL').toBeNull();
  });

  it('returns null for empty string', () => {
    expect(verificationUrl('')).toBeNull();
  });

  it('returns null for null input', () => {
    expect(verificationUrl(null)).toBeNull();
  });

  it('extracts validation_url from structured JSON details', () => {
    const errorText = JSON.stringify({
      error: {
        code: 403,
        message: 'Verify your account to continue.',
        status: 'PERMISSION_DENIED',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'VALIDATION_REQUIRED',
            domain: 'cloudcode-pa.googleapis.com',
            metadata: {
              validation_url:
                'https://accounts.google.com/signin/continue?sarp=1&scc=1&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&plt=AKgnsbuSMNHioDdPwkLy&flowName=GlifWebSignIn&authuser'
            }
          }
        ]
      }
    });
    const url = verificationUrl(errorText);
    expect(url, 'Should extract URL from structured details').not.toBeNull();
    expect(url?.startsWith('https://accounts.google.com/signin/continue'), 'URL should start with Google signin').toBe(true);
    expect(url?.includes('flowName=GlifWebSignIn'), 'Should preserve full URL from metadata').toBe(true);
  });
});

// ─── Group 7: Real-world 403 error payloads ──────────────────────────────────

describe('real-world 403 error payloads', () => {
  it('Google API PERMISSION_DENIED with VALIDATION_REQUIRED', () => {
    const errorText = JSON.stringify({
      error: {
        code: 403,
        message: 'Request had insufficient authentication scopes.',
        status: 'PERMISSION_DENIED',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'VALIDATION_REQUIRED',
            domain: 'googleapis.com'
          }
        ]
      }
    });
    expect(validationRequired(errorText)).toBe(true);
  });

  it('Google API generic PERMISSION_DENIED (should NOT trigger - too broad)', () => {
    const errorText = JSON.stringify({
      error: {
        code: 403,
        message: 'The caller does not have permission',
        status: 'PERMISSION_DENIED'
      }
    });
    expect(validationRequired(errorText)).toBe(false);
  });

  it('Google API FORBIDDEN response (should NOT trigger - too broad)', () => {
    const errorText = JSON.stringify({
      error: {
        code: 403,
        message: 'Forbidden',
        status: 'FORBIDDEN'
      }
    });
    expect(validationRequired(errorText)).toBe(false);
  });
});

// ─── Group 8: markInvalid() with verifyUrl (integration) ─────────────────────

describe('markInvalid() with verifyUrl', () => {
  it('stores verifyUrl as separate field', () => {
    const accounts = makeAccounts();
    const verifyUrl = 'https://accounts.google.com/signin/continue?sarp=1&scc=1';
    markAccountInvalid(accounts, 'test@example.com', 'Account requires verification', verifyUrl);
    expect(accounts[0].isInvalid, 'isInvalid should be true').toBeTruthy();
    expect(accounts[0].invalidReason).toBe('Account requires verification');
    expect(accounts[0].verifyUrl, 'verifyUrl should be stored separately').toBe(verifyUrl);
  });

  it('without verifyUrl sets verifyUrl to null', () => {
    const accounts = makeAccounts();
    markAccountInvalid(accounts, 'test@example.com', 'Token revoked');
    expect(accounts[0].isInvalid, 'isInvalid should be true').toBeTruthy();
    expect(accounts[0].verifyUrl, 'verifyUrl should be null for auth errors').toBeNull();
  });

  it('sets invalidAt timestamp', () => {
    const accounts = makeAccounts();
    const before = Date.now();
    markAccountInvalid(accounts, 'test@example.com', 'Test reason');
    expect(accounts[0].invalidAt, 'invalidAt should be set').toBeGreaterThanOrEqual(before);
    expect(accounts[0].invalidAt, 'invalidAt should be reasonable').toBeLessThanOrEqual(Date.now());
  });

  it('returns false for unknown email', () => {
    const accounts = makeAccounts();
    const result = markAccountInvalid(accounts, 'unknown@example.com', 'Test');
    expect(result, 'Should return false for unknown email').toBe(false);
  });

  it('lets a verification error be cleared by resetting fields', () => {
    const accounts = makeAccounts();
    const verifyUrl = 'https://accounts.google.com/signin/continue?sarp=1';
    markAccountInvalid(accounts, 'test@example.com', 'Account requires verification', verifyUrl);

    // Simulate what the refresh endpoint does for verification errors
    expect(accounts[0].isInvalid && accounts[0].verifyUrl, 'Should have verifyUrl').toBeTruthy();
    accounts[0].isInvalid = false;
    accounts[0].invalidReason = null;
    accounts[0].verifyUrl = null;

    expect(accounts[0].isInvalid, 'isInvalid should be cleared').toBeFalsy();
    expect(accounts[0].verifyUrl, 'verifyUrl should be cleared').toBeNull();
  });

  it('does NOT clear an auth error (no verifyUrl) with the refresh logic', () => {
    const accounts = makeAccounts();
    markAccountInvalid(accounts, 'test@example.com', 'Token revoked');

    // Simulate refresh endpoint check: only clears if verifyUrl exists
    const shouldClear = accounts[0].isInvalid && accounts[0].verifyUrl;
    expect(shouldClear, 'Auth errors should NOT be auto-cleared on refresh').toBeFalsy();
    expect(accounts[0].isInvalid, 'isInvalid should remain true').toBeTruthy();
  });
});
