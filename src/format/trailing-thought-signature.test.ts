/**
 * Trailing Gemini thought signature: a signature that arrives on the final text
 * part (or on an empty trailing part) must be cached against the conversation
 * and restored when that assistant turn is replayed by the client.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { convertGoogleToAnthropic } from './response-converter.js';
import { convertAnthropicToGoogle } from './request-converter.js';
import { flushSignatureStore } from './signature-cache.js';
import { parseThinkingSSEResponse } from '../cloudcode/sse-parser.js';
import { streamSSEResponse } from '../cloudcode/sse-streamer.js';

interface MessageLike {
    role: string;
    content: unknown;
}

interface BlockLike {
    type: string;
    thinking?: string;
    text?: string;
    signature?: string;
}

interface StreamEventLike {
    type: string;
    index?: number;
    content_block?: BlockLike;
    delta?: { type: string; thinking?: string; text?: string; signature?: string };
}

const model = 'gemini-3.8-flash-high';
const system = 'system prompt';
const signatureA = 'A'.repeat(96);
const signatureB = 'B'.repeat(96);
const answer = 'same final answer';

const historyA: MessageLike[] = [{ role: 'user', content: [{
    type: 'text',
    text: 'question A',
    cache_control: { type: 'ephemeral' }
}] }];
const replayHistoryA: MessageLike[] = [{ role: 'user', content: [{ type: 'text', text: 'question A' }] }];
const historyB: MessageLike[] = [{ role: 'user', content: 'question B' }];

const makeChunks = (signature: string): unknown[] => [
    { candidates: [{ content: { parts: [{ thought: true, text: 'reasoning' }] } }] },
    { candidates: [{ content: { parts: [{ text: answer, thoughtSignature: signature }] }, finishReason: 'STOP' }] },
    { candidates: [{ content: { parts: [{ text: '', thoughtSignature: signature }] }, finishReason: 'STOP' }] }
];
const asSse = (chunks: unknown[]): string => chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('');

const makeFollowup = (history: MessageLike[], assistantContent: unknown): MessageLike[] => [
    ...history,
    { role: 'assistant', content: assistantContent },
    { role: 'user', content: 'continue' }
];

const sentSignature = (history: MessageLike[], assistantContent: unknown): string | undefined => {
    const request = convertAnthropicToGoogle({
        model,
        system,
        max_tokens: 1024,
        messages: makeFollowup(history, assistantContent)
    });
    const assistant = request.contents.find(content => content.role === 'model');
    return assistant?.parts.find(part => part.text === answer)?.thoughtSignature;
};

describe('trailing Gemini thought signature', () => {
    it('is restored for JSON responses and isolated by preceding conversation history', () => {
        const jsonResponse = {
            candidates: [{
                content: { parts: [
                    { thought: true, text: 'reasoning' },
                    { text: answer, thoughtSignature: signatureA }
                ] },
                finishReason: 'STOP'
            }]
        };
        const converted = convertGoogleToAnthropic(jsonResponse, model, { messages: historyA, system }) as { content: BlockLike[] };
        expect(converted.content.find(block => block.type === 'thinking')?.signature).toBe('');
        expect(sentSignature(replayHistoryA, converted.content)).toBe(signatureA);
        // identical answer text is isolated by preceding conversation history
        expect(sentSignature(historyB, converted.content)).not.toBe(signatureA);
    });

    it('is restored for non-streaming SSE responses', async () => {
        const parsed = await parseThinkingSSEResponse(
            new Response(asSse(makeChunks(signatureB))), model, { messages: historyB, system }
        ) as { content: BlockLike[] };
        expect(sentSignature(historyB, parsed.content)).toBe(signatureB);
    });

    describe('streaming SSE responses and later replays', () => {
        const streamHistory: MessageLike[] = [{ role: 'user', content: 'streamed question' }];
        const streamSignature = 'C'.repeat(96);
        let streamedContent: BlockLike[] = [];

        const collectStream = async (): Promise<BlockLike[]> => {
            const streamEvents: StreamEventLike[] = [];
            for await (const event of streamSSEResponse(
                new Response(asSse(makeChunks(streamSignature))), model, { messages: streamHistory, system }
            )) streamEvents.push(event as StreamEventLike);
            const blocks = new Map<number, BlockLike>();
            for (const event of streamEvents) {
                if (event.type === 'content_block_start' && event.index !== undefined && event.content_block) {
                    blocks.set(event.index, { ...event.content_block });
                }
                if (event.type === 'content_block_delta' && event.index !== undefined && event.delta) {
                    const block = blocks.get(event.index);
                    if (!block) continue;
                    if (event.delta.type === 'thinking_delta') block.thinking = (block.thinking ?? '') + event.delta.thinking;
                    if (event.delta.type === 'text_delta') block.text = (block.text ?? '') + event.delta.text;
                    if (event.delta.type === 'signature_delta') block.signature = event.delta.signature;
                }
            }
            expect(streamEvents.filter(event => event.delta?.type === 'signature_delta')).toHaveLength(0);
            return [...blocks.values()];
        };

        it('is restored without emitting a signature_delta', async () => {
            streamedContent = await collectStream();
            expect(sentSignature(streamHistory, streamedContent)).toBe(streamSignature);
        });

        it('is never sent to Claude targets', async () => {
            streamedContent = await collectStream();
            const claudeRequest = convertAnthropicToGoogle({
                model: 'claude-sonnet-4-6', system, max_tokens: 1024,
                messages: makeFollowup(streamHistory, streamedContent)
            });
            const claudeParts = claudeRequest.contents.find(content => content.role === 'model')?.parts ?? [];
            expect(claudeParts.every(part => part.thoughtSignature === undefined)).toBe(true);
        });

        it('survives a restart via the persisted store', async () => {
            streamedContent = await collectStream();
            await flushSignatureStore();
            const converterUrl = new URL('./request-converter.js', import.meta.url).href;
            const tsxLoaderUrl = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
            const childScript = `
                (async () => {
                    const { convertAnthropicToGoogle } = await import(${JSON.stringify(converterUrl)});
                    const request = convertAnthropicToGoogle(${JSON.stringify({
                        model, system, max_tokens: 1024,
                        messages: makeFollowup(streamHistory, [{ type: 'text', text: answer }])
                    })});
                    const part = request.contents.find(c => c.role === 'model').parts.find(p => p.text === ${JSON.stringify(answer)});
                    process.stdout.write('\\nRESULT=' + (part.thoughtSignature || 'none'));
                })();
            `;
            const childOut = execFileSync(
                process.execPath,
                ['--import', tsxLoaderUrl, '-e', childScript],
                { env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
            );
            expect((childOut.match(/RESULT=([A-Za-z0-9+/=_-]+)/) ?? [])[1]).toBe(streamSignature);
        }, 30_000);
    });

    it('keeps the restored signature for a multi-block assistant turn (reorder/sanitize)', () => {
        const multiHistory: MessageLike[] = [{ role: 'user', content: 'two paragraphs please' }];
        const multiSignature = 'D'.repeat(96);
        convertGoogleToAnthropic({
            candidates: [{
                content: { parts: [{ text: 'first paragraph. ' }, { text: answer, thoughtSignature: multiSignature }] },
                finishReason: 'STOP'
            }]
        }, model, { messages: multiHistory, system });
        const multiRequest = convertAnthropicToGoogle({
            model, system, max_tokens: 1024,
            messages: makeFollowup(multiHistory, [
                { type: 'text', text: 'first paragraph. ' },
                { type: 'text', text: answer }
            ])
        });
        const multiParts = multiRequest.contents.find(content => content.role === 'model')?.parts ?? [];
        expect(multiParts[multiParts.length - 1].thoughtSignature).toBe(multiSignature);
        expect(multiParts[0].thoughtSignature).toBeUndefined();
    });

    it('is restored when Claude Code replays a [{type:text, cache_control}] turn as a plain string', () => {
        const shapeHistory: MessageLike[] = [
            { role: 'user', content: [{ type: 'text', text: 'pick a number', cache_control: { type: 'ephemeral', ttl: '1h' } }] }
        ];
        const shapeSignature = 'E'.repeat(96);
        convertGoogleToAnthropic({
            candidates: [{ content: { parts: [{ text: 'Even' }, { text: '', thoughtSignature: shapeSignature }] }, finishReason: 'STOP' }]
        }, model, { messages: shapeHistory, system });
        const shapeRequest = convertAnthropicToGoogle({
            model, system, max_tokens: 1024,
            messages: [{ role: 'user', content: 'pick a number' }, { role: 'assistant', content: 'Even' }, { role: 'user', content: 'next' }]
        });
        expect(shapeRequest.contents.find(content => content.role === 'model')?.parts[0].thoughtSignature).toBe(shapeSignature);
    });

    it('keeps restore linear in conversation length (801-message history)', () => {
        const longHistory: MessageLike[] = [];
        for (let i = 0; i < 400; i++) {
            longHistory.push({ role: 'user', content: [{ type: 'text', text: `question ${i} ` + 'x'.repeat(4000) }] });
            longHistory.push({ role: 'assistant', content: [{ type: 'text', text: `answer ${i}` }] });
        }
        longHistory.push({ role: 'user', content: 'last' });
        const started = Date.now();
        convertAnthropicToGoogle({ model, system, max_tokens: 1024, messages: longHistory });
        const elapsed = Date.now() - started;
        expect(elapsed, `restore over 801 messages took ${elapsed}ms`).toBeLessThan(2000);
    });
});
