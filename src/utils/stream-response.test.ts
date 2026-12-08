/**
 * Stream response - headers, pings and cancellation for streamed replies.
 *
 * A fast first upstream event keeps the old behaviour: no ping, and an
 * immediate upstream error is still a real HTTP status. A slow first event
 * gets headers and SSE pings, so a client's first-byte timeout does not abort
 * and resend the request. A cancelled request stops before it calls upstream.
 */
import { describe, it, expect } from 'vitest';
import { firstEvent, writeEvents } from './stream-response.js';
import { sendMessageStream } from '../cloudcode/streaming-handler.js';
import { ClientDisconnectedError } from '../errors.js';
import type { Account, IAccountManager } from '../api/types.js';

interface FakeRes {
    headersSent: boolean;
    statusCode: number | null;
    headers: Record<string, string>;
    chunks: string[];
    ended: boolean;
    status(code: number): FakeRes;
    setHeader(key: string, value: string): void;
    flushHeaders(): void;
    write(chunk: string): void;
    end(): void;
}

type FirstEventRes = Parameters<typeof firstEvent>[0];

function fakeRes(): FakeRes {
    return {
        headersSent: false,
        statusCode: null,
        headers: {},
        chunks: [],
        ended: false,
        status(code: number) { this.statusCode = code; return this; },
        setHeader(k: string, v: string) { this.headers[k] = v; },
        flushHeaders() { this.headersSent = true; },
        write(chunk: string) { this.chunks.push(chunk); },
        end() { this.ended = true; }
    };
}

const asRes = (res: FakeRes): FirstEventRes => res as unknown as FirstEventRes;

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const pings = (res: FakeRes): number => res.chunks.filter(c => c.startsWith('event: ping\n')).length;

async function* events<T>(delayMs: number, list: T[]): AsyncGenerator<T, void, unknown> {
    await sleep(delayMs);
    for (const e of list) yield e;
}

async function* failing(delayMs: number, message: string): AsyncGenerator<never, void, unknown> {
    await sleep(delayMs);
    throw new Error(message);
}

const opts = { graceMs: 40, pingMs: 15 };

describe('stream response', () => {
    it('fast first event: no ping, headers sent once, all events written', async () => {
        const res = fakeRes();
        let slow = false;
        const gen = events(0, [{ type: 'message_start' }, { type: 'message_stop' }]);
        const first = await firstEvent(asRes(res), gen, { ...opts, onSlowStart: () => { slow = true; } });
        expect(res.headersSent).toBe(false); // headers wait for the caller
        await writeEvents(asRes(res), gen, first);
        expect(slow).toBe(false);
        expect(pings(res)).toBe(0);
        expect(res.statusCode).toBe(200);
        expect(res.headers['Content-Type']).toBe('text/event-stream');
        expect(res.chunks).toHaveLength(2);
        expect(res.chunks[0].startsWith('event: message_start\n')).toBe(true);
        expect(res.ended).toBe(true);
    });

    it('slow first event: headers and pings before it, then the events', async () => {
        const res = fakeRes();
        let slow = false;
        const gen = events(100, [{ type: 'message_start' }, { type: 'message_stop' }]);
        const first = await firstEvent(asRes(res), gen, { ...opts, onSlowStart: () => { slow = true; } });
        expect(slow).toBe(true);
        expect(res.headersSent).toBe(true);
        expect(res.statusCode).toBe(200);
        const pingsBefore = pings(res);
        expect(pingsBefore).toBeGreaterThanOrEqual(2); // the first ping and at least one more
        await writeEvents(asRes(res), gen, first);
        expect(res.chunks.slice(0, pingsBefore).every(c => c.startsWith('event: ping\n'))).toBe(true);
        expect(res.chunks[pingsBefore].startsWith('event: message_start\n')).toBe(true);
        await sleep(40);
        expect(pings(res)).toBe(pingsBefore); // pings stop after the first event
    });

    it('fast upstream error: rejects before headers, so the caller can send a status', async () => {
        const res = fakeRes();
        await expect(firstEvent(asRes(res), failing(0, '429 RESOURCE_EXHAUSTED'), opts))
            .rejects.toThrow('429 RESOURCE_EXHAUSTED');
        expect(res.headersSent).toBe(false);
    });

    it('slow upstream error: rejects after headers, and pings stop', async () => {
        const res = fakeRes();
        await expect(firstEvent(asRes(res), failing(80, '503 UNAVAILABLE'), opts))
            .rejects.toThrow('503 UNAVAILABLE');
        expect(res.headersSent).toBe(true); // so the caller sends an SSE error
        const count = pings(res);
        await sleep(40);
        expect(pings(res)).toBe(count);
    });

    it('a cancelled request stops before it calls upstream', async () => {
        const controller = new AbortController();
        controller.abort(new ClientDisconnectedError());
        let called = false;
        const partialManager: Pick<IAccountManager, 'getAccountCount' | 'getAvailableAccounts'> = {
            getAccountCount: () => 1,
            getAvailableAccounts: (): Account[] => { called = true; return []; }
        };
        const accountManager = partialManager as IAccountManager;
        let error: unknown = null;
        try {
            const gen = sendMessageStream(
                { model: 'gemini-4-neon-high', messages: [] }, accountManager, false, { signal: controller.signal }
            );
            await gen.next();
        } catch (e) {
            error = e;
        }
        expect(error).toBeInstanceOf(ClientDisconnectedError);
        expect(called).toBe(false); // no account was selected
    });
});
