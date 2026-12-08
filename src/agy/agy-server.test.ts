/**
 * Tests the agy backend through the running proxy: switching the backend from
 * the terminal, the flag and the web API, HTTP statuses and SSE, and the web
 * routes' protection. Starts its own server on a free port with a temporary
 * home folder and the fake agy.
 *
 * The fake agy is a POSIX shebang script, so every case that makes the server
 * start it is skipped on Windows. The cases that only start the server and
 * switch backends still run there.
 */

import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, it } from 'vitest';
import {
    FAKE_AGY, FAKE_AGY_RUNNABLE, PROJECT_ROOT, check, createAgyTestHome, defined, isAlive, sleep
} from './test-support.js';
import type { AgyTestHome, AnthropicRequest, ContentBlock, StreamEvent } from './test-support.js';

interface RunningServer {
    base: string;
    port: number;
    child: ChildProcess;
    log: () => string;
}

interface Preset {
    name: string;
    config: Record<string, string>;
}

/** The parts of the proxy's JSON answers these tests read. */
interface ApiJson {
    backend?: string;
    type?: string;
    model?: string;
    url?: string;
    error?: { type: string; message: string };
    content?: ContentBlock[];
    data?: { id: string }[];
    agy?: { signedIn?: boolean; effort?: string; model?: string };
    presets?: Preset[];
    config?: { env: Record<string, string> };
    missingModel?: string | null;
    defaultModel?: string;
}

interface ApiResponse {
    status: number;
    headers: Headers;
    text: string;
    json: ApiJson;
}

interface ApiOptions {
    method?: string;
    headers?: Record<string, string>;
    body?: object;
}

const TSX_ESM = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;

const freePort = (): Promise<number> => new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = server.address() as net.AddressInfo;
        server.close(() => resolve(port));
    });
});

const stopServer = (server: RunningServer): Promise<void> => new Promise((resolve) => {
    if (server.child.exitCode !== null || server.child.signalCode !== null) {
        resolve();
        return;
    }
    server.child.once('exit', () => resolve());
    server.child.kill('SIGTERM');
});

const events = (sse: string): StreamEvent[] =>
    sse.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)) as StreamEvent);

const streamedText = (sse: string): string =>
    events(sse).filter(e => e.delta?.type === 'text_delta').map(e => e.delta?.text).join('');

describe('agy backend through the proxy', { timeout: 120_000 }, () => {
    let home: AgyTestHome;
    let env: NodeJS.ProcessEnv;
    let server: RunningServer;
    /** Every server this file started, so a failed case cannot leave one running. */
    const started: RunningServer[] = [];

    /** Cases that make the server start the fake agy cannot run where it cannot be spawned. */
    const itFake = it.skipIf(!FAKE_AGY_RUNNABLE);

    const journal = () => home.journal();
    const sinceMark = (mark: number) => home.since(mark);
    const agyStarts = (): number => journal().filter(e => e.event === 'start').length;

    async function startServer(args: string[] = [], extraEnv: NodeJS.ProcessEnv = {}): Promise<RunningServer> {
        const port = await freePort();
        const child = spawn(process.execPath, ['--import', TSX_ESM, path.join(PROJECT_ROOT, 'src', 'index.js'), ...args], {
            cwd: home.temp, env: { ...env, ...extraEnv, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe']
        });
        let log = '';
        child.stdout?.on('data', (d: Buffer) => { log += d; });
        child.stderr?.on('data', (d: Buffer) => { log += d; });
        const running: RunningServer = { base: `http://127.0.0.1:${port}`, port, child, log: () => log };
        started.push(running);
        for (let i = 0; i < 100; i++) {
            if (log.includes('Server started successfully')) return running;
            await sleep(100);
        }
        child.kill('SIGKILL');
        throw new Error(`server did not start:\n${log}`);
    }

    const cli = (...args: string[]): string => execFileSync(process.execPath, [path.join(PROJECT_ROOT, 'bin', 'cli.js'), ...args], {
        cwd: home.temp, env, encoding: 'utf8'
    });

    const api = async (url: string, options: ApiOptions = {}): Promise<ApiResponse> => {
        const response = await fetch(`${server.base}${url}`, {
            method: options.method,
            headers: { 'Content-Type': 'application/json', ...options.headers },
            body: options.body ? JSON.stringify(options.body) : undefined,
            signal: AbortSignal.timeout(60000)
        });
        const text = await response.text();
        let json: ApiJson = {};
        try { json = JSON.parse(text) as ApiJson; } catch { /* SSE or plain text */ }
        return { status: response.status, headers: response.headers, text, json };
    };
    const message = (text: string, extra: Partial<AnthropicRequest> = {}): Promise<ApiResponse> => api('/v1/messages', {
        method: 'POST',
        body: { model: 'claude-opus-5-5', max_tokens: 100, messages: [{ role: 'user', content: text }], ...extra }
    });
    const backend = async (): Promise<string | undefined> => (await api('/api/backend')).json.backend;
    // With no accounts, Cloud Code waits for one; give it a moment and leave.
    const askCloudCode = (): Promise<string> => fetch(`${server.base}/v1/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(2000),
        body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'SCENARIO:hello' }] })
    }).then(response => response.text()).catch((error: Error) => error.name);

    beforeAll(() => {
        home = createAgyTestHome('agy-server-test-');
        env = {
            ...process.env,
            HOME: home.temp,
            USERPROFILE: home.temp,
            HOST: '127.0.0.1',
            AGY_BIN: FAKE_AGY,
            AGY_GEMINI_DIR: home.agyHome,
            FAKE_AGY_STATE: home.state,
            BACKEND: '',
            API_KEY: '',
            WEBUI_PASSWORD: '',
            // Never the real Claude Code settings.
            CLAUDE_CONFIG_PATH: path.join(home.temp, '.claude')
        };
        delete env.BACKEND;
        if (FAKE_AGY_RUNNABLE) fs.chmodSync(FAKE_AGY, 0o755);
    });

    afterAll(async () => {
        await Promise.all(started.map(stopServer));
        for (const running of started) running.child.kill('SIGKILL');
        home?.cleanup();
    });

    // ----- One server, started with the default backend and switched while it runs -----

    describe('a running server', () => {
        beforeAll(async () => {
            server = await startServer();
        });
        afterAll(async () => {
            await stopServer(server);
        });

        it('the backend is Cloud Code until switched, and agy is not started', async () => {
            check(await backend() === 'cloudcode', String(await backend()));
            const reply = await askCloudCode();
            check(!reply.includes('Hello world') && agyStarts() === 0, 'agy must stay off');
        });

        it('acc backend agy switches the running server', async () => {
            const output = cli('backend', 'agy');
            check(/Backend set to agy/.test(output), output);
            check(await backend() === 'agy', 'server switched');
            check(/Backend: agy/.test(cli('backend')), 'status command');
        });

        itFake('a streaming reply is valid SSE', async () => {
            const reply = await message('SCENARIO:hello', { stream: true });
            check(reply.status === 200, `${reply.status} ${reply.text}`);
            check(reply.headers.get('content-type')?.startsWith('text/event-stream'), String(reply.headers.get('content-type')));
            const types = events(reply.text).map(e => e.type).filter(t => t !== 'ping');
            check(types[0] === 'message_start' && types.at(-1) === 'message_stop', types.join(','));
            check(reply.text.includes('event: message_start\ndata: '), 'event lines');
        });

        itFake('a plain reply is an Anthropic message', async () => {
            const reply = await message('SCENARIO:hello');
            check(reply.status === 200 && reply.json.type === 'message', reply.text);
            check(reply.json.content?.[0].text === 'Hello world', reply.text);
        });

        itFake('a tool round trip works over HTTP', async () => {
            const body: AnthropicRequest = {
                model: 'claude-sonnet-5', max_tokens: 100, stream: true,
                tools: [{ type: 'custom', name: 'Read', input_schema: { type: 'object', properties: {} } }],
                messages: [{ role: 'user', content: 'SCENARIO:tool' }]
            };
            const first = events((await api('/v1/messages', { method: 'POST', body })).text);
            const use = defined(first.find(e => e.content_block?.type === 'tool_use')?.content_block, 'a tool_use block');
            check(defined(first.find(e => e.type === 'message_delta'), 'a message_delta').delta?.stop_reason === 'tool_use', 'stop reason');
            body.messages.push(
                { role: 'assistant', content: [{ ...use, input: { q: 'x' } }] },
                { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: 'DONE' }] }
            );
            const second = await api('/v1/messages', { method: 'POST', body });
            const text = streamedText(second.text);
            check(text === 'RESULT:DONE', text);
        });

        itFake('errors before the first event keep their HTTP status', async () => {
            for (const [scenario, status, type] of [
                ['quota-error', 400, 'invalid_request_error'],
                ['acp-error', 400, 'invalid_request_error']
            ] as const) {
                const reply = await message(`SCENARIO:${scenario}`, { stream: true });
                check(reply.status === status && reply.json.error?.type === type, `${scenario}: ${reply.status} ${reply.text}`);
            }
            const plain = await message('SCENARIO:capacity-error');
            check(plain.status === 529 && plain.json.error?.type === 'overloaded_error', `${plain.status} ${plain.text}`);
        });

        itFake('an error after partial text is sent as an SSE error event', async () => {
            const reply = await message('SCENARIO:silent-error', { stream: true });
            check(reply.status === 200, `${reply.status}`);
            const error = events(reply.text).find(e => e.type === 'error');
            check(/something broke/.test(error?.error?.message ?? ''), reply.text);
        });

        it('invalid requests are 400s', async () => {
            const noMessages = await api('/v1/messages', { method: 'POST', body: { model: 'claude-opus-5-5' } });
            check(noMessages.status === 400, `${noMessages.status} ${noMessages.text}`);
        });

        itFake('a web search over HTTP returns the server tool blocks', async () => {
            const tools: ContentBlock[] = [{ type: 'web_search_20250305', name: 'web_search' }];
            const streamed = await message('SCENARIO:search', { tools, stream: true });
            const blocks = events(streamed.text).filter(e => e.type === 'content_block_start').map(e => e.content_block?.type);
            check(JSON.stringify(blocks) === '["server_tool_use","web_search_tool_result","text"]', `${blocks} ${streamed.text.slice(0, 300)}`);
            const plain = await message('SCENARIO:search', { tools });
            const result = plain.json.content?.[1];
            check(Array.isArray(result?.content) && result.content.length === 3, plain.text);
        });

        itFake('closing the connection cancels the agy turn', async () => {
            const mark = journal().length;
            const request = http.request(`${server.base}/v1/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
            request.on('error', () => {});
            request.end(JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'SCENARIO:silent' }] }));
            for (let i = 0; i < 50 && !sinceMark(mark).some(e => e.event === 'prompt'); i++) await sleep(100);
            request.destroy();
            for (let i = 0; i < 30 && !sinceMark(mark).some(e => e.event === 'cancel'); i++) await sleep(100);
            check(sinceMark(mark).some(e => e.event === 'cancel'), 'no cancel');
        });

        itFake('the same for a request that does not stream', async () => {
            const mark = journal().length;
            const controller = new AbortController();
            const pending = fetch(`${server.base}/v1/messages`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
                body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'SCENARIO:silent' }] })
            }).catch(() => 'aborted');
            for (let i = 0; i < 50 && !sinceMark(mark).some(e => e.event === 'prompt'); i++) await sleep(100);
            controller.abort();
            await pending;
            for (let i = 0; i < 30 && !sinceMark(mark).some(e => e.event === 'cancel'); i++) await sleep(100);
            check(sinceMark(mark).some(e => e.event === 'cancel'), 'no cancel');
        });

        itFake('health, models and account limits answer for agy', async () => {
            const health = await api('/health');
            check(health.status === 200 && health.json.backend === 'agy' && health.json.agy?.signedIn, health.text);
            const models = await api('/v1/models');
            check(models.json.data?.some(m => m.id === 'gemini-4-hydrogen-low'), models.text);
            const table = await api('/account-limits?format=table');
            check(/agy backend/.test(table.text), table.text);
        });

        itFake('usage is counted under the model that answered', async () => {
            const history = (await api('/api/stats/history')).json;
            const text = JSON.stringify(history);
            check(text.includes('gemini') && !text.includes('"claude"'), text.slice(0, 300));
        });

        itFake('switching during a reply lets it finish on agy', async () => {
            const mark = journal().length;
            const pending = message('SCENARIO:slow', { stream: true });
            for (let i = 0; i < 50 && !sinceMark(mark).some(e => e.event === 'prompt'); i++) await sleep(50);
            const switched = await api('/api/backend', { method: 'POST', body: { backend: 'cloudcode' } });
            check(switched.json.backend === 'cloudcode', switched.text);
            const reply = await pending;
            const text = streamedText(reply.text);
            check(text === 'first second', reply.text);
            const starts = agyStarts();
            const after = await askCloudCode();
            check(!after.includes('Hello world') && agyStarts() === starts, 'the next request goes to Cloud Code (no accounts here)');
        });

        itFake('agy processes are closed after switching away', async () => {
            await sleep(300);
            const alive = [...new Set(journal().filter(e => e.event === 'start' && e.args.includes('--agent')).map(e => e.pid))]
                .filter(isAlive);
            check(alive.length === 0, `still running: ${alive}`);
        });

        it('web switching saves the choice and rejects unknown names', async () => {
            const bad = await api('/api/backend', { method: 'POST', body: { backend: 'openai' } });
            check(bad.status === 400, bad.text);
            await api('/api/backend', { method: 'POST', body: { backend: 'agy' } });
            check(JSON.parse(fs.readFileSync(home.configFile, 'utf8')).backend === 'agy', 'saved');
        });

        it('saving other settings keeps a backend chosen in the terminal', async () => {
            cli('backend', 'cloudcode');
            const saved = await api('/api/config', { method: 'POST', body: { logLevel: 'info' } });
            check(saved.status === 200, saved.text);
            check(JSON.parse(fs.readFileSync(home.configFile, 'utf8')).backend === 'cloudcode', 'kept');
            check(await backend() === 'cloudcode', 'active');
        });

        itFake('agy settings are saved and used', async () => {
            cli('backend', 'agy');
            const saved = await api('/api/agy/settings', { method: 'POST', body: { effort: 'low' } });
            check(saved.json.agy?.effort === 'low' && saved.json.agy.model === 'gemini-4-hydrogen', saved.text);
            const reply = await message('SCENARIO:settings');
            check(reply.json.content?.[0].text === 'gemini-4-hydrogen/low', reply.text);
            const bad = await api('/api/agy/settings', { method: 'POST', body: { effort: 'huge' } });
            check(bad.status === 400, bad.text);
        });

        it('a web page on another site cannot switch the backend or sign in', async () => {
            for (const url of ['/api/backend', '/api/agy/login', '/api/agy/logout']) {
                const reply = await api(url, { method: 'POST', body: { backend: 'cloudcode' }, headers: { Origin: 'https://evil.example' } });
                check(reply.status === 403, `${url}: ${reply.status}`);
            }
        });

        itFake('the web sign-in flow reaches agy', async () => {
            const start = await api('/api/agy/login', { method: 'POST', body: {} });
            check(start.json.url?.startsWith('https://accounts.google.com/'), start.text);
            const wrong = await api('/api/agy/login/complete', { method: 'POST', body: { code: 'nope' } });
            check(wrong.status === 400, wrong.text);
            await api('/api/agy/login', { method: 'POST', body: {} });
            const right = await api('/api/agy/login/complete', { method: 'POST', body: { code: 'good-code' } });
            check(right.status === 200, right.text);
        });
    });

    // ----- A fresh server for each of the rest -----

    describe('fresh servers', () => {
        afterEach(async () => {
            // A failed case must not leave its server running for the next one.
            await Promise.all(started.map(stopServer));
        });

        it('acc backend does not copy a config.json of the current folder', async () => {
            const saved = fs.readFileSync(home.configFile, 'utf8');
            fs.rmSync(home.configFile);
            const local = path.join(home.temp, 'config.json');
            fs.writeFileSync(local, JSON.stringify({ apiKey: 'local-only', logLevel: 'warn' }));
            try {
                cli('backend', 'agy');
                const written = JSON.parse(fs.readFileSync(home.configFile, 'utf8')) as Record<string, unknown>;
                check(written.backend === 'agy' && !('apiKey' in written), JSON.stringify(written));
                // The server still reads the local file beside the backend choice.
                server = await startServer();
                check((await api('/v1/models')).status === 401, 'local apiKey still applies');
                check(await backend() === 'agy', 'backend applied');
                await stopServer(server);
            } finally {
                fs.rmSync(local);
                fs.writeFileSync(home.configFile, saved);
            }
        });

        it('--backend=agy wins over the saved choice until it is switched', async () => {
            cli('backend', 'cloudcode');
            server = await startServer(['--backend=agy']);
            check(await backend() === 'agy', 'flag');
            await sleep(20);
            cli('backend', 'cloudcode');
            check(await backend() === 'cloudcode', 'terminal switch wins afterwards');
            await stopServer(server);
            server = await startServer(['--backend', 'agy']);
            check(await backend() === 'agy', 'space form');
            await stopServer(server);
            server = await startServer(['--backend=nonsense']);
            check(await backend() === 'cloudcode' && /Unknown backend/.test(server.log()), 'unknown name ignored');
            await stopServer(server);
        });

        it('with a WebUI password the agy routes need it', async () => {
            server = await startServer(['--backend=agy'], { WEBUI_PASSWORD: 'secret' });
            for (const url of ['/api/backend', '/api/agy/status']) {
                check((await api(url)).status === 401, `${url} open`);
            }
            check((await api('/api/agy/login', { method: 'POST', body: {} })).status === 401, 'login open');
            const allowed = await api('/api/backend', { headers: { 'x-webui-password': 'secret' } });
            check(allowed.json.backend === 'agy', allowed.text);
            await stopServer(server);
        });

        itFake('old conversations are deleted from the proxy\'s own folder', async () => {
            const mark = journal().length;
            server = await startServer(['--backend=agy'], { AGY_GEMINI_DIR: '' });
            await message('SCENARIO:hello');
            for (let i = 0; i < 30 && !sinceMark(mark).some(e => e.event === 'prune'); i++) await sleep(100);
            const prune = sinceMark(mark).find(e => e.event === 'prune');
            const own = `--gemini_dir=${path.join(home.temp, '.config', 'antigravity-proxy', 'agy')}`;
            check(prune?.args.includes(own) && prune.args.includes('7d'), JSON.stringify(prune));
            await stopServer(server);
        });

        itFake('a sign-in from the terminal reaches the running server', async () => {
            server = await startServer(['--backend=agy']);
            const mark = journal().length;
            await message('SCENARIO:hello');
            const worker = defined(sinceMark(mark).find(e => e.event === 'start' && e.args.includes('--agent')), 'a worker start').pid;
            check((await api('/api/agy/status')).json.agy?.signedIn === true, 'signed in');
            const before = agyStarts();
            fs.writeFileSync(path.join(home.state, 'signed-out'), '');
            execFileSync(process.execPath, [path.join(PROJECT_ROOT, 'bin', 'cli.js'), 'agy', 'login'], { cwd: home.temp, env, input: 'good-code\n' });
            const reply = await message('SCENARIO:hello');
            check(reply.status === 200 && agyStarts() > before, `no new process: ${agyStarts()} ${before}`);
            await sleep(200);
            check(!isAlive(worker), 'the process with the earlier sign-in is still running');
            const signedOut = cli('agy', 'logout');
            check(/signed out/.test(signedOut), signedOut);
            check((await api('/api/agy/status')).json.agy?.signedIn === false, 'status cache dropped');
            check((await message('SCENARIO:hello')).status === 400, 'old process not reused after sign-out');
            fs.rmSync(path.join(home.state, 'signed-out'));
            await stopServer(server);
        });

        it('terminal commands show the backend and what applies to it', async () => {
            cli('backend', 'agy');
            check(/Note: the agy backend is selected/.test(cli('accounts', 'list')), 'accounts note');
            server = await startServer();
            check(/acc agy login/.test(server.log()) && !/npm run accounts/.test(server.log()), 'agy banner');
            await stopServer(server);
            cli('backend', 'cloudcode');
            check(!/Note: the agy backend/.test(cli('accounts', 'list')), 'no note');
            server = await startServer();
            check(/npm run accounts/.test(server.log()), 'pool banner');
            await stopServer(server);
        });

        itFake('the agy Claude Code preset is offered in agy mode and written where Claude Code reads', async () => {
            server = await startServer(['--backend=agy']);
            const { presets } = (await api('/api/claude/presets')).json;
            const [first] = defined(presets, 'presets');
            check(first.name === 'Antigravity CLI (agy)' && first.config.ANTHROPIC_MODEL === 'gemini-4-hydrogen[1m]', JSON.stringify(first));
            check(first.config.ANTHROPIC_BASE_URL.endsWith(`:${server.port}`), first.config.ANTHROPIC_BASE_URL);
            const saved = await api('/api/claude/config', { method: 'POST', body: { env: first.config } });
            check(saved.status === 200, saved.text);
            const written = JSON.parse(fs.readFileSync(path.join(home.temp, '.claude', 'settings.json'), 'utf8')) as { env: Record<string, string> };
            check(written.env.ANTHROPIC_DEFAULT_HAIKU_MODEL === 'gemini-4-hydrogen-low[1m]', JSON.stringify(written));
            await api('/api/claude/mode', { method: 'POST', body: { mode: 'paid' } });
            const proxy = await api('/api/claude/mode', { method: 'POST', body: { mode: 'proxy' } });
            check(proxy.json.config?.env.ANTHROPIC_MODEL === 'gemini-4-hydrogen[1m]', proxy.text);
            await api('/api/backend', { method: 'POST', body: { backend: 'cloudcode' } });
            const after = defined((await api('/api/claude/presets')).json.presets, 'presets');
            check(!after.some(preset => preset.name === first.name), 'agy preset hidden for Cloud Code');
            await stopServer(server);
        });

        itFake('a retired default model is reported to the web UI and the terminal', async () => {
            server = await startServer(['--backend=agy']);
            const set = await api('/api/agy/settings', { method: 'POST', body: { model: 'gemini-3-gone' } });
            check(set.status === 200, set.text);
            const choice = (await api('/api/agy/models')).json;
            check(choice.missingModel === 'gemini-3-gone' && choice.defaultModel === 'gemini-4-hydrogen', JSON.stringify(choice));
            const [preset] = defined((await api('/api/claude/presets')).json.presets, 'presets');
            check(preset.config.ANTHROPIC_MODEL === 'gemini-4-hydrogen[1m]', preset.config.ANTHROPIC_MODEL);
            const reply = await message('SCENARIO:hello');
            check(reply.json.model?.startsWith('gemini-4-hydrogen-'), String(reply.json.model));
            check(/no longer offers gemini-3-gone/.test(server.log()), 'logged');
            check(/gemini-3-gone is no longer offered; gemini-4-hydrogen answers/.test(cli('agy', 'status')), 'terminal notice');
            await api('/api/agy/settings', { method: 'POST', body: { model: 'gemini-4-hydrogen' } });
            check((await api('/api/agy/models')).json.missingModel === null, 'cleared');
            check(!/no longer offered/.test(cli('agy', 'status')), 'no notice');
            await stopServer(server);
        });

        itFake('in agy mode the account pool is never started', async () => {
            server = await startServer(['--backend=agy']);
            await message('SCENARIO:hello');
            for (const url of ['/health', '/v1/models', '/account-limits?includeHistory=true', '/api/account-quotas', '/v1/account-quotas', '/api/backend', '/api/agy/quota']) {
                const reply = await api(url);
                check(reply.status === 200, `${url}: ${reply.status} ${reply.text}`);
            }
            check(!/Account pool initialized|ModelCatalog/.test(server.log()), server.log().slice(-800));
            await stopServer(server);
        });

        itFake('stopping the server stops agy', async () => {
            server = await startServer(['--backend=agy']);
            await message('SCENARIO:hello');
            await stopServer(server);
            await sleep(500);
            const alive = [...new Set(journal().filter(e => e.event === 'start').map(e => e.pid))].filter(isAlive);
            check(alive.length === 0, `still running: ${alive}`);
        });
    });
});

