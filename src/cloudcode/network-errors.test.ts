/**
 * Network errors and DNS order (#384)
 *
 * On networks with broken IPv6, requests to Google time out. The proxy used to count
 * those timeouts like account failures: after a few, every account went on cooldown
 * and the user saw "RESOURCE_EXHAUSTED ... quota will reset", which sent them chasing
 * a quota problem that didn't exist.
 *
 * Tests:
 * 1. isNetworkError() spots fetch's "fetch failed" and the real cause codes
 * 2. DNS order defaults to ipv4first but respects an explicit user choice
 * 3. sendMessage / sendMessageStream don't rate-limit or penalise accounts on
 *    network errors, and end with a clear "Network error" instead of a quota error
 * 4. A request that hits one network error and then succeeds still succeeds
 */

import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isNetworkError, describeNetworkError } from '../utils/helpers.js';
import { resolveDnsResultOrder } from '../utils/dns-order.js';
import { isRateLimitError, ClientDisconnectedError } from '../errors.js';
import { parseError } from '../utils/error-parser.js';
import { sendMessage } from './message-handler.js';
import { sendMessageStream } from './streaming-handler.js';
import type { Account, AnthropicRequest, IAccountManager } from '../api/types.js';

// Keep NODE_OPTIONS from a parent shell from changing the default-order check below
const parentNodeOptions = process.env.NODE_OPTIONS ?? '';

// ─── Helpers ──────────────────────────────────────────────────────────────────

interface NetworkCause extends Error {
  code?: string;
}

function connectTimeout(): TypeError {
  const cause: NetworkCause = new Error('Connect Timeout Error (attempted address: cloudcode-pa.googleapis.com:443, timeout: 10000ms)');
  cause.code = 'UND_ERR_CONNECT_TIMEOUT';
  return new TypeError('fetch failed', { cause });
}

type RecordedCall = [name: string, ...args: unknown[]];

const PENALTY_CALLS: readonly string[] = ['markRateLimited', 'markInvalid', 'notifyFailure', 'notifyRateLimit', 'incrementConsecutiveFailures'];

class MockAccountManager implements IAccountManager {
  readonly account: Account = { email: 'test@example.com' };
  readonly calls: RecordedCall[] = [];

  getAccountCount(): number { return 1; }
  clearExpiredLimits(): void {}
  getAvailableAccounts(): Account[] { return [this.account]; }
  isAllAccountsInvalid(): boolean { return false; }
  getInvalidAccounts(): Account[] { return []; }
  isAllRateLimited(): boolean { return false; }
  getMinWaitTimeMs(): number { return 0; }
  selectAccount(): { account: Account | null; waitMs: number } { return { account: this.account, waitMs: 0 }; }
  async getTokenForAccount(): Promise<string> { return 'token'; }
  async getProjectForAccount(): Promise<string | null> { return 'project-id'; }
  markRateLimited(...args: unknown[]): void { this.calls.push(['markRateLimited', ...args]); }
  markInvalid(...args: unknown[]): void { this.calls.push(['markInvalid', ...args]); }
  notifySuccess(): void { this.calls.push(['notifySuccess']); }
  notifyFailure(): void { this.calls.push(['notifyFailure']); }
  notifyRateLimit(): void { this.calls.push(['notifyRateLimit']); }
  getConsecutiveFailures(): number { return 0; }
  incrementConsecutiveFailures(): void { this.calls.push(['incrementConsecutiveFailures']); }
  clearTokenCache(): void {}
  clearProjectCache(): void {}
  resetAllRateLimits(): void {}
  penalties(): RecordedCall[] {
    return this.calls.filter(([name]) => PENALTY_CALLS.includes(name));
  }
}

const request: AnthropicRequest = {
  model: 'gemini-2.5-flash',
  max_tokens: 64,
  messages: [{ role: 'user', content: 'hi' }]
};

type FetchStub = (url: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * Await a promise while the fake clock runs every pending timer (backoff sleeps),
 * capturing either its value or the error it threw.
 */
async function settle<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  const outcome = promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  );
  await vi.runAllTimersAsync();
  return outcome;
}

async function drain(stream: AsyncIterable<unknown>, onEvent?: (event: unknown) => void): Promise<void> {
  for await (const event of stream) onEvent?.(event);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

beforeEach(() => {
  // Talk to the mocked fetch directly, not through any proxy set in the environment
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'DNS_RESULT_ORDER']) {
    vi.stubEnv(key, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ─── isNetworkError() ─────────────────────────────────────────────────────────

describe('isNetworkError()', () => {
  it('spots "fetch failed" with a connect timeout cause', () => {
    expect(isNetworkError(connectTimeout())).toBe(true);
  });

  it('spots a cause code when the message says nothing useful', () => {
    const cause: NetworkCause = new Error('connect');
    cause.code = 'ENETUNREACH';
    expect(isNetworkError(new Error('request broke', { cause }))).toBe(true);
  });

  it('spots a code inside AggregateError (all addresses failed)', () => {
    const v6 = Object.assign(new Error('connect'), { code: 'EHOSTUNREACH' });
    const v4 = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    const agg = new AggregateError([v6, v4], 'all failed');
    expect(isNetworkError(new Error('request broke', { cause: agg }))).toBe(true);
  });

  it('spots AUTH_NETWORK_ERROR from a failed token refresh', () => {
    expect(isNetworkError(new Error('AUTH_NETWORK_ERROR: fetch failed'))).toBe(true);
  });

  it('does not call a 429 or 400 a network error', () => {
    expect(isNetworkError(new Error('429 RESOURCE_EXHAUSTED: quota'))).toBe(false);
    expect(isNetworkError(new Error('invalid_request_error: bad schema'))).toBe(false);
  });

  it('does not call a 400 that mentions "timeout" a network error', () => {
    // Claude Code's Bash tool has a `timeout` parameter, so schema errors can name it
    expect(
      isNetworkError(new Error('invalid_request_error: {"error":{"code":400,"message":"properties[timeout]: unsupported \'maximum\'"}}'))
    ).toBe(false);
  });

  it('handles null and errors without a message', () => {
    expect(isNetworkError(null)).toBe(false);
    expect(isNetworkError({})).toBe(false);
  });

  it('describeNetworkError includes the cause code', () => {
    const text = describeNetworkError(connectTimeout());
    expect(text.startsWith('fetch failed (UND_ERR_CONNECT_TIMEOUT:'), text).toBe(true);
  });

  it('never reads a network error message as a rate limit', () => {
    expect(isRateLimitError(new Error(`Network error: could not reach Google Cloud Code (${describeNetworkError(connectTimeout())})`))).toBe(false);
  });
});

// ─── DNS result order ─────────────────────────────────────────────────────────

describe('DNS result order', () => {
  it('defaults to ipv4first', () => {
    const r = resolveDnsResultOrder({ env: {}, execArgv: [] });
    expect(r).toMatchObject({ order: 'ipv4first', source: 'default' });
  });

  it.skipIf(parentNodeOptions.includes('--dns-result-order'))('applies ipv4first to Node when the module is imported', () => {
    expect(dns.getDefaultResultOrder()).toBe('ipv4first');
  });

  it('keeps --dns-result-order from NODE_OPTIONS', () => {
    const r = resolveDnsResultOrder({ env: { NODE_OPTIONS: '--dns-result-order=verbatim' }, execArgv: [] });
    expect(r.order).toBeNull();
  });

  it('keeps --dns-result-order from the node command line', () => {
    const r = resolveDnsResultOrder({ env: {}, execArgv: ['--dns-result-order=ipv6first'] });
    expect(r.order).toBeNull();
  });

  it('lets DNS_RESULT_ORDER set the order directly', () => {
    const r = resolveDnsResultOrder({ env: { DNS_RESULT_ORDER: 'Verbatim' }, execArgv: [] });
    expect(r).toMatchObject({ order: 'verbatim', source: 'DNS_RESULT_ORDER' });
  });

  it('falls back to ipv4first on an invalid DNS_RESULT_ORDER', () => {
    const r = resolveDnsResultOrder({ env: { DNS_RESULT_ORDER: 'ipv5' }, execArgv: [] });
    expect(r.order).toBe('ipv4first');
  });
});

// ─── Handlers on network errors ───────────────────────────────────────────────

describe('handlers on network errors', () => {
  beforeEach(() => {
    // The handlers back off between retries; run those waits on a fake clock
    vi.useFakeTimers();
  });

  it('sendMessage: no cooldown or penalty, ends with "Network error"', async () => {
    const am = new MockAccountManager();
    let fetches = 0;
    vi.stubGlobal('fetch', async () => {
      fetches++;
      throw connectTimeout();
    });
    const { error } = await settle(sendMessage(request, am, true));
    expect(error, 'expected an error').toBeTruthy();
    const message = errorMessage(error);
    expect(message.startsWith('Network error:'), message).toBe(true);
    expect(/RESOURCE_EXHAUSTED|quota/i.test(message), message).toBe(false);
    expect(am.penalties(), JSON.stringify(am.penalties())).toHaveLength(0);
    expect(fetches, `expected retries, got ${fetches} fetch(es)`).toBeGreaterThan(1);
  });

  it('sendMessageStream: no cooldown or penalty, ends with "Network error"', async () => {
    const am = new MockAccountManager();
    vi.stubGlobal('fetch', async () => {
      throw connectTimeout();
    });
    const { error } = await settle(drain(sendMessageStream(request, am, true)));
    expect(error, 'expected an error').toBeTruthy();
    expect(errorMessage(error).startsWith('Network error:'), errorMessage(error)).toBe(true);
    expect(am.penalties(), JSON.stringify(am.penalties())).toHaveLength(0);
  });

  it('sendMessage: one network error, then success, returns the reply', async () => {
    const am = new MockAccountManager();
    let fetches = 0;
    vi.stubGlobal('fetch', async () => {
      fetches++;
      if (fetches === 1) throw connectTimeout();
      return new Response(
        JSON.stringify({
          response: {
            candidates: [{ content: { role: 'model', parts: [{ text: 'hello' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const { value: result, error } = await settle(sendMessage(request, am, false));
    expect(error).toBeUndefined();
    const content = (result?.content ?? []) as Array<{ type: string; text?: string }>;
    const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    expect(text, `unexpected reply: ${JSON.stringify(result)}`).toBe('hello');
    expect(am.penalties(), JSON.stringify(am.penalties())).toHaveLength(0);
    expect(am.calls.some(([n]) => n === 'notifySuccess'), 'expected notifySuccess').toBe(true);
  });

  it('sendMessageStream: a 400 that mentions "timeout" fails at once, not as a network error', async () => {
    const am = new MockAccountManager();
    let fetches = 0;
    const body = JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: "properties[timeout]: unsupported 'maximum'" } });
    vi.stubGlobal('fetch', async () => {
      fetches++;
      return new Response(body, { status: 400 });
    });
    const { error } = await settle(drain(sendMessageStream(request, am, true)));
    expect(error, 'expected an error').toBeTruthy();
    expect(errorMessage(error).startsWith('invalid_request_error'), errorMessage(error)).toBe(true);
    expect(fetches, `expected 1 fetch, got ${fetches}`).toBe(1);
  });

  it('sendMessageStream: a connection drop mid-stream is not retried into the same reply', async () => {
    const am = new MockAccountManager();
    let fetches = 0;
    vi.stubGlobal('fetch', async () => {
      fetches++;
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"response":{"candidates":[{"content":{"parts":[{"text":"Hello"}]}}]}}\n\n'));
          setTimeout(() => {
            const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
            controller.error(new TypeError('terminated', { cause }));
          }, 10);
        }
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const events: string[] = [];
    const { error } = await settle(
      drain(sendMessageStream(request, am, true), (ev) => {
        events.push((ev as { type: string }).type);
      })
    );
    const starts = events.filter((t) => t === 'message_start').length;
    expect(error, 'expected the drop to reach the client as an error').toBeTruthy();
    expect(fetches, `expected 1 fetch, got ${fetches}`).toBe(1);
    expect(starts, `expected 1 message_start, got ${starts}`).toBe(1);
  });

  it('sendMessageStream: a client disconnect ends a backoff wait at once', async () => {
    const am = new MockAccountManager();
    vi.stubGlobal('fetch', async (_url: string | URL, opts?: RequestInit) => {
      opts?.signal?.throwIfAborted();
      return new Response(JSON.stringify({ error: { message: 'MODEL_CAPACITY_EXHAUSTED' } }), { status: 503 });
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(new ClientDisconnectedError()), 100);
    const t0 = Date.now();
    const { error } = await settle(drain(sendMessageStream(request, am, true, { signal: ac.signal })));
    const ms = Date.now() - t0;
    expect(error instanceof ClientDisconnectedError, `expected ClientDisconnectedError, got ${String(error)}`).toBe(true);
    expect(ms, `generator kept waiting ${ms}ms after the disconnect`).toBeLessThan(1500);
  });
});

// ─── Error replies ────────────────────────────────────────────────────────────

describe('error replies', () => {
  let home = '';

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'neterr-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('replies 503 "Network error" when a token refresh cannot reach Google', () => {
    const r = parseError(new Error('AUTH_NETWORK_ERROR: fetch failed'));
    expect(r.statusCode, `status ${r.statusCode}`).toBe(503);
    expect(r.errorType).toBe('api_error');
    expect(r.errorMessage.startsWith('Network error:') && r.errorMessage.includes('fetch failed'), r.errorMessage).toBe(true);
    const q = parseError(new Error('Network error: could not reach Google Cloud Code (fetch failed). Check your internet connection or proxy settings.'));
    expect(q.statusCode, `status ${q.statusCode}`).toBe(503);
  });
});
