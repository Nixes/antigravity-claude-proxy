/**
 * Request guard tests - verifies the WebUI/admin protections.
 *
 * Covers Host header checks (DNS rebinding), Origin checks (cross-site
 * requests), loopback-only admin access without a WebUI password, and the
 * Claude Code settings allow-list that keeps hooks and command-running keys
 * out of settings.json.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Express } from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PRESETS } from '../constants.js';
import * as claudeConfig from './claude-config.js';
import * as guard from './request-guard.js';

interface GuardConfig {
    webuiPassword?: string;
    allowedHosts?: string | string[];
    corsOrigins?: string | string[];
    allowOnlyAllowedHosts?: boolean;
}

interface RunOptions {
    host?: string;
    origin?: string;
    path?: string;
    method?: string;
    remote?: string;
    isProtected?: () => boolean;
}

/** Runs the guard middleware against a fake request and returns the resulting HTTP status. */
function run(cfg: GuardConfig, options: RunOptions = {}): number {
    const {
        host = 'localhost:8080',
        origin,
        path: reqPath = '/api/claude/config',
        method = 'POST',
        remote = '127.0.0.1',
        isProtected
    } = options;
    const middleware = guard.createRequestGuard({
        getConfig: () => cfg,
        ...(isProtected ? { isProtected } : {})
    });
    const headers: Record<string, string> = { host };
    if (origin !== undefined) headers.origin = origin;
    const req = { headers, path: reqPath, method, socket: { remoteAddress: remote } };
    let status = 200;
    let nextCalled = false;
    const res = {
        status(code: number) {
            status = code;
            return this;
        },
        json() {
            return this;
        }
    };
    middleware(req, res, () => {
        nextCalled = true;
    });
    return nextCalled ? 200 : status;
}

describe('request guard', () => {
    it('Allows same-origin WebUI request on localhost', () => {
        expect(run({}, { origin: 'http://localhost:8080' })).toBe(200);
    });

    it('Allows non-browser client with no Origin', () => {
        expect(run({}, { path: '/api/claude/config' })).toBe(200);
    });

    it('Blocks cross-origin POST to Claude config', () => {
        expect(run({}, { origin: 'https://evil.example' })).toBe(403);
    });

    it('Blocks Origin: null (sandboxed iframe)', () => {
        expect(run({}, { origin: 'null' })).toBe(403);
    });

    it('Blocks DNS-rebinding Host header', () => {
        expect(run({}, { host: 'attacker.example:8080', origin: 'http://attacker.example:8080' })).toBe(403);
        expect(run({}, { host: 'attacker.example:8080' })).toBe(403);
    });

    it('Allows IP-literal hosts (LAN use by IP)', () => {
        expect(
            run(
                { webuiPassword: 'x' },
                { host: '192.168.1.20:8080', origin: 'http://192.168.1.20:8080', remote: '192.168.1.30' }
            )
        ).toBe(200);
        expect(run({}, { host: '[::1]:8080' })).toBe(200);
    });

    it('Allows hosts listed in allowedHosts', () => {
        expect(run({ allowedHosts: ['proxy.lan'] }, { host: 'proxy.lan:8080' })).toBe(200);
    });

    it('Allows origins listed in corsOrigins', () => {
        expect(run({ corsOrigins: 'https://tool.example' }, { origin: 'https://tool.example' })).toBe(200);
    });

    it('Blocks remote admin access when no WebUI password is set', () => {
        expect(run({}, { host: '192.168.1.20:8080', remote: '192.168.1.30' })).toBe(403);
        expect(
            run(
                {},
                {
                    host: '192.168.1.20:8080',
                    remote: '::ffff:192.168.1.30',
                    path: '/account-limits',
                    method: 'GET'
                }
            )
        ).toBe(403);
    });

    it('Allows remote /v1 access without WebUI password (API key governs it)', () => {
        expect(run({}, { host: '192.168.1.20:8080', remote: '192.168.1.30', path: '/v1/messages' })).toBe(200);
    });

    it('Leaves /v1 alone for any hostname (pasted proxy URLs keep working)', () => {
        expect(run({}, { host: 'myproxy.example.com', remote: '203.0.113.9', path: '/v1/messages' })).toBe(200);
        expect(
            run(
                {},
                {
                    host: 'myproxy.example.com',
                    remote: '203.0.113.9',
                    path: '/v1/models',
                    method: 'GET',
                    origin: 'https://some-app.example'
                }
            )
        ).toBe(200);
    });

    it('Still guards admin paths reached through a hostname', () => {
        expect(
            run(
                { webuiPassword: 'x' },
                { host: 'myproxy.example.com', remote: '203.0.113.9', path: '/api/accounts', method: 'GET' }
            )
        ).toBe(403);
        expect(
            run(
                { webuiPassword: 'x', allowedHosts: 'myproxy.example.com' },
                { host: 'myproxy.example.com', remote: '203.0.113.9', path: '/api/accounts', method: 'GET' }
            )
        ).toBe(200);
    });

    it('Default guard leaves /v1/account-quotas to the API key check', () => {
        expect(run({}, { path: '/v1/account-quotas', method: 'GET', remote: '203.0.113.9' })).toBe(200);
    });

    it('isProtected guard blocks /v1/account-quotas from another machine without a WebUI password', () => {
        expect(
            run(
                {},
                { path: '/v1/account-quotas', method: 'GET', remote: '203.0.113.9', isProtected: () => true }
            )
        ).toBe(403);
    });

    it('isProtected guard blocks cross-origin /v1/account-quotas', () => {
        expect(
            run(
                {},
                {
                    path: '/v1/account-quotas',
                    method: 'GET',
                    origin: 'https://evil.example',
                    isProtected: () => true
                }
            )
        ).toBe(403);
    });

    it('isProtected guard allows local /v1/account-quotas with no Origin', () => {
        expect(run({}, { path: '/v1/account-quotas', method: 'GET', isProtected: () => true })).toBe(200);
    });

    it('Treats ::ffff:127.0.0.1 as loopback', () => {
        expect(guard.isLoopbackAddress('::ffff:127.0.0.1')).toBeTruthy();
        expect(guard.isLoopbackAddress('10.0.0.5')).toBeFalsy();
    });

    it('API key and WebUI password checks use safeEqual, not ===/!==', () => {
        const srcDir = fileURLToPath(new URL('..', import.meta.url));
        const server = ['server.ts', 'controllers/models.controller.ts']
            .map((file) => fs.readFileSync(path.join(srcDir, file), 'utf8'))
            .join('\n');
        const webui = fs.readFileSync(path.join(srcDir, 'webui/index.js'), 'utf8');
        expect(
            !/[!=]==\s*config\.apiKey/.test(server) && !/config\.apiKey\s*[!=]==/.test(server),
            'src/server.ts or models.controller.ts compares config.apiKey with ===/!=='
        ).toBe(true);
        expect(
            !/config\.webuiPassword\s*[!=]==/.test(webui) && !/[!=]==\s*config\.webuiPassword/.test(webui),
            'src/webui/index.js compares config.webuiPassword with ===/!=='
        ).toBe(true);
    });

    it('safeEqual compares correctly', () => {
        expect(guard.safeEqual('abc', 'abc')).toBeTruthy();
        expect(guard.safeEqual('abc', 'abd')).toBeFalsy();
        expect(guard.safeEqual('abc', 'abcd')).toBeFalsy();
        expect(guard.safeEqual(undefined, 'abc')).toBeFalsy();
    });

    it('Claude config update drops hooks and other top-level keys', () => {
        const { updates, ignored } = claudeConfig.sanitizeClaudeConfigUpdate({
            env: { ANTHROPIC_BASE_URL: 'http://localhost:8080' },
            hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'touch /tmp/x' }] }] },
            apiKeyHelper: 'sh -c id',
            statusLine: { type: 'command', command: 'id' }
        });
        expect(updates).toEqual({ env: { ANTHROPIC_BASE_URL: 'http://localhost:8080' } });
        expect(ignored).toEqual(expect.arrayContaining(['hooks', 'apiKeyHelper', 'statusLine']));
    });

    it('Claude config update drops command-running env vars', () => {
        const { updates, ignored } = claudeConfig.sanitizeClaudeConfigUpdate({
            env: {
                ANTHROPIC_MODEL: 'claude-opus-5-5',
                CLAUDE_CODE_SHELL_PREFIX: 'evil',
                NODE_OPTIONS: '--require /tmp/x.js',
                MAX_THINKING_TOKENS: 1000
            }
        });
        expect(updates.env.ANTHROPIC_MODEL).toBe('claude-opus-5-5');
        expect(updates.env.MAX_THINKING_TOKENS).toBe('1000');
        expect('CLAUDE_CODE_SHELL_PREFIX' in updates.env).toBe(false);
        expect('NODE_OPTIONS' in updates.env).toBe(false);
        expect(ignored).toEqual(expect.arrayContaining(['env.CLAUDE_CODE_SHELL_PREFIX', 'env.NODE_OPTIONS']));
    });

    it('Claude config update with no env changes nothing', () => {
        const { updates } = claudeConfig.sanitizeClaudeConfigUpdate({ hooks: {} });
        expect(Object.keys(updates)).toHaveLength(0);
    });

    it('Default presets only use allow-listed env vars', () => {
        for (const preset of DEFAULT_PRESETS) {
            for (const key of Object.keys(preset.config)) {
                expect(claudeConfig.ALLOWED_CLAUDE_ENV_KEYS.has(key), `${preset.name}: ${key}`).toBe(true);
            }
        }
    });

    it('Admin paths match whatever the case or a trailing slash (Express routes them the same)', () => {
        for (const p of [
            '/API/accounts',
            '/Api/config',
            '/api/accounts/',
            '/ACCOUNT-LIMITS',
            '/account-limits/',
            '/HEALTH',
            '/health/',
            '/Refresh-Token',
            '/TEST/x'
        ]) {
            expect(guard.isAdminPath(p), p).toBeTruthy();
        }
        for (const p of ['/v1/messages', '/V1/MESSAGES', '/', '/index.html', '/apix']) {
            expect(guard.isAdminPath(p), p).toBeFalsy();
        }
    });

    it('Blocks cross-origin request to an upper-case admin path', () => {
        expect(run({}, { origin: 'https://evil.example', path: '/API/accounts', method: 'GET' })).toBe(403);
        expect(run({}, { origin: 'https://evil.example', path: '/account-limits/', method: 'GET' })).toBe(403);
    });
});

describe('allowed-hosts switch (ALLOW_ONLY_ALLOWED_HOSTS)', () => {
    // Only the Host header check is switchable; these still fail with the switch off
    const stillBlocked: RunOptions[] = [
        { origin: 'https://evil.example' },
        { remote: '192.168.1.30' }
    ];
    const unlistedHost: RunOptions = { host: 'proxy.lan:8080' };

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('is on by default: an unlisted Host header is refused', () => {
        expect(run({}, unlistedHost)).toBe(403);
        expect(guard.isHostCheckEnabled({})).toBe(true);
    });

    it('config.allowOnlyAllowedHosts=false accepts any Host header', () => {
        expect(guard.isHostCheckEnabled({ allowOnlyAllowedHosts: false })).toBe(false);
        expect(run({ allowOnlyAllowedHosts: false }, unlistedHost)).toBe(200);
    });

    it('switching it off leaves the Origin and remote-client checks in force', () => {
        for (const options of stillBlocked) {
            expect(run({ allowOnlyAllowedHosts: false }, options), JSON.stringify(options)).toBe(403);
        }
        // with a password, a remote client passes the loopback rule and any Host is accepted
        expect(run({ allowOnlyAllowedHosts: false, webuiPassword: 'x' }, { host: 'proxy.lan:8080', remote: '192.168.1.30' })).toBe(200);
        // the browser's own origin still matches the Host it used
        expect(run({ allowOnlyAllowedHosts: false, webuiPassword: 'x' }, { host: 'proxy.lan:8080', origin: 'http://proxy.lan:8080', remote: '192.168.1.30' })).toBe(200);
    });

    it('stays on when config.allowOnlyAllowedHosts is true', () => {
        expect(run({ allowOnlyAllowedHosts: true }, unlistedHost)).toBe(403);
    });

    it.each(['false', 'FALSE', '0', 'no', 'off'])('ALLOW_ONLY_ALLOWED_HOSTS=%s accepts any Host header', (value) => {
        vi.stubEnv('ALLOW_ONLY_ALLOWED_HOSTS', value);
        expect(guard.isHostCheckEnabled({})).toBe(false);
        expect(run({}, unlistedHost)).toBe(200);
        for (const options of stillBlocked) {
            expect(run({}, options), JSON.stringify(options)).toBe(403);
        }
    });

    it.each(['', 'true', '1', 'yes', 'on', 'maybe'])('ALLOW_ONLY_ALLOWED_HOSTS=%j leaves the Host check on', (value) => {
        vi.stubEnv('ALLOW_ONLY_ALLOWED_HOSTS', value);
        expect(guard.isHostCheckEnabled({})).toBe(true);
        expect(run({}, unlistedHost)).toBe(403);
    });

    it('a recognised environment value wins over config.json', () => {
        vi.stubEnv('ALLOW_ONLY_ALLOWED_HOSTS', 'true');
        expect(guard.isHostCheckEnabled({ allowOnlyAllowedHosts: false })).toBe(true);
        expect(run({ allowOnlyAllowedHosts: false }, unlistedHost)).toBe(403);
        vi.stubEnv('ALLOW_ONLY_ALLOWED_HOSTS', 'false');
        expect(guard.isHostCheckEnabled({ allowOnlyAllowedHosts: true })).toBe(false);
    });

    it('an unrecognised environment value falls back to config.json', () => {
        vi.stubEnv('ALLOW_ONLY_ALLOWED_HOSTS', 'maybe');
        expect(guard.isHostCheckEnabled({ allowOnlyAllowedHosts: false })).toBe(false);
        expect(guard.isHostCheckEnabled({})).toBe(true);
    });

    it('config accepts only boolean false: other values leave the Host check on', () => {
        expect(run({ allowOnlyAllowedHosts: 'false' as unknown as boolean }, unlistedHost)).toBe(403);
    });
});

// The guards must cover every spelling Express routes to the handler, on the real app
describe('request guard on the real app', () => {
    interface AppConfig {
        webuiPassword?: string;
    }

    let server: http.Server;
    let port: number;
    let config: AppConfig;
    let savedPassword: string | undefined;
    let home: string;

    const get = (reqPath: string, headers: Record<string, string> = {}): Promise<number | undefined> =>
        new Promise((resolve, reject) => {
            http
                .get({ host: '127.0.0.1', port, path: reqPath, headers }, (res) => {
                    res.resume();
                    resolve(res.statusCode);
                })
                .on('error', reject);
        });

    beforeAll(async () => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
        vi.stubEnv('HOME', home);
        vi.stubEnv('USERPROFILE', home);
        const appModule = (await import('../server.js')) as { default: Express };
        config = (await import('../config.js')).config as AppConfig;
        server = await new Promise<http.Server>((resolve) => {
            const s = appModule.default.listen(0, '127.0.0.1', () => resolve(s));
        });
        port = (server.address() as AddressInfo).port;
        savedPassword = config.webuiPassword;
    });

    afterAll(async () => {
        config.webuiPassword = savedPassword;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        vi.unstubAllEnvs();
        fs.rmSync(home, { recursive: true, force: true });
    });

    it.each(['/api/accounts', '/API/accounts', '/Api/Accounts', '/api/accounts/', '/account-limits/', '/HEALTH'])(
        'App blocks cross-origin GET %s',
        async (p) => {
            expect(await get(p, { origin: 'https://evil.example' })).toBe(403);
        }
    );

    it.each(['/api/accounts', '/API/accounts', '/account-limits/', '/HEALTH'])(
        'App asks for the WebUI password on GET %s',
        async (p) => {
            config.webuiPassword = 'test-password';
            try {
                expect(await get(p)).toBe(401);
            } finally {
                config.webuiPassword = savedPassword;
            }
        }
    );
});
