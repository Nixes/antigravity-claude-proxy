/**
 * System prompt placement - issues #408 / #410
 *
 * cloudcode-pa returns an opaque 429 RESOURCE_EXHAUSTED when parts of Claude
 * Code's default system prompt (its security-testing policy line, its
 * <pasted_content> guidance) appear in systemInstruction. The same text is
 * accepted inside contents, so buildCloudCodeRequest moves the caller's system
 * prompt into the first user turn and leaves only the Antigravity instruction
 * in systemInstruction.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { buildCloudCodeRequest } from './request-builder.js';
import { ANTIGRAVITY_SYSTEM_INSTRUCTION } from '../constants.js';
import type { AnthropicRequest } from '../api/types.js';

const TRIGGER = 'IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts.';

type BuiltRequest = ReturnType<typeof buildCloudCodeRequest>['request'];

function build(request: Partial<AnthropicRequest>): BuiltRequest {
    return buildCloudCodeRequest(
        { model: 'gemini-3.8-flash-high', max_tokens: 64, messages: [], ...request },
        'project-id',
        'test@example.com'
    ).request;
}

function systemInstructionText(req: BuiltRequest): string {
    return (req.systemInstruction?.parts ?? []).map(p => p.text).join('\n');
}

describe('system prompt placement', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('keeps the caller system prompt out of systemInstruction', () => {
        const req = build({ system: TRIGGER, messages: [{ role: 'user', content: 'hi' }] });
        const sys = systemInstructionText(req);
        expect(sys).not.toContain('security testing');
        expect(sys).toContain(ANTIGRAVITY_SYSTEM_INSTRUCTION);
    });

    it('prepends the caller system prompt to the first user turn as its own part', () => {
        const req = build({ system: TRIGGER, messages: [{ role: 'user', content: 'hi' }] });
        expect(req.contents).toHaveLength(1);
        const [first] = req.contents;
        expect(first.role).toBe('user');
        expect(first.parts).toHaveLength(2);
        expect(first.parts[0].text).toBe(`<system-instructions>\n${TRIGGER}\n</system-instructions>`);
        expect(first.parts[1].text).toBe('hi');
    });

    it('joins multiple system blocks into one part', () => {
        const req = build({
            system: [{ type: 'text', text: 'Block one.' }, { type: 'text', text: 'Block two.' }],
            messages: [{ role: 'user', content: 'hi' }]
        });
        expect(req.contents[0].parts[0].text).toContain('Block one.\n\nBlock two.');
    });

    it('leaves contents untouched when there is no system prompt', () => {
        const req = build({ messages: [{ role: 'user', content: 'hi' }] });
        expect(req.contents[0].parts).toHaveLength(1);
        expect(req.contents[0].parts[0].text).toBe('hi');
    });

    it('adds nothing when the system prompt is only the billing header', () => {
        const req = build({
            system: 'x-anthropic-billing-header: cc_version=2.1.325; cc_entrypoint=sdk-cli;',
            messages: [{ role: 'user', content: 'hi' }]
        });
        expect(req.contents[0].parts).toHaveLength(1);
    });

    it('keeps the image after the system part for an image-first user turn', () => {
        const req = build({
            system: 'Be brief.',
            messages: [{
                role: 'user',
                content: [
                    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
                    { type: 'text', text: 'what is this' }
                ]
            }]
        });
        const parts = req.contents[0].parts;
        expect(parts[0].text?.startsWith('<system-instructions>')).toBe(true);
        expect(parts[1].inlineData).toBeTruthy();
    });

    it('gives a conversation starting with a model turn a new leading user turn', () => {
        const req = build({
            system: 'Be brief.',
            messages: [
                { role: 'assistant', content: 'Hello.' },
                { role: 'user', content: 'hi' }
            ]
        });
        expect(req.contents[0].role).toBe('user');
        expect(req.contents[0].parts[0].text?.startsWith('<system-instructions>')).toBe(true);
        expect(req.contents[1].role).toBe('model');
    });

    it('does not mix the system part with a function-response-first turn', () => {
        const req = build({
            system: 'Be brief.',
            messages: [{
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }]
            }]
        });
        expect(req.contents[0].parts).toHaveLength(1);
        expect(req.contents[0].parts[0].text?.startsWith('<system-instructions>')).toBe(true);
        expect(req.contents[1].parts[0].functionResponse).toBeTruthy();
    });

    it('default cloakMode (strip) omits the [ignore] wrapper while keeping the Antigravity instruction', () => {
        vi.stubEnv('ANTIGRAVITY_CLOAK_MODE', undefined);
        const req = build({ messages: [{ role: 'user', content: 'hi' }] });
        expect(req.systemInstruction?.parts).toHaveLength(1);
        expect(req.systemInstruction?.parts[0].text).toBe(ANTIGRAVITY_SYSTEM_INSTRUCTION);
        expect(systemInstructionText(req)).not.toContain('[ignore]');
    });

    it('cloakMode=none omits systemInstruction and unknown values fall back safely to strip', () => {
        vi.stubEnv('ANTIGRAVITY_CLOAK_MODE', 'none');
        const noneReq = build({ messages: [{ role: 'user', content: 'hi' }] });
        expect(noneReq.systemInstruction).toBeUndefined();

        vi.stubEnv('ANTIGRAVITY_CLOAK_MODE', 'neutral');
        const neutralReq = build({ messages: [{ role: 'user', content: 'hi' }] });
        expect(neutralReq.systemInstruction?.parts).toHaveLength(1);
        expect(systemInstructionText(neutralReq)).not.toContain('Antigravity');

        vi.stubEnv('ANTIGRAVITY_CLOAK_MODE', 'typo_value');
        const fallbackReq = build({ messages: [{ role: 'user', content: 'hi' }] });
        expect(fallbackReq.systemInstruction?.parts).toHaveLength(1);
        expect(systemInstructionText(fallbackReq)).not.toContain('[ignore]');
    });
});
