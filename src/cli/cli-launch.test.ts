/**
 * CLI launch tests (#409).
 *
 * Runs the real `acc` CLI and server in a temporary HOME on spare ports:
 * - server exits with a clear message (not a TypeError) when the port is taken
 * - `acc start` reports a taken port instead of timing out
 * - `acc start` reports a server that dies right after launch
 * - `acc start` / `restart` / `stop` work on a free port
 *
 * No Google accounts or running proxy needed. Tests within the file run in
 * order and share state (ports, PID file), so they must not run concurrently.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI = path.join(ROOT, 'bin', 'cli.js');
const SERVER = path.join(ROOT, 'src', 'index.js');
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;

interface RunResult {
    code: number | null;
    out: string;
    ms: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function freePort(): Promise<number> {
    return new Promise((resolve) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => {
            const { port } = s.address() as AddressInfo;
            s.close(() => resolve(port));
        });
    });
}

function occupy(port: number): Promise<net.Server> {
    return new Promise((resolve) => {
        const s = net.createServer();
        s.listen(port, '0.0.0.0', () => resolve(s));
    });
}

function portOpen(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const sock = net.connect({ port, host: '127.0.0.1' });
        sock.once('connect', () => {
            sock.destroy();
            resolve(true);
        });
        sock.once('error', () => resolve(false));
    });
}

describe('CLI launch (#409)', { timeout: 120_000 }, () => {
    let home: string;
    let pidFile: string;

    const env = (extra: Record<string, string>): NodeJS.ProcessEnv => {
        const base: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
        delete base.HOST;
        return { ...base, ...extra };
    };

    const run = (file: string, args: string[], extra: Record<string, string>, timeout = 40_000): RunResult => {
        const start = Date.now();
        const r = spawnSync(process.execPath, ['--import', TSX_LOADER, file, ...args], {
            env: env(extra),
            cwd: ROOT,
            encoding: 'utf8',
            timeout
        });
        return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), ms: Date.now() - start };
    };

    const readPid = (): number =>
        fs.existsSync(pidFile) ? parseInt(fs.readFileSync(pidFile, 'utf8'), 10) : NaN;

    beforeAll(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-cli-test-'));
        pidFile = path.join(home, '.config', 'antigravity-proxy', 'server.pid');
    });

    afterAll(() => {
        // Never leave a proxy running if a step above failed before `acc stop`
        if (fs.existsSync(pidFile)) {
            const pid = readPid();
            if (!Number.isNaN(pid)) {
                try {
                    process.kill(pid);
                } catch {
                    // Already gone
                }
            }
        }
        fs.rmSync(home, { recursive: true, force: true });
    });

    describe('server on a taken port', () => {
        let r: RunResult;

        beforeAll(async () => {
            const port = await freePort();
            const blocker = await occupy(port);
            try {
                r = run(SERVER, [], { PORT: String(port) });
            } finally {
                blocker.close();
            }
        });

        it('server exits with code 1 when the port is taken', () => {
            expect(r.code, `code=${r.code}\n${r.out.slice(-600)}`).toBe(1);
        });

        it('server says the port is in use', () => {
            expect(r.out, r.out.slice(-600)).toMatch(/already in use/);
        });

        it('server does not crash with a TypeError', () => {
            expect(r.out, r.out.slice(-600)).not.toMatch(/TypeError/);
        });
    });

    describe('acc start on a taken port', () => {
        let r: RunResult;

        beforeAll(async () => {
            const port = await freePort();
            const blocker = await occupy(port);
            try {
                r = run(CLI, ['start'], { PORT: String(port) });
            } finally {
                blocker.close();
            }
        });

        it('acc start reports the taken port', () => {
            expect(r.out).toMatch(/Port \d+ is already in use/);
        });

        it('acc start exits with code 1', () => {
            expect(r.code, `code=${r.code}`).toBe(1);
        });

        it('acc start answers quickly (no 10s timeout)', () => {
            expect(r.ms, `took ${r.ms}ms`).toBeLessThan(5000);
        });

        it('acc start leaves no PID file', () => {
            expect(fs.existsSync(pidFile)).toBe(false);
        });
    });

    describe('server that dies right after launch (unusable bind address)', () => {
        let r: RunResult;

        beforeAll(async () => {
            const port = await freePort();
            r = run(CLI, ['start'], { PORT: String(port), HOST: '203.0.113.1' });
        });

        it('acc start reports a server that stopped at launch', () => {
            expect(r.out).toMatch(/stopped right after launch/);
        });

        it('acc start points to --log', () => {
            expect(r.out).toMatch(/acc start --log/);
        });

        it('acc start exits with code 1', () => {
            expect(r.code, `code=${r.code}`).toBe(1);
        });

        it('PID file is cleaned up', () => {
            expect(fs.existsSync(pidFile)).toBe(false);
        });
    });

    describe('start / start again / restart / stop on a free port', () => {
        let port: number;
        let pid: number;

        const portEnv = (): Record<string, string> => ({ PORT: String(port) });

        beforeAll(async () => {
            port = await freePort();
        });

        afterAll(() => {
            // Safety net if an assertion below aborted before the stop test ran
            run(CLI, ['stop'], portEnv());
        });

        it('acc start succeeds on a free port', () => {
            const r = run(CLI, ['start'], portEnv());
            expect(r.out, `code=${r.code}\n${r.out}`).toMatch(/now in orbit/);
            expect(r.code, `code=${r.code}\n${r.out}`).toBe(0);
        });

        it('proxy is listening', async () => {
            expect(await portOpen(port)).toBe(true);
        });

        it('PID file written', () => {
            pid = readPid();
            expect(Number.isNaN(pid)).toBe(false);
        });

        it('second acc start says already running', () => {
            const r = run(CLI, ['start'], portEnv());
            expect(r.out).toMatch(/already in orbit/);
        });

        it('acc restart succeeds', () => {
            const r = run(CLI, ['restart'], portEnv());
            expect(r.out, `code=${r.code}\n${r.out}`).toMatch(/now in orbit/);
            expect(r.code, `code=${r.code}\n${r.out}`).toBe(0);
        });

        it('restart started a new process', () => {
            const pid2 = readPid();
            expect(Number.isNaN(pid2), `old=${pid} new=${pid2}`).toBe(false);
            expect(pid2, `old=${pid} new=${pid2}`).not.toBe(pid);
        });

        it('acc stop takes it offline', () => {
            const r = run(CLI, ['stop'], portEnv());
            expect(r.out).toMatch(/taken offline/);
        });

        it('port is free after stop', async () => {
            await sleep(1500);
            expect(await portOpen(port)).toBe(false);
        });
    });
});
