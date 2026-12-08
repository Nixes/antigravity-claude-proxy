import { describe, it, expect } from 'vitest';
import { convertAnthropicToGoogle } from './request-converter.js';
import { convertGoogleToAnthropic, mergeGroundingMetadata } from './response-converter.js';
import { streamSSEResponse } from '../cloudcode/sse-streamer.js';
import { parseThinkingSSEResponse } from '../cloudcode/sse-parser.js';
import { routeWebSearchModel, pickWebSearchModel } from './web-search.js';

interface ResultItem {
    url?: string;
}

interface ContentBlock {
    type: string;
    id?: string;
    name?: string;
    input?: unknown;
    text?: string;
    tool_use_id?: string;
    content?: ResultItem[];
}

interface AnthropicResponseLike {
    content: ContentBlock[];
}

interface StreamEvent {
    type: string;
    content_block?: ContentBlock;
    delta?: { type?: string; partial_json?: string };
}

function makeSSEResponse(events: unknown[]): Response {
    const payload = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('');
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode(payload));
            controller.close();
        }
    });
    return { body: stream } as unknown as Response;
}

describe('web search conversion', () => {
    it('maps a standalone web_search_20250305 tool to googleSearch grounding', () => {
        const req = convertAnthropicToGoogle({
            model: 'gemini-3.8-flash-low',
            messages: [{ role: 'user', content: 'Latest Node.js LTS?' }],
            max_tokens: 1024,
            tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }]
        });
        expect(req.tools).toEqual([{ googleSearch: {} }]);
        expect(req.toolConfig).toBeUndefined();
    });

    it('propagates allowed_domains and blocked_domains as hints in systemInstruction', () => {
        const req = convertAnthropicToGoogle({
            model: 'gemini-3.8-flash-low',
            messages: [{ role: 'user', content: 'Docs search' }],
            max_tokens: 1024,
            tools: [{
                type: 'web_search_20250305',
                name: 'web_search',
                allowed_domains: ['nodejs.org'],
                blocked_domains: ['example.com']
            }]
        });
        const sysText = (req.systemInstruction?.parts ?? []).map(p => p.text).join(' ');
        expect(sysText).toMatch(/nodejs\.org/);
        expect(sysText).toMatch(/example\.com/);
    });

    it('keeps only client functionDeclarations and a valid tool_choice for mixed tools', () => {
        const req = convertAnthropicToGoogle({
            model: 'gemini-3.8-flash-low',
            messages: [{ role: 'user', content: 'Use tool' }],
            max_tokens: 1024,
            tools: [
                { type: 'web_search_20250305', name: 'web_search' },
                { name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }
            ],
            tool_choice: { type: 'tool', name: 'read_file' }
        });
        const tools = req.tools ?? [];
        expect(tools).toHaveLength(1);
        expect(Array.isArray(tools[0].functionDeclarations)).toBe(true);
        expect(tools[0].functionDeclarations).toHaveLength(1);
        expect(tools[0].functionDeclarations?.[0].name).toBe('read_file');
        expect(req.toolConfig?.functionCallingConfig).toEqual({ mode: 'ANY', allowedFunctionNames: ['read_file'] });
    });

    it('routes mixed tools forcing web_search to googleSearch without an invalid allowedFunctionNames toolConfig', () => {
        const req = convertAnthropicToGoogle({
            model: 'gemini-3.8-flash-low',
            messages: [{ role: 'user', content: 'Search web' }],
            max_tokens: 1024,
            tools: [
                { type: 'web_search_20250305', name: 'web_search' },
                { name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }
            ],
            tool_choice: { type: 'tool', name: 'web_search' }
        });
        expect(req.tools).toEqual([{ googleSearch: {} }]);
        expect(req.toolConfig).toBeUndefined();
    });
});

describe('convertGoogleToAnthropic web search blocks', () => {
    const groundedResponse = {
        candidates: [{
            content: {
                parts: [
                    { thought: true, text: 'checking...', thoughtSignature: 'x'.repeat(60) },
                    { text: 'Node 26 is LTS.' }
                ]
            },
            finishReason: 'STOP',
            groundingMetadata: {
                webSearchQueries: ['Node.js LTS'],
                groundingChunks: [
                    { web: { uri: 'https://nodejs.org/en', title: 'nodejs.org' } },
                    { web: { uri: 'https://nodejs.org/en', title: 'duplicate' } }
                ]
            }
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 }
    };

    it('places server_tool_use + web_search_tool_result before text (after thinking)', () => {
        const resp = convertGoogleToAnthropic(groundedResponse, 'gemini-3.8-flash-low', { webSearch: true }) as AnthropicResponseLike;

        expect(resp.content.map(b => b.type)).toEqual(
            ['thinking', 'server_tool_use', 'web_search_tool_result', 'text']
        );
        expect(resp.content[1].name).toBe('web_search');
        expect(resp.content[1].input).toEqual({ query: 'Node.js LTS' });
        expect(resp.content[2].tool_use_id).toBe(resp.content[1].id);
        expect(resp.content[2].content).toHaveLength(1);
        expect(resp.content[2].content?.[0].url).toBe('https://nodejs.org/en');
    });

    it('appends footnotes when web_search was not declared (google_search flag)', () => {
        const flagged = convertGoogleToAnthropic({
            candidates: [{
                content: { parts: [{ text: 'Node 26 is LTS.' }] },
                finishReason: 'STOP',
                groundingMetadata: {
                    webSearchQueries: ['Node.js LTS'],
                    groundingChunks: [{ web: { uri: 'https://nodejs.org/en', title: 'nodejs.org' } }]
                }
            }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 }
        }, 'gemini-3.8-flash-low') as AnthropicResponseLike;
        expect(flagged.content.map(b => b.type)).toEqual(['text']);
        expect(flagged.content[0].text).toContain('https://nodejs.org/en');
    });
});

describe('mergeGroundingMetadata', () => {
    it('accumulates progressive chunks without wiping queries', () => {
        let acc: ReturnType<typeof mergeGroundingMetadata> = null;
        acc = mergeGroundingMetadata(acc, { webSearchQueries: ['query one'] });
        acc = mergeGroundingMetadata(acc, {
            groundingChunks: [{ web: { uri: 'https://a.example/1', title: 'A' } }]
        });
        acc = mergeGroundingMetadata(acc, {
            webSearchQueries: ['query one', 'query two'],
            groundingChunks: [
                { web: { uri: 'https://a.example/1', title: 'A dup' } },
                { web: { uri: 'https://b.example/2', title: 'B' } }
            ]
        });
        expect(acc.webSearchQueries).toEqual(['query one', 'query two']);
        expect(acc.groundingChunks).toHaveLength(2);
    });
});

describe('streamed web search responses', () => {
    it('streamSSEResponse merges progressive groundingMetadata and emits web search blocks', async () => {
        const sseEvents = [
            {
                response: {
                    candidates: [{
                        content: { parts: [{ text: 'Result summary.' }] },
                        groundingMetadata: { webSearchQueries: ['mercusys halo h50g'] }
                    }]
                }
            },
            {
                response: {
                    candidates: [{
                        content: { parts: [{ text: '' }] },
                        finishReason: 'STOP',
                        groundingMetadata: {
                            groundingChunks: [
                                { web: { uri: 'https://www.mercusys.com/en/product/mesh/halo-h50g/', title: 'mercusys.com' } }
                            ]
                        }
                    }],
                    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 }
                }
            }
        ];

        const emitted: StreamEvent[] = [];
        for await (const ev of streamSSEResponse(makeSSEResponse(sseEvents), 'gemini-3.8-flash-low', { webSearch: true })) {
            emitted.push(ev as StreamEvent);
        }

        const starts = emitted.filter(e => e.type === 'content_block_start');
        expect(starts.map(s => s.content_block?.type)).toEqual(
            ['text', 'server_tool_use', 'web_search_tool_result']
        );
        const queryDelta = emitted.find(e => e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta');
        expect(JSON.parse(queryDelta?.delta?.partial_json ?? 'null')).toEqual({ query: 'mercusys halo h50g' });
        const resultBlock = starts[2].content_block;
        expect(resultBlock?.tool_use_id).toBe(starts[1].content_block?.id);
        expect(resultBlock?.content?.[0].url).toBe('https://www.mercusys.com/en/product/mesh/halo-h50g/');
    });

    it('parseThinkingSSEResponse merges progressive groundingMetadata canonically', async () => {
        const sseEvents = [
            {
                response: {
                    candidates: [{
                        content: { parts: [{ text: 'Found it.' }] },
                        groundingMetadata: { webSearchQueries: ['test query'] }
                    }]
                }
            },
            {
                response: {
                    candidates: [{
                        content: { parts: [{ text: '' }] },
                        finishReason: 'STOP',
                        groundingMetadata: {
                            groundingChunks: [{ web: { uri: 'https://example.org/doc', title: 'example.org' } }]
                        }
                    }],
                    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 }
                }
            }
        ];

        const parsed = await parseThinkingSSEResponse(
            makeSSEResponse(sseEvents), 'gemini-3.8-flash-low', { webSearch: true }
        ) as unknown as AnthropicResponseLike;
        expect(parsed.content.map(b => b.type)).toEqual(
            ['server_tool_use', 'web_search_tool_result', 'text']
        );
        expect(parsed.content[0].input).toEqual({ query: 'test query' });
        expect(parsed.content[1].content?.[0].url).toBe('https://example.org/doc');
    });
});

describe('web search model routing', () => {
    const available = new Set([
        'claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gemini-3.5-flash-lite',
        'gemini-3.8-flash-high', 'gemini-3.8-flash-low', 'gemini-4-hydrogen-low'
    ]);
    const ws = { type: 'web_search_20250305', name: 'web_search' };
    const weather = { name: 'get_weather', input_schema: { type: 'object' } };

    it('picks the preferred Gemini model for web search', () => {
        expect(pickWebSearchModel(available)).toBe('gemini-3.8-flash-low');
        expect(pickWebSearchModel(new Set(['gemini-4-hydrogen-high', 'gemini-3.5-flash-lite']))).toBe('gemini-4-hydrogen-high');
        expect(pickWebSearchModel(new Set(['claude-sonnet-4-6']))).toBeNull();
    });

    it('routes web-search-only requests on Claude models to a Gemini model', () => {
        expect(routeWebSearchModel('claude-sonnet-4-6', { tools: [ws] }, available)).toBe('gemini-3.8-flash-low');
        expect(
            routeWebSearchModel('claude-sonnet-4-6', { tools: [ws, weather], tool_choice: { type: 'tool', name: 'web_search' } }, available)
        ).toBe('gemini-3.8-flash-low');
    });

    it('leaves the model unchanged for mixed tools, no tools, a Gemini model, or no Gemini model', () => {
        expect(routeWebSearchModel('claude-sonnet-4-6', { tools: [ws, weather] }, available)).toBe('claude-sonnet-4-6');
        expect(routeWebSearchModel('claude-sonnet-4-6', { tools: [weather] }, available)).toBe('claude-sonnet-4-6');
        expect(routeWebSearchModel('claude-sonnet-4-6', {}, available)).toBe('claude-sonnet-4-6');
        expect(routeWebSearchModel('gemini-4-hydrogen-low', { tools: [ws] }, available)).toBe('gemini-4-hydrogen-low');
        expect(routeWebSearchModel('claude-sonnet-4-6', { tools: [ws] }, new Set(['claude-sonnet-4-6']))).toBe('claude-sonnet-4-6');
        expect(routeWebSearchModel('claude-sonnet-4-6', { tools: [ws] }, null)).toBe('claude-sonnet-4-6');
    });

    it('does not reroute or ground when tool_choice is none', () => {
        expect(
            routeWebSearchModel('claude-sonnet-4-6', { tools: [ws], tool_choice: { type: 'none' } }, available)
        ).toBe('claude-sonnet-4-6');
        expect(
            routeWebSearchModel('claude-sonnet-4-6', { tools: [ws], tool_choice: 'none' }, available)
        ).toBe('claude-sonnet-4-6');
        const noneReq = convertAnthropicToGoogle({
            model: 'gemini-3.8-flash-low',
            messages: [{ role: 'user', content: 'Answer without searching' }],
            max_tokens: 1024,
            tools: [ws],
            tool_choice: { type: 'none' }
        });
        expect(noneReq.tools).toBeUndefined();
    });
});
