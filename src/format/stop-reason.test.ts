/**
 * Non-streaming stop_reason mapping.
 *
 * Gemini reports finishReason "STOP" even when the reply is a function call.
 * Non-streaming responses must still say stop_reason "tool_use" then, matching
 * the streaming path in sse-streamer.
 */
import { describe, it, expect } from 'vitest';
import { convertGoogleToAnthropic } from './response-converter.js';
import { parseThinkingSSEResponse } from '../cloudcode/sse-parser.js';
import { streamSSEResponse } from '../cloudcode/sse-streamer.js';

const MODEL = 'gemini-3.8-flash-low';

interface TestPart {
    text?: string;
    thought?: boolean;
    functionCall?: { name: string; args: Record<string, unknown> };
}

interface ResponseLike {
    stop_reason: string;
    content: Array<{ type: string; name?: string }>;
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

const candidate = (parts: TestPart[], finishReason: string | undefined) => (
    { response: { candidates: [{ content: { role: 'model', parts }, finishReason }] } }
);
const call: TestPart = { functionCall: { name: 'get_weather', args: { city: 'Paris' } } };

interface StopReasonCase {
    name: string;
    parts: TestPart[];
    finish: string | undefined;
    want: string;
}

const cases: StopReasonCase[] = [
    { name: 'function call + STOP -> tool_use', parts: [call], finish: 'STOP', want: 'tool_use' },
    { name: 'text then function call + STOP -> tool_use', parts: [{ text: 'Checking.' }, call], finish: 'STOP', want: 'tool_use' },
    { name: 'function call + no finishReason -> tool_use', parts: [call], finish: undefined, want: 'tool_use' },
    { name: 'function call + MAX_TOKENS -> tool_use (same as streaming)', parts: [call], finish: 'MAX_TOKENS', want: 'tool_use' },
    { name: 'text + STOP -> end_turn', parts: [{ text: 'Hello' }], finish: 'STOP', want: 'end_turn' },
    { name: 'text + MAX_TOKENS -> max_tokens', parts: [{ text: 'Hel' }], finish: 'MAX_TOKENS', want: 'max_tokens' },
    { name: 'text + TOOL_USE -> tool_use', parts: [{ text: 'x' }], finish: 'TOOL_USE', want: 'tool_use' }
];

describe('non-streaming stop_reason mapping', () => {
    describe('convertGoogleToAnthropic (non-streaming, non-thinking path)', () => {
        it.each(cases)('$name', ({ parts, finish, want }) => {
            const res = convertGoogleToAnthropic(candidate(parts, finish), MODEL) as ResponseLike;
            expect(res.stop_reason).toBe(want);
        });
    });

    describe('parseThinkingSSEResponse (SSE read from Cloud Code)', () => {
        it('maps a Gemini function call with STOP to tool_use', async () => {
            const res = await parseThinkingSSEResponse(makeSSEResponse([
                candidate([{ text: 'Let me check.', thought: true }], undefined),
                candidate([call], undefined),
                candidate([{ text: '' }], 'STOP')
            ]), MODEL) as unknown as ResponseLike;
            expect(res.stop_reason).toBe('tool_use');
            expect(res.content.some(b => b.type === 'tool_use' && b.name === 'get_weather')).toBe(true);
        });

        it('maps plain text with STOP to end_turn', async () => {
            const text = await parseThinkingSSEResponse(makeSSEResponse([
                candidate([{ text: 'Hi there' }], 'STOP')
            ]), MODEL) as unknown as ResponseLike;
            expect(text.stop_reason).toBe('end_turn');
        });
    });

    it('streaming and non-streaming agree on tool_use for the same Gemini reply', async () => {
        const events = [candidate([call], undefined), candidate([{ text: '' }], 'STOP')];
        let streamed: string | null = null;
        for await (const ev of streamSSEResponse(makeSSEResponse(events), MODEL)) {
            const event = ev as { type: string; delta?: { stop_reason?: string } };
            if (event.type === 'message_delta') streamed = event.delta?.stop_reason ?? null;
        }
        const nonStreamed = await parseThinkingSSEResponse(makeSSEResponse(events), MODEL) as unknown as ResponseLike;
        expect(streamed).toBe('tool_use');
        expect(nonStreamed.stop_reason).toBe(streamed);
    });
});
