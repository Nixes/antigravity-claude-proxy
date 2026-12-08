import { describe, it, expect } from 'vitest';
import { convertAnthropicToGoogle } from './request-converter.js';

const request = {
    model: 'gemini-3.8-flash-tiered',
    messages: [{ role: 'user', content: 'Search memory' }],
    max_tokens: 4096,
    tools: [{
        name: 'recall',
        input_schema: {
            type: 'object',
            properties: {
                query: { type: 'string' }
            }
        }
    }]
};

interface FunctionCallingConfig {
    mode: string;
    allowedFunctionNames?: string[];
}

const cases: Array<[unknown, FunctionCallingConfig]> = [
    [
        { type: 'tool', name: 'recall' },
        { mode: 'ANY', allowedFunctionNames: ['recall'] }
    ],
    [{ type: 'any' }, { mode: 'ANY' }],
    [{ type: 'auto' }, { mode: 'AUTO' }],
    [{ type: 'none' }, { mode: 'NONE' }],
    ['required', { mode: 'ANY' }]
];

describe('Gemini tool_choice mapping', () => {
    it.each(cases)('maps tool_choice %j to functionCallingConfig', (choice, expected) => {
        const result = convertAnthropicToGoogle({
            ...request,
            tool_choice: choice
        });

        expect(result.toolConfig?.functionCallingConfig).toEqual(expected);
    });

    it('omits toolConfig when tool_choice is omitted', () => {
        expect(convertAnthropicToGoogle(request).toolConfig).toBeUndefined();
    });

    it('keeps existing Claude behavior (VALIDATED mode)', () => {
        const claude = convertAnthropicToGoogle({
            ...request,
            model: 'claude-sonnet-4-6',
            tool_choice: { type: 'tool', name: 'recall' }
        });

        expect(claude.toolConfig?.functionCallingConfig).toEqual({ mode: 'VALIDATED' });
    });
});
