/**
 * Streaming whitespace - verifies that whitespace-only chunks are not dropped.
 *
 * Reproduction for issue #138: "Claude models swallow spaces between words"
 */
import { describe, it, expect } from 'vitest';
import { streamSSEResponse } from './sse-streamer.js';

interface ReadResult {
    done: boolean;
    value: Uint8Array | undefined;
}

/** Minimal Response stand-in whose body reader yields one encoded chunk per read. */
function mockResponse(chunks: string[]): Response {
    const encoder = new TextEncoder();
    return {
        body: {
            getReader: () => {
                let index = 0;
                return {
                    read: async (): Promise<ReadResult> => {
                        if (index >= chunks.length) {
                            return { done: true, value: undefined };
                        }
                        return { done: false, value: encoder.encode(chunks[index++]) };
                    }
                };
            }
        }
    } as unknown as Response;
}

const sseChunk = (text: string): string =>
    'data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }) + '\n\n';

interface TextDeltaEvent {
    type: string;
    delta?: { type?: string; text?: string };
}

async function collectText(chunks: string[]): Promise<string> {
    let fullText = '';
    for await (const event of streamSSEResponse(mockResponse(chunks), 'claude-sonnet-4-6')) {
        const e = event as TextDeltaEvent;
        if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
            fullText += e.delta.text;
        }
    }
    return fullText;
}

describe('streaming whitespace', () => {
    it('preserves whitespace-only chunks', async () => {
        // "Hello World" split into "Hello", " ", "World"
        const fullText = await collectText([sseChunk('Hello'), sseChunk(' '), sseChunk('World')]);
        expect(fullText).toBe('Hello World');
    });

    it('skips truly empty strings but keeps newlines', async () => {
        const fullText = await collectText([
            sseChunk('Line1'),
            sseChunk(''), // empty
            sseChunk('\n'), // newline
            sseChunk('Line2')
        ]);
        expect(fullText).toBe('Line1\nLine2');
    });
});
