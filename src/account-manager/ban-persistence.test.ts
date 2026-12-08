/**
 * A Terms of Service ban mark survives a restart.
 *
 * A banned account still refreshes its OAuth token, so before this fix a
 * restart (which reset every invalid mark) and the next token refresh (which
 * cleared the mark on success) sent requests to the banned account again.
 *
 * Tests:
 * 1. ban / lasting-mark helpers
 * 2. save + load keeps ban and verification marks, resets transient ones
 * 3. AccountManager: a marked ban is still skipped after a "restart"
 * 4. a successful token refresh keeps a ban mark, clears a transient one
 * 5. CLI: list/verify show the mark, unban clears it, other marks survive saves
 */

import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isBanReason, isBanned, hasLastingInvalidMark } from './rate-limits.js';
import { loadAccounts, saveAccounts } from './storage.js';
import { AccountManager } from './index.js';
import { getTokenForAccount } from './credentials.js';

// ─── Local types ──────────────────────────────────────────────────────────────

interface StoredAccount {
  email: string;
  source: string;
  refreshToken: string;
  enabled?: boolean;
  isInvalid?: boolean;
  invalidReason?: string | null;
  verifyUrl?: string | null;
}

interface SelectedAccount {
  email: string;
}

interface ManagerLike {
  initialize(): Promise<void>;
  markInvalid(email: string, reason: string): void;
  saveToDisk(): Promise<void>;
  getAllAccounts(): StoredAccount[];
  getAvailableAccounts(): SelectedAccount[];
  selectAccount(model: string): { account: SelectedAccount | null };
}

// The JS modules are not typed; narrow them to the shapes used here.
const banReason = isBanReason as (reason: string | null) => boolean;
const banned = isBanned as (account: Partial<StoredAccount>) => boolean;
const lastingMark = hasLastingInvalidMark as (account: Partial<StoredAccount>) => boolean;
const load = loadAccounts as (configPath: string) => Promise<{ accounts: StoredAccount[] }>;
const save = saveAccounts as (configPath: string, accounts: StoredAccount[], settings: object, activeIndex: number) => Promise<void>;
const Manager = AccountManager as unknown as new (configPath: string, strategy: string) => ManagerLike;
const refreshToken = getTokenForAccount as (
  account: StoredAccount,
  tokenCache: Map<string, unknown>,
  onInvalid: null,
  onEmitted: null
) => Promise<string>;

// ─── Fixtures and helpers ─────────────────────────────────────────────────────

const BANNED = 'Account banned — Gemini disabled for Terms of Service violation';

function accountsFixture(): StoredAccount[] {
  return [
    { email: 'banned@example.com', source: 'oauth', refreshToken: 'rt-banned', isInvalid: true, invalidReason: BANNED, verifyUrl: null },
    { email: 'verify@example.com', source: 'oauth', refreshToken: 'rt-verify', isInvalid: true, invalidReason: 'Account requires verification', verifyUrl: 'https://accounts.google.com/signin/continue?x=1' },
    { email: 'revoked@example.com', source: 'oauth', refreshToken: 'rt-revoked', isInvalid: true, invalidReason: 'Token revoked - re-authentication required', verifyUrl: null },
    { email: 'ok@example.com', source: 'oauth', refreshToken: 'rt-ok', isInvalid: false, invalidReason: null, verifyUrl: null },
    { email: 'off@example.com', source: 'oauth', refreshToken: 'rt-off', enabled: false, isInvalid: false, invalidReason: null, verifyUrl: null }
  ];
}

const byEmail = (accounts: StoredAccount[]): Record<string, StoredAccount> => Object.fromEntries(accounts.map((a) => [a.email, a]));

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function tmpConfig(): string {
  return path.join(makeTempDir('ban-mark-'), 'accounts.json');
}

beforeEach(() => {
  // The token-refresh test stubs global fetch; an outbound proxy setting would
  // route the call through undici instead, so turn it off for these tests.
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    vi.stubEnv(k, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ban mark survives restart', () => {
  it('isBanReason matches the ToS ban reason only', () => {
    expect(banReason(BANNED)).toBe(true);
    expect(banReason('Gemini disabled for Terms of Service violation')).toBe(true);
    expect(banReason('Account requires verification')).toBe(false);
    expect(banReason('Token revoked - re-authentication required')).toBe(false);
    expect(banReason(null)).toBe(false);
  });

  it('isBanned / hasLastingInvalidMark need isInvalid', () => {
    expect(banned({ isInvalid: true, invalidReason: BANNED })).toBe(true);
    expect(banned({ isInvalid: false, invalidReason: BANNED })).toBe(false);
    expect(lastingMark({ isInvalid: true, invalidReason: BANNED })).toBe(true);
    expect(lastingMark({ isInvalid: true, invalidReason: 'x', verifyUrl: 'https://a' })).toBe(true);
    expect(lastingMark({ isInvalid: true, invalidReason: 'Token revoked' })).toBe(false);
    expect(lastingMark({ isInvalid: false, verifyUrl: 'https://a' })).toBe(false);
  });

  it('save + load keeps ban and verification marks, resets others', async () => {
    const configPath = tmpConfig();
    await save(configPath, accountsFixture(), {}, 0);
    const { accounts } = await load(configPath);
    const by = byEmail(accounts);
    expect(by['banned@example.com'].isInvalid, 'ban mark lost on load').toBe(true);
    expect(by['banned@example.com'].invalidReason, 'ban reason lost on load').toBe(BANNED);
    expect(by['verify@example.com'].isInvalid, 'verification mark lost on load').toBe(true);
    expect(by['revoked@example.com'].isInvalid, 'transient mark should reset on load').toBe(false);
    expect(by['revoked@example.com'].invalidReason).toBeNull();
    expect(by['ok@example.com'].isInvalid).toBe(false);
  });

  it('AccountManager: a ban marked at runtime is still skipped after a restart', async () => {
    const configPath = tmpConfig();
    const fixture = accountsFixture().filter((a) => a.email === 'ok@example.com');
    fixture.push({ email: 'soon-banned@example.com', source: 'oauth', refreshToken: 'rt-x', isInvalid: false });
    await save(configPath, fixture, {}, 0);

    const first = new Manager(configPath, 'round-robin');
    await first.initialize();
    first.markInvalid('soon-banned@example.com', BANNED);
    await first.saveToDisk();

    const second = new Manager(configPath, 'round-robin');
    await second.initialize();
    const acc = second.getAllAccounts().find((a) => a.email === 'soon-banned@example.com');
    expect(acc?.isInvalid, 'mark lost after restart').toBe(true);
    const available = second.getAvailableAccounts().map((a) => a.email);
    expect(available.includes('soon-banned@example.com'), 'banned account is available after restart').toBe(false);
    for (let i = 0; i < 4; i++) {
      const { account } = second.selectAccount('gemini-3-flash');
      expect(account?.email, `selected ${account?.email}`).toBe('ok@example.com');
    }
  });

  it('a successful token refresh keeps a ban mark, clears a transient one', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ access_token: 'at', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );
    const bannedAccount: StoredAccount = { email: 'b@example.com', source: 'oauth', refreshToken: 'rt', isInvalid: true, invalidReason: BANNED };
    await refreshToken(bannedAccount, new Map(), null, null);
    expect(bannedAccount.isInvalid, 'token refresh cleared the ban mark').toBe(true);

    const transient: StoredAccount = { email: 't@example.com', source: 'oauth', refreshToken: 'rt', isInvalid: true, invalidReason: 'Token refresh failed' };
    await refreshToken(transient, new Map(), null, null);
    expect(transient.isInvalid, 'transient mark should clear on a good refresh').toBe(false);
  });

  describe('CLI', () => {
    // CLI runs against a temp HOME (config lives in ~/.config/antigravity-proxy)
    let cliConfig = '';
    let runCli: (...args: string[]) => SpawnSyncReturns<string>;

    beforeAll(() => {
      const home = makeTempDir('ban-cli-');
      cliConfig = path.join(home, '.config', 'antigravity-proxy', 'accounts.json');
      fs.mkdirSync(path.dirname(cliConfig), { recursive: true });
      fs.writeFileSync(cliConfig, JSON.stringify({ accounts: accountsFixture(), settings: {}, activeIndex: 0 }, null, 2));
      const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'accounts.js');
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, PORT: '1' };
      runCli = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', input: '' });
    });

    it('list shows banned and verification marks', () => {
      const r = runCli('list');
      expect(r.stdout).toMatch(/banned@example\.com \(banned by Google/);
      expect(r.stdout).toMatch(/verify@example\.com \(needs verification/);
      expect(r.stdout, 'list should say how to clear a ban').toMatch(/accounts unban/);
    });

    it('unban <email> clears only that mark; other saved marks stay', () => {
      const r = runCli('unban', 'banned@example.com');
      expect(r.stdout + r.stderr).toMatch(/Cleared the ban mark on banned@example\.com/);
      const saved = (JSON.parse(fs.readFileSync(cliConfig, 'utf8')) as { accounts: StoredAccount[] }).accounts;
      const by = byEmail(saved);
      expect(by['banned@example.com'].isInvalid, 'ban mark not cleared').toBeFalsy();
      expect(by['verify@example.com'].isInvalid, 'CLI save dropped the verification mark').toBe(true);
      expect(by['verify@example.com'].verifyUrl, 'CLI save dropped the verify URL').toBeTruthy();
      expect(by['ok@example.com'].refreshToken, 'CLI save dropped a token').toBe('rt-ok');
      expect(by['off@example.com'].enabled, 'CLI save turned a disabled account back on').toBe(false);
    });

    it('unban with nothing banned says so', () => {
      const r = runCli('unban', 'banned@example.com');
      expect(r.stdout).toMatch(/No account is marked banned/);
    });
  });
});
