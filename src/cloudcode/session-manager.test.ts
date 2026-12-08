/**
 * Session Manager unit tests
 *
 * Verifies per-conversation session ID derivation:
 * - Same conversation (same first user text) maps to the same session ID
 * - Different conversations map to different session IDs
 * - First user *text* is found even when earlier user messages are tool_result/functionResponse-only
 * - Supports both Anthropic `messages` and Google StandardRequest `contents`
 * - IDs keep the binary's `uuid + Date.now()` shape
 * - No user text at all falls back to the per-account process-lifetime ID
 * - No account and no user text yields a fresh random ID per call
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { deriveSessionId } from './session-manager.js';

interface TextBlock {
    type: 'text';
    text: string;
}

interface ToolResultBlock {
    type: 'tool_result';
    tool_use_id: string;
    content: string;
}

interface AnthropicMessage {
    role: string;
    content: string | Array<TextBlock | ToolResultBlock>;
}

interface AnthropicRequest {
    messages: AnthropicMessage[];
}

const convA: AnthropicRequest = {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Help me refactor the parser.' }] }],
};
const convAWithToolResultsFirst: AnthropicRequest = {
    messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
        { role: 'user', content: [{ type: 'text', text: 'Help me refactor the parser.' }] },
    ],
};
const convAStringContent: AnthropicRequest = {
    messages: [{ role: 'user', content: 'Help me refactor the parser.' }],
};
const convB: AnthropicRequest = {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Write a poem about llamas.' }] }],
};

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

describe('deriveSessionId', () => {
    it('same first user text -> same session ID (repeat calls)', () => {
        const a = deriveSessionId(convA, 'user@example.com');
        const b = deriveSessionId(convA, 'user@example.com');
        expect(a).toBe(b);
    });

    it('same first user text -> same session ID (string content form)', () => {
        const a = deriveSessionId(convA, 'user@example.com');
        const c = deriveSessionId(convAStringContent, 'user@example.com');
        // string content and block content should hash identically
        expect(a).toBe(c);
    });

    it('tool_result-only leading user messages are skipped', () => {
        const a = deriveSessionId(convA, 'user@example.com');
        const t = deriveSessionId(convAWithToolResultsFirst, 'user@example.com');
        // conversation with tool_result preamble should still hash its first user text
        expect(a).toBe(t);
    });

    it('Google StandardRequest contents hash identically to Anthropic messages', () => {
        const a = deriveSessionId(convA, 'user@example.com');
        const g = deriveSessionId(
            { contents: [{ role: 'user', parts: [{ text: 'Help me refactor the parser.' }] }] },
            'user@example.com'
        );
        expect(a).toBe(g);
    });

    it('Google StandardRequest functionResponse-only user turns are skipped', () => {
        const a = deriveSessionId(convA, 'user@example.com');
        const g = deriveSessionId(
            {
                contents: [
                    { role: 'user', parts: [{ functionResponse: { name: 'tool', response: { result: 'ok' } } }] },
                    { role: 'user', parts: [{ text: 'Help me refactor the parser.' }] },
                ],
            },
            'user@example.com'
        );
        expect(a).toBe(g);
    });

    it('different conversations -> different session IDs', () => {
        const a = deriveSessionId(convA, 'user@example.com');
        const b = deriveSessionId(convB, 'user@example.com');
        expect(a).not.toBe(b);
    });

    it('shared long preamble (e.g. CLAUDE.md system-reminder) does not merge conversations', () => {
        const preamble = '<system-reminder>\n' + 'Project instructions line. '.repeat(400) + '\n</system-reminder>';
        const withPreamble = (prompt: string): AnthropicRequest => ({
            messages: [
                { role: 'user', content: [{ type: 'text', text: preamble }, { type: 'text', text: prompt }] },
            ],
        });
        const a = deriveSessionId(withPreamble('Fix the login bug'), 'user@example.com');
        const b = deriveSessionId(withPreamble('Write docs for the API'), 'user@example.com');
        const a2 = deriveSessionId(withPreamble('Fix the login bug'), 'user@example.com');
        // preamble should exceed any prefix cap
        expect(preamble.length).toBeGreaterThan(8000);
        // different prompts behind the same preamble must get different IDs
        expect(a).not.toBe(b);
        // same conversation must stay stable
        expect(a).toBe(a2);
    });

    it('different accounts -> different session IDs for same conversation', () => {
        const a = deriveSessionId(convA, 'one@example.com');
        const b = deriveSessionId(convA, 'two@example.com');
        // account is part of the namespace
        expect(a).not.toBe(b);
    });

    it('ID shape matches binary format (uuid + decimal tail)', () => {
        const id: string = deriveSessionId(convA, 'user@example.com');
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\d{13,16}$/);
    });

    it('deterministic across processes (simulated restart)', () => {
        const script = `
            import('./src/cloudcode/session-manager.js').then(({ deriveSessionId }) => {
                const id = deriveSessionId(${JSON.stringify(convA)}, 'user@example.com');
                console.log(id);
            });
        `;
        const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
        }).trim();
        const here = deriveSessionId(convA, 'user@example.com');
        expect(out).toBe(here);
    });

    it('no user text -> per-account fallback stays stable', () => {
        const none = { messages: [{ role: 'assistant', content: 'hi' }] };
        const a = deriveSessionId(none, 'user@example.com');
        const b = deriveSessionId(none, 'user@example.com');
        // per-account fallback should be stable within the process
        expect(a).toBe(b);
    });

    it('no user text and no account -> fresh random ID per call', () => {
        const none = { messages: [] };
        const a = deriveSessionId(none, null);
        const b = deriveSessionId(none, null);
        // account-less no-text requests should not share an ID
        expect(a).not.toBe(b);
    });
});
