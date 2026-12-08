/**
 * Tests the agy backend against a fake agy (tests/helpers/fake-agy.mjs): turns,
 * tool calls across requests, session reuse, failures and edge cases. No
 * server, network or Google account is needed.
 *
 * The fake agy is a POSIX shebang script, so every case that has to start it
 * is skipped on Windows. The rest (pure functions of the backend) always runs.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
    FAKE_AGY, FAKE_AGY_RUNNABLE, blocksOf, check, createAgyTestHome, defined, failure, isAlive, patchEnv, sleep
} from './test-support.js';
import type {
    AgyFailure, AgyTestHome, AnthropicMessage, AnthropicRequest, ChatMessage, ContentBlock, MessageContent, StreamEvent
} from './test-support.js';

interface AgyBackend {
    sendMessage(request: AnthropicRequest, options?: { signal?: AbortSignal }): Promise<AnthropicMessage>;
    sendMessageStream(request: AnthropicRequest, options?: { signal?: AbortSignal }): AsyncGenerator<StreamEvent>;
    retire(): void;
    shutdown(): void;
}

interface AgyStatus {
    installed: boolean;
    signedIn: boolean;
}

interface ModelChoice {
    models: { id: string }[];
    stale?: boolean;
    missingModel: string | null;
    defaultModel: string;
}

interface AgyAccount {
    getStatus(options?: { refresh?: boolean }): Promise<AgyStatus>;
    listModels(): Promise<{ object: string; data: { id: string }[] }>;
    getModelChoice(): Promise<ModelChoice>;
    getQuota(): Promise<{ groups: { name: string; windows: { remainingFraction: number; window: string; resetTime?: string }[] }[] }>;
    validateAgySettings(settings: { model?: string; effort?: string }): { model?: string };
    startLogin(): Promise<{ url: string }>;
    finishLogin(code: string): Promise<unknown>;
    logout(): Promise<void>;
}

interface ProxyConfig {
    config: { agy: { webSearch: boolean; modelsCacheSeconds: number; model: string } };
}

interface GooglePart {
    thought?: boolean;
    thoughtSignature?: string;
    functionCall?: { name: string };
    functionResponse?: unknown;
}

interface BinaryModule {
    findAgyBinary(): string | null;
    getAgyHome(): string;
    agyEnv(): Record<string, string | undefined>;
    accountStamp(): string;
    markAccountChanged(): void;
}

const INSTALL_HINT = process.platform === 'win32' ? /install\.ps1/ : /install\.sh/;

describe('agy backend', { timeout: 60_000 }, () => {
    let home: AgyTestHome;
    let restoreEnv: () => void;
    let agy: AgyBackend;
    let account: AgyAccount;

    /** Cases that start the fake agy cannot run where it cannot be spawned. */
    const itFake = it.skipIf(!FAKE_AGY_RUNNABLE);

    beforeAll(async () => {
        home = createAgyTestHome('agy-test-', {
            agy: { maxProcesses: 2, responseTimeoutSeconds: 2, toolWaitMs: 2500 },
            streamPingIntervalMs: 200
        });
        // Set before the backend modules load: they read the home folder at import.
        restoreEnv = patchEnv({
            HOME: home.temp,
            USERPROFILE: home.temp,
            AGY_BIN: FAKE_AGY,
            AGY_GEMINI_DIR: home.agyHome,
            FAKE_AGY_STATE: home.state,
            GEMINI_API_KEY: 'must-not-reach-agy'
        });
        if (FAKE_AGY_RUNNABLE) fs.chmodSync(FAKE_AGY, 0o755);
        agy = (await import('./index.js')) as unknown as AgyBackend;
        account = (await import('./account.js')) as unknown as AgyAccount;
    }, 60_000);

    afterAll(() => {
        agy?.shutdown();
        restoreEnv?.();
        home?.cleanup();
    });

    const journal = () => home.journal();
    const since = (mark: number) => home.since(mark);
    const entries = (mark: number, event: string) => home.entries(mark, event);

    const TOOLS: ContentBlock[] = [{
        type: 'custom',
        name: 'Read',
        description: 'Read a file',
        input_schema: { type: 'object', properties: { q: { type: 'string' } } }
    }, {
        type: 'custom',
        name: 'Bash',
        description: 'Run a command',
        input_schema: { type: 'object', properties: { q: { type: 'string' } } }
    }];

    const request = (text: string, extra: Partial<AnthropicRequest> = {}): AnthropicRequest => ({
        model: 'claude-opus-5-5',
        max_tokens: 1000,
        system: 'You are a test.',
        messages: [{ role: 'user', content: text }],
        ...extra
    });
    const textOf = (message: AnthropicMessage): string => message.content.filter(b => b.type === 'text').map(b => b.text).join('');
    const toolUses = (message: AnthropicMessage): ContentBlock[] => message.content.filter(b => b.type === 'tool_use');
    const resultFor = (use: ContentBlock, content: MessageContent, isError?: boolean): ContentBlock => ({
        type: 'tool_result', tool_use_id: use.id, content: content as ContentBlock[], ...(isError ? { is_error: true } : {})
    });
    /** The request that follows `message` in the same conversation. */
    const next = (req: AnthropicRequest, message: { content: ContentBlock[] }, content: MessageContent): AnthropicRequest => ({
        ...req,
        messages: [...req.messages, { role: 'assistant', content: message.content }, { role: 'user', content }]
    });
    async function collect(generator: AsyncGenerator<StreamEvent>): Promise<StreamEvent[]> {
        const events: StreamEvent[] = [];
        for await (const event of generator) events.push(event);
        return events;
    }
    const aliveProcesses = (pids: Iterable<number>): number[] => [...pids].filter(isAlive);
    const lastPromptSession = (): string => defined(journal().filter(e => e.event === 'prompt').at(-1), 'a prompt').sessionId;

    // ----- Replies -----

    describe('replies', () => {
        itFake('text and thinking come back as Anthropic blocks', async () => {
            const message = await agy.sendMessage(request('SCENARIO:hello', { thinking: { type: 'enabled', budget_tokens: 2000 } }));
            check(message.content[0].type === 'thinking' && message.content[0].thinking === 'Let me think.', 'thinking first');
            check(!message.content[0].signature, 'no made-up signature');
            check(textOf(message) === 'Hello world', `text: ${textOf(message)}`);
            check(message.stop_reason === 'end_turn', String(message.stop_reason));
            check(message.usage.input_tokens > 4000, `context usage reported: ${message.usage.input_tokens}`);
            check(message.usage.output_tokens > 0, 'output tokens');
        });

        itFake('thinking is left out when the request does not ask for it', async () => {
            const message = await agy.sendMessage(request('SCENARIO:hello'));
            check(message.content.every(b => b.type === 'text'), JSON.stringify(message.content));
        });

        itFake('stream events are well formed', async () => {
            const events = await collect(agy.sendMessageStream(request('SCENARIO:hello', { thinking: { type: 'adaptive' } })));
            const types = events.map(e => e.type).filter(t => t !== 'ping');
            check(types[0] === 'message_start' && types.at(-1) === 'message_stop' && types.at(-2) === 'message_delta', types.join(','));
            check((events[0].message?.usage.input_tokens ?? 0) > 0, 'input tokens from the start');
            const starts = events.filter(e => e.type === 'content_block_start').map(e => e.index);
            const stops = events.filter(e => e.type === 'content_block_stop').map(e => e.index);
            check(JSON.stringify(starts) === '[0,1]' && JSON.stringify(stops) === '[0,1]', `blocks ${starts} ${stops}`);
        });

        itFake('a silent gap inside a reply sends pings', async () => {
            const events = await collect(agy.sendMessageStream(request('SCENARIO:slow')));
            check(events.some(e => e.type === 'ping'), 'no ping');
            const text = events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta?.text).join('');
            check(text === 'first second', text);
        });

        itFake('agy runs with file token storage and no API key; billing header dropped', async () => {
            const mark = journal().length;
            await agy.sendMessage(request('SCENARIO:hello', {
                system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=1;' }, { type: 'text', text: 'Unique system.' }]
            }));
            const prompt = defined(entries(mark, 'prompt')[0].blocks[0].text, 'prompt text');
            check(prompt.startsWith('<system-instructions>\nUnique system.\n</system-instructions>'), prompt);
            const start = defined(journal().find(e => e.event === 'start' && e.args.includes('--agent')), 'a worker start');
            check(start.fileTokens === 'true', 'file token storage');
            check(start.apiKey === null, 'API key removed from the environment');
            check(!start.args.some(a => a.includes('dangerously')), 'never skips permissions');
            check(start.args.includes(`--gemini_dir=${home.agyHome}`), 'own folder');
        });

        itFake('the agy folder gets an agent without tools and a long tool timeout', async () => {
            const agent = fs.readFileSync(path.join(home.agyHome, 'proxy', 'workspace', '.agents', 'agents', 'claude-code-proxy', 'agent.md'), 'utf8');
            check(/^tools: \[\]$/m.test(agent) && /^inheritMcp: false$/m.test(agent), agent);
            const config = defined(journal().find(e => e.event === 'mcp_config'), 'an mcp_config entry');
            check(config.timeoutSeconds >= 3600, `timeout ${config.timeoutSeconds}`);
        });

        itFake('server/discover is answered as unknown and the tool list is still read', async () => {
            const discover = journal().find(e => e.event === 'discover');
            check(discover?.error === -32601, JSON.stringify(discover));
            check(journal().some(e => e.event === 'tools'), 'tools read');
        });
    });

    // ----- Model and effort -----

    describe('model and effort', () => {
        const settingsOf = async (extra: Partial<AnthropicRequest>): Promise<string> =>
            textOf(await agy.sendMessage(request('SCENARIO:settings', extra)));

        itFake('Claude names use the configured model; effort comes from the request', async () => {
            check(await settingsOf({}) === 'gemini-4-hydrogen/medium', 'default');
            check(await settingsOf({ output_config: { effort: 'low' } }) === 'gemini-4-hydrogen/low', 'effort');
            check(await settingsOf({ output_config: { effort: 'max' } }) === 'gemini-4-hydrogen/high', 'max clamps to the highest offered');
            check(await settingsOf({ thinking: { type: 'enabled', budget_tokens: 31999 } }) === 'gemini-4-hydrogen/high', 'budget');
            check(await settingsOf({ thinking: { type: 'disabled' } }) === 'gemini-4-hydrogen/low', 'disabled');
        });

        itFake('/model with an agy id picks it, with its level and a [1m] tag', async () => {
            check(await settingsOf({ model: 'gemini-4-hydrogen-low', output_config: { effort: 'high' } }) === 'gemini-4-hydrogen/low', 'level in the name');
            check(await settingsOf({ model: 'gemini-4-hydrogen-high[1m]' }) === 'gemini-4-hydrogen/high', '[1m]');
            check(await settingsOf({ model: 'other-model' }) === 'other-model/medium', 'another offered model');
            check(await settingsOf({ model: 'gemini-9-unknown' }) === 'gemini-4-hydrogen/medium', 'unknown falls back');
        });

        itFake('the reply names the model that answered', async () => {
            const message = await agy.sendMessage(request('SCENARIO:hello', { output_config: { effort: 'low' } }));
            check(message.model === 'gemini-4-hydrogen-low', message.model);
        });
    });

    // ----- Sessions -----

    describe('sessions', () => {
        const sessionOf = (message: AnthropicMessage): string | undefined => textOf(message).match(/session=([\w-]+)/)?.[1];
        const promptsAfter = (mark: number) => entries(mark, 'prompt');
        const chat = async (messages: ChatMessage[], extra: Partial<AnthropicRequest> = {}): Promise<AnthropicMessage> =>
            agy.sendMessage(request('', { messages, ...extra }));

        itFake('a follow-up reuses the session and sends only the new message', async () => {
            const first = request('SCENARIO:session');
            const reply = await agy.sendMessage(first);
            const mark = journal().length;
            const second = await agy.sendMessage(next(first, reply, 'again SCENARIO:session'));
            check(sessionOf(second) === sessionOf(reply), 'same session');
            const prompt = entries(mark, 'prompt')[0].blocks[0].text;
            check(prompt === 'again SCENARIO:session', `prompt: ${prompt}`);
        });

        itFake('what Claude Code rewrites does not lose the session: reminders, cleared tool results, dropped thinking', async () => {
            const first = request('SCENARIO:tool', { tools: TOOLS });
            const reply = await agy.sendMessage(first);
            const use = toolUses(reply)[0];
            const afterTool = next(first, reply, [resultFor(use, 'FILE BODY')]);
            const answer = await agy.sendMessage(afterTool);
            const session = lastPromptSession();
            // The next request, as Claude Code rewrites it.
            const messages: ChatMessage[] = [
                { role: 'user', content: [{ type: 'text', text: first.messages[0].content as string }, { type: 'text', text: '<system-reminder>today is Tuesday</system-reminder>' }] },
                { role: 'assistant', content: [{ type: 'thinking', thinking: 'dropped' }, ...reply.content] },
                { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: '[Old tool result content cleared]' }] },
                { role: 'assistant', content: [{ type: 'text', text: textOf(answer) }] },
                { role: 'user', content: 'and now SCENARIO:session' }
            ];
            const mark = journal().length;
            await agy.sendMessage({ ...first, messages });
            const [prompt] = promptsAfter(mark);
            check(prompt.sessionId === session, 'a new session was started');
            check(prompt.blocks.map(b => b.text).join('') === 'and now SCENARIO:session', JSON.stringify(prompt.blocks));
        });

        itFake('turns the session missed are sent as a transcript with the new message', async () => {
            const first = request('SCENARIO:session');
            const one = await agy.sendMessage(first);
            const session = lastPromptSession();
            const mark = journal().length;
            const messages: ChatMessage[] = [...first.messages, { role: 'assistant', content: textOf(one) },
                { role: 'user', content: 'asked elsewhere' }, { role: 'assistant', content: 'answered elsewhere' },
                { role: 'user', content: 'back here SCENARIO:session' }];
            await agy.sendMessage({ ...first, messages });
            const [prompt] = promptsAfter(mark);
            const sent = prompt.blocks.map(b => b.text).join('\n');
            check(prompt.sessionId === session, 'a new session was started');
            check(sent.includes('asked elsewhere') && sent.includes('answered elsewhere') && /new message:\nback here/.test(sent), sent);
        });

        itFake('conversations that start the same stay apart once they differ', async () => {
            const start = request('SCENARIO:hello same start');
            const answer = 'Hello world';
            const a1 = await agy.sendMessage(start);
            const sessionA = lastPromptSession();
            await agy.sendMessage(start);
            const sessionB = lastPromptSession();
            check(sessionA !== sessionB, 'two sessions');
            const base: ChatMessage[] = [...start.messages, { role: 'assistant', content: answer }];
            let mark = journal().length;
            await chat([...base, { role: 'user', content: 'SCENARIO:hello only A' }]);
            const sessionOfFirst = promptsAfter(mark)[0].sessionId;
            // The other conversation must reach the other session, then each its own.
            mark = journal().length;
            await chat([...base, { role: 'user', content: 'SCENARIO:hello only B' }]);
            const sessionOfSecond = promptsAfter(mark)[0].sessionId;
            check(new Set([sessionOfFirst, sessionOfSecond]).size === 2, 'the same session served both');
            check([sessionA, sessionB].includes(sessionOfFirst) && [sessionA, sessionB].includes(sessionOfSecond), 'new sessions were started');
            mark = journal().length;
            await chat([...base, { role: 'user', content: 'SCENARIO:hello only A' }, { role: 'assistant', content: answer }, { role: 'user', content: 'SCENARIO:hello more A' }]);
            check(promptsAfter(mark)[0].sessionId === sessionOfFirst, 'A went to another conversation\'s session');
            check(a1.stop_reason === 'end_turn', 'ok');
        });

        itFake('an edited earlier message still finds the session by its last reply', async () => {
            const first = request('SCENARIO:session');
            const one = await agy.sendMessage(first);
            const sessionId = lastPromptSession();
            const history: ChatMessage[] = [...first.messages, { role: 'assistant', content: textOf(one) }, { role: 'user', content: 'second SCENARIO:session' }];
            const two = await chat(history);
            const edited: ChatMessage[] = [...first.messages, { role: 'assistant', content: textOf(one) }, { role: 'user', content: 'second, reworded SCENARIO:session' },
                { role: 'assistant', content: textOf(two) }, { role: 'user', content: 'third SCENARIO:session' }];
            const mark = journal().length;
            await chat(edited);
            const [prompt] = promptsAfter(mark);
            check(prompt.sessionId === sessionId && prompt.blocks[0].text === 'third SCENARIO:session', JSON.stringify(prompt));
        });

        itFake('an edited history starts a new session with a transcript', async () => {
            const first = request('SCENARIO:session');
            const reply = await agy.sendMessage(first);
            const mark = journal().length;
            const edited = next(first, { content: [{ type: 'text', text: 'something else' }] }, 'SCENARIO:session');
            const second = await agy.sendMessage(edited);
            check(sessionOf(second) !== sessionOf(reply), 'new session');
            const prompt = defined(entries(mark, 'prompt')[0].blocks[0].text, 'prompt text');
            check(prompt.includes('<conversation_history>') && prompt.includes('something else'), prompt);
        });

        itFake('a changed system prompt starts a new session', async () => {
            const first = request('SCENARIO:session');
            const reply = await agy.sendMessage(first);
            const second = await agy.sendMessage({ ...next(first, reply, 'SCENARIO:session'), system: 'Different.' });
            check(sessionOf(second) !== sessionOf(reply), 'new session');
        });

        itFake('text that starts with "/" is never sent as an agy command', async () => {
            const mark = journal().length;
            await agy.sendMessage(request('/plan SCENARIO:hello'));
            const prompt = defined(entries(mark, 'prompt')[0].blocks[0].text, 'prompt text');
            check(!prompt.startsWith('/') && prompt.includes('/plan'), prompt);
        });

        itFake('images and documents reach agy as ACP blocks', async () => {
            const mark = journal().length;
            await agy.sendMessage(request('', { messages: [{ role: 'user', content: [
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
                { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'BBBB' }, title: 'a b.pdf' },
                { type: 'text', text: 'SCENARIO:hello', cache_control: { type: 'ephemeral' } }
            ] }] }));
            const { blocks } = entries(mark, 'prompt')[0];
            check(blocks[1].type === 'image' && blocks[1].mimeType === 'image/png' && blocks[1].data === 'AAAA', JSON.stringify(blocks[1]));
            check(blocks[2].type === 'resource' && blocks[2].resource?.blob === 'BBBB', JSON.stringify(blocks[2]));
            check(!JSON.stringify(blocks).includes('cache_control'), 'cache_control stripped');
        });
    });

    // ----- Tools -----

    describe('tools', () => {
        const sessionOf = (message: AnthropicMessage): string | undefined => textOf(message).match(/session=([\w-]+)/)?.[1];
        const toolRequest = (scenario: string, extra: Partial<AnthropicRequest> = {}): AnthropicRequest =>
            request(`SCENARIO:${scenario}`, { tools: TOOLS, ...extra });

        itFake('a tool call ends the reply and the result continues the same turn', async () => {
            const first = toolRequest('tool');
            const mark = journal().length;
            const reply = await agy.sendMessage(first);
            const [use] = toolUses(reply);
            check(reply.stop_reason === 'tool_use' && use.name === 'Read', JSON.stringify(reply));
            check(JSON.stringify(use.input) === '{"q":"x"}', `agy's toolSummary removed: ${JSON.stringify(use.input)}`);
            const final = await agy.sendMessage(next(first, reply, [resultFor(use, 'FILE BODY')]));
            check(textOf(final) === 'RESULT:FILE BODY', textOf(final));
            check(final.stop_reason === 'end_turn', String(final.stop_reason));
            check(entries(mark, 'prompt').length === 1, 'one agy prompt for both requests');
            check(entries(mark, 'permission')[0].option === 'allow', 'our tool allowed');
        });

        itFake('text before a tool call stays in the same reply', async () => {
            const first = toolRequest('preamble-tool');
            const reply = await agy.sendMessage(first);
            check(reply.content[0].text === 'Let me check.' && reply.content[1].type === 'tool_use', JSON.stringify(reply.content));
            await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'ok')]));
        });

        itFake('text arriving just after the call is kept before it', async () => {
            const first = toolRequest('late-text');
            const reply = await agy.sendMessage(first);
            check(reply.content[0].text === 'trailing words' && reply.content[1].type === 'tool_use', JSON.stringify(reply.content));
            await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'ok')]));
        });

        itFake('two tool calls in a row each get their own round trip', async () => {
            const first = toolRequest('two-tools');
            const one = await agy.sendMessage(first);
            const second = next(first, one, [resultFor(toolUses(one)[0], 'A')]);
            const two = await agy.sendMessage(second);
            check(two.stop_reason === 'tool_use', JSON.stringify(two));
            const final = await agy.sendMessage(next(second, two, [resultFor(toolUses(two)[0], 'B')]));
            check(textOf(final) === 'RESULTS:A,B', textOf(final));
        });

        itFake('parallel calls arrive in one reply and take one request to answer', async () => {
            const first = toolRequest('parallel');
            const reply = await agy.sendMessage(first);
            const uses = toolUses(reply);
            check(uses.length === 2 && uses[0].id !== uses[1].id, JSON.stringify(reply.content));
            const final = await agy.sendMessage(next(first, reply, uses.map(u => resultFor(u, u.name ?? ''))));
            check(textOf(final) === 'RESULTS:Read,Bash', textOf(final));
        });

        itFake('errors, images and added messages go back with the tool result', async () => {
            const first = toolRequest('tool');
            const reply = await agy.sendMessage(first);
            const mark = journal().length;
            const final = await agy.sendMessage(next(first, reply, [
                resultFor(toolUses(reply)[0], [
                    { type: 'text', text: 'boom' },
                    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'CCCC' } }
                ], true),
                { type: 'text', text: 'user interrupts' }
            ]));
            const { result } = entries(mark, 'tool_result')[0];
            check(result.isError === true, 'error flag');
            check(result.content[1].type === 'image' && result.content[1].data === 'CCCC', JSON.stringify(result.content));
            check(result.content.some(c => c.text === 'user interrupts'), 'extra message kept');
            check(textOf(final).endsWith('(error)'), textOf(final));
        });

        itFake('long and unusual tool names are shortened for agy and restored', async () => {
            const name = 'mcp__plugin_some-very-long.server__and_an_even_longer_tool_name_for_testing';
            const mark = journal().length;
            const tools: ContentBlock[] = [{ type: 'custom', name, input_schema: { type: 'object', properties: {} } }];
            const first = request('SCENARIO:tool', { tools });
            const reply = await agy.sendMessage(first);
            const listed = entries(mark, 'tools').at(-1)?.names || defined(journal().filter(e => e.event === 'tools').at(-1), 'a tools entry').names;
            check(listed[0].length <= 50 && /^[\w-]+$/.test(listed[0]), `alias ${listed[0]}`);
            check(toolUses(reply)[0].name === name, String(toolUses(reply)[0].name));
            await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'ok')]));
        });

        itFake('a changed tool list is read again before the next prompt', async () => {
            const first = request('SCENARIO:session', { tools: TOOLS });
            const reply = await agy.sendMessage(first);
            const mark = journal().length;
            await agy.sendMessage({
                ...next(first, reply, 'SCENARIO:session'),
                tools: [...TOOLS, { type: 'custom', name: 'Added', input_schema: { type: 'object', properties: {} } }]
            });
            const order = since(mark).map(e => e.event);
            check(order.indexOf('tools') >= 0 && order.indexOf('tools') < order.indexOf('prompt'), order.join(','));
            check(entries(mark, 'tools')[0].names.includes('Added'), 'new tool listed');
        });

        itFake('a tool the request does not offer is refused without reaching the client', async () => {
            const reply = await agy.sendMessage(toolRequest('unknown-tool'));
            check(reply.stop_reason === 'end_turn' && textOf(reply).includes('(error)'), JSON.stringify(reply.content));
        });

        itFake('on-demand tools are offered once loaded, and the reference names them', async () => {
            const schema = { type: 'object', properties: {} };
            const long = 'mcp__company-platform-deployments__lookup_the_current_deployment_status_for_service_alpha';
            const base: ContentBlock[] = [{ type: 'custom', name: 'ToolSearch', input_schema: schema }];
            const deferred: ContentBlock[] = [{ type: 'custom', name: 'DeferredToolPlaceholder', input_schema: schema, defer_loading: true }];
            const first = request('SCENARIO:tool TOOL=ToolSearch', { tools: [...base, ...deferred] });
            let mark = journal().length;
            const reply = await agy.sendMessage(first);
            check(JSON.stringify(entries(mark, 'tools').at(-1)?.names ?? defined(journal().filter(e => e.event === 'tools').at(-1), 'a tools entry').names) === '["ToolSearch"]', 'placeholder hidden');
            mark = journal().length;
            const final = await agy.sendMessage({
                ...next(first, reply, [resultFor(toolUses(reply)[0], [{ type: 'tool_reference', tool_name: long }])]),
                tools: [...base, ...deferred, { type: 'custom', name: long, input_schema: schema, defer_loading: true }]
            });
            const listed = entries(mark, 'tools')[0].names;
            const alias = listed.find(name => name !== 'ToolSearch');
            // agy sees new tools only in a new turn, so the same session gets one.
            const order = since(mark).map(e => e.event);
            const [prompt] = entries(mark, 'prompt');
            check(listed.length === 2 && order.indexOf('cancel') < order.indexOf('tools') && order.indexOf('tools') < order.indexOf('prompt'), `${listed} ${order}`);
            check(prompt.sessionId === defined(entries(0, 'prompt').at(-2), 'the earlier prompt').sessionId, 'same session');
            const text = prompt.blocks.map(b => b.text).join(' ');
            check(text.includes(`mcp_ide-tools_${alias}`) && text.includes(long) && text.includes('do not repeat'), text);
            check(final.stop_reason, JSON.stringify(final));
        });

        itFake('permission for an agy tool is refused', async () => {
            const reply = await agy.sendMessage(toolRequest('builtin'));
            check(textOf(reply) === 'permission:deny', textOf(reply));
        });

        itFake('tool_choice none offers no tools; a named tool offers only that one', async () => {
            let mark = journal().length;
            await agy.sendMessage(toolRequest('hello', { tool_choice: { type: 'none' } }));
            check(entries(mark, 'tools').every(e => e.names.length === 0), 'no tools');
            mark = journal().length;
            const first = toolRequest('tool', { tool_choice: { type: 'tool', name: 'Bash' } });
            const reply = await agy.sendMessage(first);
            check(toolUses(reply)[0].name === 'Bash', JSON.stringify(reply.content));
            const prompt = entries(mark, 'prompt')[0].blocks.map(b => b.text).join('\n');
            check(prompt.includes('must call the tool Bash'), prompt);
            await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'ok')]));
        });

        itFake('a result for an unknown call starts a new session with the history', async () => {
            const mark = journal().length;
            const reply = await agy.sendMessage({
                ...toolRequest('hello'),
                messages: [
                    { role: 'user', content: 'SCENARIO:hello' },
                    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_gone', name: 'Read', input: {} }] },
                    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_gone', content: 'late' }] }
                ]
            });
            check(textOf(reply) === 'Hello world', textOf(reply));
            const prompt = defined(entries(mark, 'prompt')[0].blocks[0].text, 'prompt text');
            check(prompt.includes('<tool_result id="toolu_gone">') && prompt.includes('Continue from the latest tool result'), prompt);
        });

        itFake('a result that comes after the wait limit goes to the same session', async () => {
            const first = toolRequest('tool');
            const mark = journal().length;
            const reply = await agy.sendMessage(first);
            await sleep(3200);
            check(entries(mark, 'cancel').length === 1, 'turn paused');
            const final = await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'SCENARIO:session')]));
            const prompts = entries(mark, 'prompt');
            check(prompts.length === 2 && prompts[0].sessionId === prompts[1].sessionId, 'same session');
            check(prompts[1].blocks[0].text?.includes('interrupted'), String(prompts[1].blocks[0].text));
            check(sessionOf(final) === prompts[0].sessionId, textOf(final));
        });

        itFake('agy giving up on a call does not break the conversation', async () => {
            const first = toolRequest('agy-timeout');
            const reply = await agy.sendMessage(first);
            if (reply.stop_reason !== 'tool_use') return;
            const final = await agy.sendMessage(next(first, reply, [resultFor(toolUses(reply)[0], 'late')]));
            check(textOf(final).includes('tool timed out'), textOf(final));
        });

        itFake('when every process waits on a tool, the oldest turn is paused', async () => {
            const first = toolRequest('tool');
            const one = await agy.sendMessage(first);
            const two = await agy.sendMessage(toolRequest('tool'));
            check(two.stop_reason === 'tool_use', 'second held');
            const third = await agy.sendMessage(request('SCENARIO:hello'));
            check(textOf(third) === 'Hello world', 'third served with 2 processes');
            const mark = journal().length;
            const resumed = await agy.sendMessage(next(first, one, [resultFor(toolUses(one)[0], 'SCENARIO:hello')]));
            check(textOf(resumed) === 'Hello world', textOf(resumed));
            check(entries(mark, 'prompt').length === 1, 'sent as a new prompt');
        });

        itFake('concurrent requests share the processes without mixing replies', async () => {
            const replies = await Promise.all(Array.from({ length: 6 }, (_, i) =>
                agy.sendMessage(request(`n=${i} SCENARIO:session`))));
            check(new Set(replies.map(sessionOf)).size === 6, 'six sessions');
            const running = new Set(journal().filter(e => e.event === 'start' && e.args.includes('--agent')).map(e => e.pid));
            const alive = aliveProcesses(running);
            check(alive.length <= 2, `at most 2 processes alive, got ${alive.length}`);
        });
    });

    // ----- Stop sequences, JSON, quota check -----

    describe('stop sequences, JSON and quota check', () => {
        itFake('a stop sequence split between chunks ends the reply', async () => {
            const mark = journal().length;
            const message = await agy.sendMessage(request('SCENARIO:stop-word', { stop_sequences: ['STOP'] }));
            check(textOf(message) === 'one two ', JSON.stringify(textOf(message)));
            check(message.stop_reason === 'stop_sequence' && message.stop_sequence === 'STOP', JSON.stringify(message));
            await sleep(100);
            check(entries(mark, 'cancel').length === 1, 'agy turn cancelled');
        });

        itFake('structured output is returned as bare JSON', async () => {
            const output_config = { format: { type: 'json_schema', schema: { type: 'object', properties: { answer: { type: 'integer' } } } } };
            const mark = journal().length;
            const message = await agy.sendMessage(request('SCENARIO:json', { output_config }));
            check(textOf(message) === '{"answer":42}', textOf(message));
            check(entries(mark, 'prompt')[0].blocks.some(b => b.text?.includes('JSON Schema')), 'schema in the prompt');
            const error = await failure(agy.sendMessage(request('SCENARIO:bad-json', { output_config })));
            check(/JSON/.test(error.message), error.message);
        });

        itFake('max_tokens 1 is answered without a model call', async () => {
            const mark = journal().length;
            const message = await agy.sendMessage(request('quota', { max_tokens: 1 }));
            check(message.stop_reason === 'max_tokens', String(message.stop_reason));
            check(since(mark).length === 0, 'agy not used');
        });

        itFake('max_tokens from agy is passed on', async () => {
            const message = await agy.sendMessage(request('SCENARIO:max-tokens'));
            check(message.stop_reason === 'max_tokens', String(message.stop_reason));
        });
    });

    // ----- Web search -----

    describe('web search', () => {
        const search: ContentBlock = { type: 'web_search_20250305', name: 'web_search' };

        itFake('a web search is answered by agy\'s own search and listed as a server tool call', async () => {
            const mark = journal().length;
            const message = await agy.sendMessage(request('SCENARIO:search', {
                system: 'You are an assistant for performing a web search tool use',
                tools: [{ ...search, max_uses: 3, allowed_domains: ['nodejs.org'], blocked_domains: ['example.org'] }]
            }));
            const types = message.content.map(b => b.type);
            check(JSON.stringify(types) === '["server_tool_use","web_search_tool_result","text"]', types.join(','));
            const [use, result, answer] = message.content;
            check(use.name === 'web_search' && use.input?.query === 'latest node version', JSON.stringify(use));
            check(result.tool_use_id === use.id, 'result belongs to the call');
            const urls = blocksOf(result).map(r => r.url);
            check(JSON.stringify(urls) === '["https://nodejs.org/","https://nodejs.org/en/about/releases"]', urls.join(' '));
            check(blocksOf(result)[0].title === 'Node.js' && blocksOf(result)[1].title === 'nodejs.org', JSON.stringify(blocksOf(result).slice(0, 2)));
            check(answer.text?.includes('Node is at v26'), String(answer.text));
            check(message.stop_reason === 'end_turn' && message.usage.server_tool_use.web_search_requests === 1, JSON.stringify(message.usage));
            const [prompt] = entries(mark, 'prompt');
            const sent = prompt.blocks.map(b => b.text).join('\n');
            check(/only pages from these domains: nodejs.org/.test(sent) && /not use pages from these domains: example.org/.test(sent) && /at most 3/.test(sent), sent);
            const start = defined(since(mark).find(e => e.event === 'start'), 'a start entry');
            check(start.args.includes('client-search'), `search agent: ${start.args}`);
        });

        it('pages outside the allowed domains, or in the blocked ones, are dropped', async () => {
            const { domainAllowed } = (await import('./search-results.js')) as unknown as {
                domainAllowed(url: string, limits?: { allowed?: string[]; blocked?: string[] }): boolean;
            };
            check(domainAllowed('https://docs.nodejs.org/a', { allowed: ['nodejs.org'] }), 'subdomain of an allowed domain');
            check(!domainAllowed('https://example.com/a', { allowed: ['nodejs.org'] }), 'outside the allowed list');
            check(!domainAllowed('https://www.example.org/a', { blocked: ['example.org'] }), 'blocked');
            check(!domainAllowed('https://notnodejs.org/', { allowed: ['nodejs.org'] }), 'a longer name is not a subdomain');
            check(domainAllowed('https://example.com/a'), 'no limits');
        });

        it('Google\'s search redirect links are replaced by the pages they lead to', async () => {
            const { resolvedPages } = (await import('./search-results.js')) as unknown as {
                resolvedPages(text: string): Promise<{ text: string; results: { url: string }[] }>;
            };
            const answer = 'See [a](https://example.com/page) and https://example.com/page.';
            const same = await resolvedPages(answer);
            check(same.text === answer && same.results.length === 1 && same.results[0].url === 'https://example.com/page', JSON.stringify(same));
            const redirect = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/NOT-REAL';
            const unresolved = await resolvedPages(`[x](${redirect})`);
            check(unresolved.results[0].url === redirect && unresolved.text === `[x](${redirect})`, 'unresolvable links are kept');
        });

        itFake('web search streams its blocks in order', async () => {
            const events = await collect(agy.sendMessageStream(request('SCENARIO:search', { tools: [search], stream: true })));
            const blocks = events.filter(e => e.type === 'content_block_start').map(e => e.content_block?.type);
            check(JSON.stringify(blocks) === '["server_tool_use","web_search_tool_result","text"]', blocks.join(','));
            check(events.at(-2)?.usage?.server_tool_use.web_search_requests === 1, JSON.stringify(events.at(-2)?.usage));
        });

        itFake('several searches are listed, with the pages on the first', async () => {
            const message = await agy.sendMessage(request('SCENARIO:search-twice', { tools: [search] }));
            check(message.content.filter(b => b.type === 'server_tool_use').length === 2, JSON.stringify(message.content));
            check(message.usage.server_tool_use.web_search_requests === 2, JSON.stringify(message.usage));
            check(message.content.filter(b => b.type === 'web_search_tool_result').every(b => blocksOf(b).length === 0), 'no links in the answer');
        });

        itFake('searching uses its own process and never the chat agent\'s tools', async () => {
            const mark = journal().length;
            await agy.sendMessage(request('SCENARIO:search', { tools: [search] }));
            await agy.sendMessage(request('SCENARIO:hello'));
            const agents = entries(mark, 'start').map(e => e.args[e.args.indexOf('--agent') + 1]);
            check(agents.every(agent => ['client-search', 'claude-code-proxy'].includes(agent)), agents.join(','));
            const agentFile = fs.readFileSync(path.join(home.agyHome, 'proxy', 'workspace', '.agents', 'agents', 'client-search', 'agent.md'), 'utf8');
            check(/^tools: \[search_web\]$/m.test(agentFile), agentFile);
        });

        itFake('a forced search wins over client tools; otherwise server tools are left out', async () => {
            const forced = await agy.sendMessage(request('SCENARIO:search', { tools: [...TOOLS, search], tool_choice: { type: 'tool', name: 'web_search' } }));
            check(forced.content[0].type === 'server_tool_use', JSON.stringify(forced.content));
            const message = await agy.sendMessage(request('SCENARIO:hello', { tools: [...TOOLS, search] }));
            check(textOf(message) === 'Hello world', 'mixed tools work');
        });

        it('web search can be switched off', async () => {
            const { config } = (await import('../config.js')) as unknown as ProxyConfig;
            config.agy.webSearch = false;
            try {
                const error = await failure(agy.sendMessage(request('search', { tools: [search] })));
                check(error.anthropic?.statusCode === 400 && /switched off/.test(error.message), error.message);
            } finally {
                config.agy.webSearch = true;
            }
        });

        it('an empty or missing message list is a 400', async () => {
            const error = await failure(agy.sendMessage({ model: 'x', messages: [] }));
            check(error.anthropic?.statusCode === 400, error.message);
        });
    });

    // ----- Failures -----

    describe('failures', () => {
        const fails = async (scenario: string, status: number, pattern: RegExp): Promise<AgyFailure> => {
            const error = await failure(agy.sendMessage(request(`SCENARIO:${scenario}`)));
            check(error.anthropic?.statusCode === status, `${scenario}: ${error.anthropic?.statusCode} ${error.message}`);
            check(pattern.test(error.message), `${scenario}: ${error.message}`);
            return error;
        };

        itFake('a quota error reported as reply text becomes a 400 error', async () => {
            await fails('quota-error', 400, /RESOURCE_EXHAUSTED/);
        });
        itFake('a capacity error reported as reply text becomes 529 overloaded', async () => {
            const error = await fails('capacity-error', 529, /no capacity/i);
            check(error.anthropic?.errorType === 'overloaded_error', String(error.anthropic?.errorType));
        });
        itFake('an error after partial text still fails the reply', async () => {
            await fails('silent-error', 500, /something broke/);
        });
        itFake('a reply that only starts with a warning sign is not an error', async () => {
            const message = await agy.sendMessage(request('SCENARIO:warning-text'));
            check(textOf(message) === '⚠ careful: this deletes files', textOf(message));
        });
        itFake('a refusal is a quota error', async () => {
            await fails('refusal', 400, /RESOURCE_EXHAUSTED/);
        });
        itFake('an empty reply is retryable', async () => {
            await fails('empty', 529, /empty reply/);
        });
        itFake('silence times out with 529 and cancels the turn', async () => {
            const mark = journal().length;
            await fails('silent', 529, /sent nothing for 2 seconds/);
            check(entries(mark, 'cancel').length === 1, 'cancelled');
        });
        itFake('a capacity retry seen in agy\'s log explains the timeout', async () => {
            await fails('capacity', 529, /No capacity available.*gemini-4-hydrogen-high/);
        });
        itFake('repeated quota refusals fail the reply without waiting for agy to give up', async () => {
            const started = Date.now();
            const mark = journal().length;
            const error = await fails('quota-retries', 400, /RESOURCE_EXHAUSTED/);
            check(Date.now() - started < 1900, `took ${Date.now() - started}ms`);
            check(!/Sherlog|Headers/.test(error.message), error.message);
            check(entries(mark, 'cancel').length === 1, 'cancelled');
        });
        itFake('the system prompt goes in the message, with the client name neutralized', async () => {
            const mark = journal().length;
            await agy.sendMessage(request('SCENARIO:hello', { system: 'You are Claude Code, Anthropic\'s official CLI for Claude.' }));
            check(entries(mark, 'session_new')[0].system === null, 'not agy\'s system prompt');
            const prompt = defined(entries(mark, 'prompt')[0].blocks[0].text, 'prompt text');
            check(prompt.startsWith('<system-instructions>') && !/Claude Code|Anthropic/.test(prompt), prompt);
            const again = journal().length;
            await agy.sendMessage(request('', { messages: [
                { role: 'user', content: 'SCENARIO:hello' },
                { role: 'system', content: [{ type: 'text', text: 'Claude Code reminder from Anthropic' }] }
            ] }));
            const later = entries(again, 'prompt')[0].blocks.map(b => b.text).join('\n');
            check(later.includes('reminder') && !/Claude Code|Anthropic/.test(later), later);
        });
        itFake('an agy crash fails the request, and the next one works', async () => {
            await fails('crash', 500, /agy/);
            const message = await agy.sendMessage(request('SCENARIO:hello'));
            check(textOf(message) === 'Hello world', textOf(message));
        });
        itFake('a process that ignores cancel is replaced', async () => {
            await fails('stubborn', 529, /sent nothing/);
            const message = await agy.sendMessage(request('SCENARIO:hello'));
            check(textOf(message) === 'Hello world', textOf(message));
        });
        itFake('a client that leaves cancels the turn and frees the process', async () => {
            const controller = new AbortController();
            const mark = journal().length;
            const promise = agy.sendMessage(request('SCENARIO:silent'), { signal: controller.signal });
            await sleep(600);
            controller.abort(new Error('client left'));
            const error = await failure(promise);
            check(error.message === 'client left', error.message);
            await sleep(100);
            check(entries(mark, 'cancel').length === 1, 'cancelled');
            const replies = await Promise.all([1, 2].map(() => agy.sendMessage(request('SCENARIO:hello'))));
            check(replies.every(r => textOf(r) === 'Hello world'), 'both processes usable');
        });
        itFake('a client that leaves before the start does nothing', async () => {
            const controller = new AbortController();
            controller.abort(new Error('gone'));
            const error = await failure(agy.sendMessage(request('SCENARIO:hello'), { signal: controller.signal }));
            check(error.message === 'gone', error.message);
            const message = await agy.sendMessage(request('SCENARIO:hello'));
            check(textOf(message) === 'Hello world', 'still works');
        });
    });

    // ----- Interop -----

    describe('interop', () => {
        itFake('Cloud Code accepts a conversation agy started', async () => {
            const { convertAnthropicToGoogle } = (await import('../format/request-converter.js')) as unknown as {
                convertAnthropicToGoogle(request: AnthropicRequest): { contents: { parts: GooglePart[] }[] };
            };
            const first = request('SCENARIO:tool', { tools: TOOLS, thinking: { type: 'enabled', budget_tokens: 2000 } });
            const reply = await agy.sendMessage(first);
            const history = next(first, reply, [resultFor(toolUses(reply)[0], 'ok')]);
            history.messages[1].content = [{ type: 'thinking', thinking: 'from agy' }, ...(history.messages[1].content as ContentBlock[])];
            await agy.sendMessage(history);
            for (const model of ['claude-opus-4-6-thinking', 'gemini-3-flash']) {
                const converted = convertAnthropicToGoogle({ ...history, model, max_tokens: 4000 });
                const parts = converted.contents.flatMap(content => content.parts);
                check(!parts.some(p => p.thought && !p.thoughtSignature), `${model}: unsigned thinking sent`);
                check(parts.some(p => p.functionCall?.name === 'Read'), `${model}: call kept`);
                check(parts.some(p => p.functionResponse), `${model}: result kept`);
            }
        });

        it('the model list refresher leaves the pool alone while agy answers', async () => {
            const { ModelCatalogRefresher } = (await import('../account-manager/model-catalog.js')) as unknown as {
                ModelCatalogRefresher: new (
                    manager: { getAllAccounts(): { email: string }[]; getTokenForAccount(): Promise<never> },
                    backend: { isActive(): boolean }
                ) => { refreshAll(): Promise<{ skipped: number }> };
            };
            let asked = 0;
            const refresher = new ModelCatalogRefresher({
                getAllAccounts: () => [{ email: 'pool@example.com' }],
                getTokenForAccount: async () => { asked++; throw new Error('not expected'); }
            }, { isActive: () => false });
            const result = await refresher.refreshAll();
            check(asked === 0 && result.skipped === 1, JSON.stringify(result));
        });
    });

    // ----- Setup and account -----

    describe('setup and account', () => {
        itFake('retiring closes the processes; the next request starts a new one', async () => {
            const mark = journal().length;
            agy.retire();
            await sleep(100);
            await agy.sendMessage(request('SCENARIO:hello'));
            check(entries(mark, 'start').length === 1, 'new process');
        });

        itFake('not signed in gives a 400 with the sign-in command', async () => {
            fs.writeFileSync(path.join(home.state, 'signed-out'), '');
            agy.retire();
            await sleep(100);
            const error = await failure(agy.sendMessage(request('SCENARIO:hello')));
            check(error.anthropic?.statusCode === 400 && /acc agy login/.test(error.message), error.message);
            const status = await account.getStatus({ refresh: true });
            check(status.installed && status.signedIn === false, JSON.stringify(status));
            const listError = await failure(account.listModels());
            check(/acc agy login/.test(listError.message), listError.message);
        });

        itFake('signing in through the proxy: link, wrong code, right code', async () => {
            const { url } = await account.startLogin();
            check(url.startsWith('https://accounts.google.com/'), url);
            const error = await failure(account.finishLogin('wrong'));
            check(/invalid_grant/.test(error.message), error.message);
            const noLogin = await failure(account.finishLogin('good-code'));
            check(/Start the sign-in again/.test(noLogin.message), noLogin.message);
            await account.startLogin();
            const twoLines = await failure(account.finishLogin('a\nb'));
            check(/Paste/.test(twoLines.message), twoLines.message);
            await account.finishLogin('good-code');
            check((await account.getStatus()).signedIn === true, 'signed in');
            check(defined(journal().find(e => e.event === 'login'), 'a login entry').env === 'true', 'login uses file token storage');
        });

        itFake('models are listed in the /v1/models format', async () => {
            const list = await account.listModels();
            check(list.object === 'list' && list.data[0].id === 'gemini-4-hydrogen-low', JSON.stringify(list));
        });

        itFake('requests that arrive together share one read of the model list', async () => {
            const { config } = (await import('../config.js')) as unknown as ProxyConfig;
            config.agy.modelsCacheSeconds = 0.01;
            try {
                await sleep(30);
                const mark = journal().length;
                await Promise.all([account.listModels(), account.listModels(), account.getModelChoice()]);
                check(entries(mark, 'models').length === 1, `${entries(mark, 'models').length} reads`);
            } finally {
                config.agy.modelsCacheSeconds = 600;
            }
        });

        itFake('a failed sign-in does not mark the account as changed', async () => {
            const { accountStamp } = (await import('./binary.js')) as unknown as BinaryModule;
            await account.startLogin();
            const before = accountStamp();
            await sleep(5);
            const error = await failure(account.finishLogin('wrong'));
            check(/invalid_grant/.test(error.message), error.message);
            check(accountStamp() === before, 'the marker changed');
        });

        it('web search results in the history reach agy as readable lines', async () => {
            const { newSessionPrompt } = (await import('./prompt-builder.js')) as unknown as {
                newSessionPrompt(messages: ChatMessage[], system: string): { text?: string }[];
            };
            const prompt = newSessionPrompt([
                { role: 'user', content: 'search' },
                { role: 'assistant', content: [
                    { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'node' } },
                    { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [{ type: 'web_search_result', title: 'Node.js', url: 'https://nodejs.org/' }] },
                    { type: 'text', text: 'Node is at v26.' }
                ] },
                { role: 'user', content: 'thanks' }
            ], 'system');
            const text = prompt.map(b => b.text || '').join('\n');
            check(text.includes('- Node.js: https://nodejs.org/'), text);
        });

        itFake('the last model list that worked is kept while agy models fails', async () => {
            const { config } = (await import('../config.js')) as unknown as ProxyConfig;
            const failFile = path.join(home.state, 'models-fail');
            config.agy.modelsCacheSeconds = 0.01;
            try {
                await sleep(30);
                const good = (await account.getModelChoice()).models.map(m => m.id);
                check(good.length > 0, 'a list to start from');
                fs.writeFileSync(failFile, '');
                await sleep(30);
                const mark = journal().length;
                const kept = await account.getModelChoice();
                check(kept.stale === true && JSON.stringify(kept.models.map(m => m.id)) === JSON.stringify(good), JSON.stringify(kept.models));
                const again = await account.getModelChoice();
                check(again.stale === true, 'still the last list');
                check(entries(mark, 'models').length === 1, `retried ${entries(mark, 'models').length} times within a minute`);
                check((await account.listModels()).data.length === good.length, '/v1/models keeps answering');
                fs.rmSync(failFile);
            } finally {
                fs.rmSync(failFile, { force: true });
                config.agy.modelsCacheSeconds = 600;
            }
        });

        itFake('without an earlier list, a failing agy models is an error; a sign-in problem always is', async () => {
            const { config } = (await import('../config.js')) as unknown as ProxyConfig;
            const { markAccountChanged } = (await import('./binary.js')) as unknown as BinaryModule;
            fs.writeFileSync(path.join(home.state, 'models-fail'), '');
            markAccountChanged();
            try {
                const error = await failure(account.listModels());
                check(/could not list the models/.test(error.message), error.message);
            } finally {
                fs.rmSync(path.join(home.state, 'models-fail'));
            }
            // With a list in hand, being signed out must still show.
            markAccountChanged();
            await account.listModels();
            config.agy.modelsCacheSeconds = 0.01;
            fs.writeFileSync(path.join(home.state, 'signed-out'), '');
            try {
                await sleep(30);
                const error = await failure(account.listModels());
                check(/acc agy login/.test(error.message), error.message);
            } finally {
                fs.rmSync(path.join(home.state, 'signed-out'));
                config.agy.modelsCacheSeconds = 600;
                markAccountChanged();
            }
        });

        itFake('the quota comes from agy\'s /usage command', async () => {
            const quota = await account.getQuota();
            const [group] = quota.groups;
            check(group.name === 'Gemini Models' && group.windows[0].remainingFraction === 0.75, JSON.stringify(quota));
            check(group.windows[0].window === 'weekly' && group.windows[0].resetTime, JSON.stringify(quota));
        });

        itFake('a retired default model: another answers, and everything says which', async () => {
            const { config } = (await import('../config.js')) as unknown as ProxyConfig;
            const { agyClaudePreset } = (await import('./presets.js')) as unknown as {
                agyClaudePreset(): Promise<{ config: Record<string, string> }>;
            };
            const chosen = config.agy.model;
            config.agy.model = 'gemini-3-gone';
            try {
                for (const model of ['claude-opus-5-5', 'gemini-3-gone', 'gemini-3-gone-high[1m]']) {
                    const message = await agy.sendMessage(request('SCENARIO:settings', { model }));
                    const level = model.includes('-high') ? 'high' : 'medium';
                    check(textOf(message) === `gemini-4-hydrogen/${level}`, `${model}: ran ${textOf(message)}`);
                    check(message.model === `gemini-4-hydrogen-${level}`, `${model}: reply says ${message.model}`);
                }
                const choice = await account.getModelChoice();
                check(choice.missingModel === 'gemini-3-gone' && choice.defaultModel === 'gemini-4-hydrogen', JSON.stringify(choice));
                const preset = (await agyClaudePreset()).config;
                check(preset.ANTHROPIC_MODEL === 'gemini-4-hydrogen[1m]', preset.ANTHROPIC_MODEL);
                check(preset.ANTHROPIC_DEFAULT_HAIKU_MODEL === 'gemini-4-hydrogen-low[1m]', preset.ANTHROPIC_DEFAULT_HAIKU_MODEL);
                check(!JSON.stringify(preset).includes('gone'), JSON.stringify(preset));
                check(config.agy.model === 'gemini-3-gone', 'the saved choice is not edited');
            } finally {
                config.agy.model = chosen;
            }
            const choice = await account.getModelChoice();
            check(choice.missingModel === null && choice.defaultModel === 'gemini-4-hydrogen', JSON.stringify(choice));
        });

        it('which model stands in, and which ids carry a thinking level', async () => {
            const { modelValues, pickDefaultModel } = (await import('./models.js')) as unknown as {
                modelValues(ids: string[]): string[];
                pickDefaultModel(values: string[]): string | null;
            };
            const values = modelValues(['gpt-oss-120b-medium', 'gemini-9-new-low', 'gemini-9-new-high']);
            check(JSON.stringify(values) === '["gpt-oss-120b-medium","gemini-9-new"]', JSON.stringify(values));
            check(pickDefaultModel(values) === 'gemini-9-new', String(pickDefaultModel(values)));
            check(pickDefaultModel(['gpt-oss-120b-medium']) === 'gpt-oss-120b-medium', 'any model beats none');
            check(pickDefaultModel([]) === null, 'no list, agy decides');
            check(account.validateAgySettings({ model: 'gpt-oss-120b-medium' }).model === 'gpt-oss-120b-medium', 'name kept');
        });

        itFake('the preset still builds while the models cannot be listed', async () => {
            const { agyClaudePreset } = (await import('./presets.js')) as unknown as {
                agyClaudePreset(): Promise<{ config: Record<string, string> }>;
            };
            const { markAccountChanged } = (await import('./binary.js')) as unknown as BinaryModule;
            fs.writeFileSync(path.join(home.state, 'signed-out'), '');
            markAccountChanged();
            try {
                const preset = (await agyClaudePreset()).config;
                check(preset.ANTHROPIC_MODEL === 'gemini-4-hydrogen[1m]', preset.ANTHROPIC_MODEL);
            } finally {
                fs.rmSync(path.join(home.state, 'signed-out'));
                markAccountChanged();
            }
        });

        it('settings are validated', async () => {
            check(account.validateAgySettings({ model: 'gemini-4-hydrogen-high' }).model === 'gemini-4-hydrogen', 'level removed');
            for (const bad of [{ effort: 'huge' }, { model: '../x y' }]) {
                const error = await failure(Promise.resolve().then(() => account.validateAgySettings(bad)));
                check(error.anthropic?.statusCode === 400, error.message);
            }
        });

        itFake('signing out is passed to agy', async () => {
            await account.logout();
            check((await account.getStatus()).signedIn === false, 'signed out');
            fs.rmSync(path.join(home.state, 'signed-out'), { force: true });
        });

        it('the user\'s own Gemini folder is refused', async () => {
            const { getAgyHome } = (await import('./binary.js')) as unknown as BinaryModule;
            const restore = patchEnv({ AGY_GEMINI_DIR: path.join(home.temp, '.gemini') });
            try {
                const error = await failure(Promise.resolve().then(getAgyHome));
                check(/must not be/.test(error.message), error.message);
            } finally {
                restore();
            }
        });

        it('on Windows agy is found in the installer folder, and only as an .exe', async () => {
            const { findAgyBinary } = (await import('./binary.js')) as unknown as BinaryModule;
            const local = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-'));
            const bin = path.join(local, 'agy', 'bin');
            fs.mkdirSync(bin, { recursive: true });
            const platform = defined(Object.getOwnPropertyDescriptor(process, 'platform'), 'the platform property');
            const restore = patchEnv({ PATH: '', LOCALAPPDATA: local, AGY_BIN: undefined });
            try {
                Object.defineProperty(process, 'platform', { value: 'win32' });
                fs.writeFileSync(path.join(bin, 'agy.cmd'), '');
                fs.chmodSync(path.join(bin, 'agy.cmd'), 0o755);
                check(findAgyBinary() === null, 'a .cmd cannot be started without a shell');
                fs.writeFileSync(path.join(bin, 'agy.exe'), '');
                fs.chmodSync(path.join(bin, 'agy.exe'), 0o755);
                check(findAgyBinary() === path.join(bin, 'agy.exe'), String(findAgyBinary()));
            } finally {
                Object.defineProperty(process, 'platform', platform);
                restore();
                fs.rmSync(local, { recursive: true, force: true });
            }
        });

        it('other sign-in variables are removed whatever their case', async () => {
            const { agyEnv } = (await import('./binary.js')) as unknown as BinaryModule;
            const restore = patchEnv({ gemini_api_key: 'x' });
            try {
                const env = agyEnv();
                check(!Object.keys(env).some(name => name.toUpperCase() === 'GEMINI_API_KEY'), 'still there');
            } finally {
                restore();
            }
        });

        it('a missing agy is explained', async () => {
            agy.retire();
            await sleep(100);
            const restoreBinary = patchEnv({ AGY_BIN: path.join(home.temp, 'no-agy') });
            try {
                const error = await failure(agy.sendMessage(request('SCENARIO:hello')));
                check(error.anthropic?.statusCode === 400 && INSTALL_HINT.test(error.message), error.message);
                check((await account.getStatus()).installed === false, 'not installed');
            } finally {
                restoreBinary();
            }
        });

        itFake('a too old agy is explained', async () => {
            const restoreVersion = patchEnv({ FAKE_AGY_VERSION: '1.4.0' });
            try {
                agy.retire();
                const error = await failure(agy.sendMessage(request('SCENARIO:hello')));
                check(/too old/.test(error.message), error.message);
            } finally {
                restoreVersion();
            }
        });

        itFake('shutdown leaves no agy process running', async () => {
            agy.shutdown();
            await sleep(200);
            const left = aliveProcesses(new Set(journal().filter(e => e.event === 'start').map(e => e.pid)));
            check(left.length === 0, `still running: ${left}`);
        });
    });
});
