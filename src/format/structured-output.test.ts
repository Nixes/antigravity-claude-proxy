import { describe, it, expect } from 'vitest';
import { convertAnthropicToGoogle } from './request-converter.js';
import { buildCloudCodeRequest } from '../cloudcode/request-builder.js';
import { geminiOutputSchema, assertGeminiStructuredResponse } from './structured-output.js';
import type { AnthropicRequest } from '../api/types.js';

interface StructuredRequest extends AnthropicRequest {
    output_config?: unknown;
}

interface ResponseLike {
    model?: string;
    stop_reason: string;
    content: Array<{ type: string; text: string }>;
}

const base: StructuredRequest = {
    model: 'gemini-3.8-flash-tiered',
    messages: [{ role: 'user', content: 'Return JSON' }],
    max_tokens: 1024
};

const schema = {
    type: 'object',
    properties: {
        value: { type: 'string', enum: ['ok'] },
        list: { type: 'array', items: { type: 'integer' } }
    },
    required: ['value', 'list'],
    additionalProperties: false
};

const req: StructuredRequest = { ...base, output_config: { format: { type: 'json_schema', schema } } };

const expectedResponseSchema = {
    type: 'OBJECT',
    properties: {
        value: { type: 'STRING', enum: ['ok'] },
        list: { type: 'ARRAY', items: { type: 'INTEGER' } }
    },
    required: ['value', 'list']
};

const INVALID_REQUEST = /invalid_request_error: output_config/;
const INVALID_RESPONSE = /empty or invalid structured response/;

const textResponse = (text: string): ResponseLike => ({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text }]
});

describe('Gemini structured output request mapping', () => {
    it('maps a legacy json_schema to responseSchema without mutating the original', () => {
        const original = JSON.stringify(schema);
        const cfg = convertAnthropicToGoogle(req).generationConfig as Record<string, unknown>;
        expect(cfg.responseMimeType).toBe('application/json');
        expect(cfg.responseSchema).toEqual(expectedResponseSchema);
        expect(cfg.responseJsonSchema).toBeUndefined();
        expect(JSON.stringify(schema)).toBe(original);
    });

    it('carries the schema into the Cloud Code payload', () => {
        const cfg = convertAnthropicToGoogle(req).generationConfig as Record<string, unknown>;
        const payload = buildCloudCodeRequest(req, 'test-project', 'test@example.invalid');
        const payloadConfig = payload.request.generationConfig as unknown as Record<string, unknown>;
        expect(payloadConfig.responseSchema).toEqual(cfg.responseSchema);
    });

    it('returns no schema when none applies (no format, effort only, null format, Claude model)', () => {
        const noSchemaRequests: StructuredRequest[] = [
            base,
            { ...base, output_config: { effort: 'low' } },
            { ...base, output_config: { format: null } },
            { ...req, model: 'claude-sonnet-4-6' }
        ];
        for (const r of noSchemaRequests) expect(geminiOutputSchema(r)).toBeUndefined();
    });

    it('rejects unsupported union/ref/type-array/constraint schemas', () => {
        const unsupported: Array<Record<string, unknown>> = [
            { ...schema, anyOf: [schema] },
            { type: 'object', properties: { x: { $ref: '#/$defs/x' } }, $defs: { x: { type: 'string' } } },
            { ...schema, properties: { value: { type: ['string', 'null'] } } },
            { ...schema, properties: { value: { type: 'string', minLength: 2 } } }
        ];
        for (const s of unsupported) {
            expect(() => convertAnthropicToGoogle({
                ...base,
                output_config: { format: { type: 'json_schema', schema: s } }
            })).toThrow(INVALID_REQUEST);
        }
    });
});

describe('Gemini structured output with streaming and tools', () => {
    // Claude Code side queries stream: translatable schemas are applied, others are dropped, never a 400.
    it('applies translatable schemas for streaming requests', () => {
        const hookSchema = {
            type: 'object',
            properties: { ok: { type: 'boolean' }, reason: { type: 'string' }, impossible: { type: 'boolean' } },
            required: ['ok', 'reason'],
            additionalProperties: false
        };
        const hookReq: StructuredRequest = {
            ...base,
            stream: true,
            output_config: { effort: 'high', format: { type: 'json_schema', schema: hookSchema } }
        };
        const generationConfig = convertAnthropicToGoogle(hookReq).generationConfig as Record<string, unknown>;
        expect(generationConfig.responseSchema).toEqual({
            type: 'OBJECT',
            properties: { ok: { type: 'BOOLEAN' }, reason: { type: 'STRING' }, impossible: { type: 'BOOLEAN' } },
            required: ['ok', 'reason']
        });
        expect(geminiOutputSchema({ ...req, stream: true })).toEqual(expectedResponseSchema);
    });

    it('drops untranslatable schemas for streaming requests instead of failing', () => {
        const badStream: StructuredRequest = {
            ...base,
            stream: true,
            output_config: { format: { type: 'json_schema', schema: { ...schema, anyOf: [schema] } } }
        };
        expect(geminiOutputSchema(badStream)).toBeUndefined();
        const generationConfig = convertAnthropicToGoogle(badStream).generationConfig as Record<string, unknown>;
        expect(generationConfig.responseSchema).toBeUndefined();
    });

    it('drops the schema for streaming requests with tools, but rejects non-streaming ones', () => {
        expect(geminiOutputSchema({ ...req, stream: true, tools: [{ name: 'x' }] })).toBeUndefined();
        expect(() => geminiOutputSchema({ ...req, tools: [{ name: 'x' }] })).toThrow(INVALID_REQUEST);
    });
});

describe('assertGeminiStructuredResponse', () => {
    it('accepts a valid structured response', () => {
        expect(() => assertGeminiStructuredResponse(req, textResponse('{"value":"ok","list":[1,2]}'))).not.toThrow();
    });

    it.each([
        '',
        'not JSON',
        '{"value":"wrong","list":[]}',
        '{"value":"ok","list":[1.5]}',
        '{"value":"ok"}',
        '{"value":"ok","list":[],"extra":1}'
    ])('rejects empty or invalid response %j', (text) => {
        expect(() => assertGeminiStructuredResponse(req, textResponse(text))).toThrow(INVALID_RESPONSE);
    });

    it('accepts a max_tokens stop with no content', () => {
        expect(() => assertGeminiStructuredResponse(req, { stop_reason: 'max_tokens', content: [] })).not.toThrow();
    });

    it('does not hold a Claude fallback reply to a schema it never received', () => {
        expect(() => assertGeminiStructuredResponse(req, {
            model: 'claude-sonnet-4-6',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Here you go: {"value":"ok"}' }]
        })).not.toThrow();
    });

    it('still validates a reply from the requested Gemini model', () => {
        expect(() => assertGeminiStructuredResponse(req, {
            model: req.model,
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'not JSON' }]
        })).toThrow(INVALID_RESPONSE);
    });
});
