/**
 * Stop sequences - verifies stop_sequences and extraStopSequences handling.
 *
 * convertAnthropicToGoogle merges client stop_sequences with
 * config.extraStopSequences, removes empty strings and duplicates, caps at
 * Gemini's 5-sequence limit (client entries first, logging a warning when
 * entries are dropped), and leaves generationConfig.stopSequences unset when
 * neither is given.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { convertAnthropicToGoogle } from './request-converter.js';
import { buildCloudCodeRequest } from '../cloudcode/request-builder.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

interface StopSequenceOverrides {
    stop_sequences?: string[];
}

function convert(overrides: StopSequenceOverrides = {}) {
    return convertAnthropicToGoogle({
        model: 'gemini-3.8-flash-low',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
        ...overrides
    });
}

describe('stop sequences', () => {
    const originalExtraStopSequences: string[] = config.extraStopSequences;
    let warn: MockInstance;

    const warnings = (): string[] => warn.mock.calls.map(args => args.join(' '));

    beforeEach(() => {
        config.extraStopSequences = [];
        warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
        warn.mockRestore();
        config.extraStopSequences = originalExtraStopSequences;
    });

    it('leaves stopSequences unset with no client stop_sequences and empty extraStopSequences', () => {
        const result = convert();
        expect('stopSequences' in result.generationConfig).toBe(false);
        expect(warnings()).toHaveLength(0);
    });

    it('forwards client stop_sequences to generationConfig.stopSequences', () => {
        const result = convert({ stop_sequences: ['beta', 'gamma'] });
        expect(result.generationConfig.stopSequences).toEqual(['beta', 'gamma']);
        expect(warnings()).toHaveLength(0);
    });

    it('uses extraStopSequences when the client sends no stop_sequences', () => {
        config.extraStopSequences = ['\nuser\n<system-reminder>'];
        const result = convert();
        expect(result.generationConfig.stopSequences).toEqual(['\nuser\n<system-reminder>']);
        expect(warnings()).toHaveLength(0);
    });

    it('appends extraStopSequences after client stop_sequences', () => {
        config.extraStopSequences = ['\nuser\n<system-reminder>', 'END'];
        const result = convert({ stop_sequences: ['alpha', 'beta'] });
        expect(result.generationConfig.stopSequences).toEqual(['alpha', 'beta', '\nuser\n<system-reminder>', 'END']);
        expect(warnings()).toHaveLength(0);
    });

    it('removes duplicate stop sequences across and within lists', () => {
        config.extraStopSequences = ['beta', 'gamma', 'gamma'];
        const result = convert({ stop_sequences: ['alpha', 'alpha', 'beta'] });
        expect(result.generationConfig.stopSequences).toEqual(['alpha', 'beta', 'gamma']);
        expect(warnings()).toHaveLength(0);
    });

    it('removes empty strings from client and extra stop sequences', () => {
        config.extraStopSequences = ['', 'extra', ''];
        const result = convert({ stop_sequences: ['', 'client', ''] });
        expect(result.generationConfig.stopSequences).toEqual(['client', 'extra']);
        expect(warnings()).toHaveLength(0);
    });

    it('leaves stopSequences unset when all stop sequences are empty', () => {
        config.extraStopSequences = ['', ''];
        const result = convert({ stop_sequences: [''] });
        expect('stopSequences' in result.generationConfig).toBe(false);
        expect(warnings()).toHaveLength(0);
    });

    it('caps the merged list at 5 with client entries first and warns when entries are dropped', () => {
        config.extraStopSequences = ['e1', 'e2', 'e3'];
        const result = convert({ stop_sequences: ['c1', 'c2', 'c3', 'c4'] });
        expect(result.generationConfig.stopSequences).toEqual(['c1', 'c2', 'c3', 'c4', 'e1']);
        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]).toContain('e2');
        expect(warnings()[0]).toContain('e3');
    });

    it('deduplicates before the 5-entry cap', () => {
        config.extraStopSequences = ['c1', 'c2', 'e1'];
        const result = convert({ stop_sequences: ['c1', 'c2', 'c3', 'c4'] });
        expect(result.generationConfig.stopSequences).toEqual(['c1', 'c2', 'c3', 'c4', 'e1']);
        expect(warnings()).toHaveLength(0);
    });

    it('caps more than 5 client stop_sequences at 5 with a warning', () => {
        config.extraStopSequences = ['e1'];
        const result = convert({ stop_sequences: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] });
        expect(result.generationConfig.stopSequences).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]).toContain('c6');
        expect(warnings()[0]).toContain('e1');
    });

    it('buildCloudCodeRequest preserves merged stopSequences in generationConfig', () => {
        config.extraStopSequences = ['\nuser\n<system-reminder>'];
        const payload = buildCloudCodeRequest(
            {
                model: 'gemini-3.8-flash-low',
                max_tokens: 64,
                messages: [{ role: 'user', content: 'hi' }],
                stop_sequences: ['beta']
            },
            'project-id',
            'test@example.com'
        );
        expect(payload.request.generationConfig.stopSequences).toEqual(['beta', '\nuser\n<system-reminder>']);
        expect(warnings()).toHaveLength(0);
    });
});
