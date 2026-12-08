/**
 * Model resolver tests - offline.
 *
 * Client aliases (claude-sonnet-5, claude-opus-5-5[1m], ...) must resolve to
 * the newest model the account's live catalog offers, on both a paid catalog
 * (Claude 5.5 effort variants) and a free catalog (Claude 4.6), and fall back
 * to the static table only when no catalog is available. Also covers the
 * catalog-aware quota fallback in fallback-config.js.
 *
 * The free catalog mirrors a real fetchAvailableModels response from a
 * free-tier account (Nov 2026); the paid one follows the ids PR #414 reported.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_MODEL_MAPPINGS } from '../constants.js';
import { getFallbackModel } from '../fallback-config.js';
import { clearModelRegistry, recordModels } from './model-registry.js';
import { parseBackendClaudeId, pickNewestInFamily, resolveModelAlias } from './model-resolver.js';

const FREE: readonly string[] = [
    'claude-sonnet-4-6',
    'claude-opus-4-6-thinking',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-low',
    'gemini-3.8-flash-high',
    'gemini-3.8-flash-medium',
    'gemini-3.8-flash-low',
    'gemini-3.8-flash-tiered',
    'gemini-3-flash',
    'gemini-2.5-flash',
    'gemini-4-argon-disabled'
];

const PAID: readonly string[] = [
    'claude-sonnet-5-5-low',
    'claude-sonnet-5-5-medium',
    'claude-sonnet-5-5-high',
    'claude-opus-5-5-low',
    'claude-opus-5-5-medium',
    'claude-opus-5-5-high',
    'gemini-4-hydrogen-high',
    'gemini-3.8-flash-low'
];

type Catalog = readonly string[] | Set<string> | null;

const resolve = (id: string, catalog: Catalog) => resolveModelAlias(id, catalog, BUILTIN_MODEL_MAPPINGS);

interface ModelEntry {
    apiProvider: string;
}

/** Builds a fetchAvailableModels-shaped response from a list of model ids. */
function catalog(ids: readonly string[], defaultAgentModelId: string) {
    const models: Record<string, ModelEntry> = {};
    for (const id of ids) {
        models[id] = {
            apiProvider: id.startsWith('claude') ? 'API_PROVIDER_ANTHROPIC_VERTEX' : 'API_PROVIDER_GOOGLE_GEMINI'
        };
    }
    return { models, defaultAgentModelId };
}

describe('model resolver', () => {
    describe('parsing', () => {
        it('parses backend Claude ids', () => {
            expect(parseBackendClaudeId('claude-opus-5-5-medium')).toEqual({
                family: 'opus',
                version: [5, 5],
                effort: 'medium'
            });
            expect(parseBackendClaudeId('claude-opus-4-6-thinking')).toEqual({
                family: 'opus',
                version: [4, 6],
                effort: 'thinking'
            });
            expect(parseBackendClaudeId('claude-sonnet-4-6')).toEqual({
                family: 'sonnet',
                version: [4, 6],
                effort: ''
            });
            expect(parseBackendClaudeId('gemini-3.8-flash-low')).toBeNull();
        });
    });

    describe('paid catalog (Claude 5.5)', () => {
        it('paid: Claude Code aliases resolve to 5.5 variants', () => {
            expect(resolve('claude-opus-5-5', PAID)).toEqual({ model: 'claude-opus-5-5-medium', source: 'live' });
            expect(resolve('claude-opus-5-5[1m]', PAID)).toEqual({ model: 'claude-opus-5-5-medium', source: 'live' });
            expect(resolve('claude-sonnet-5-5', PAID)).toEqual({ model: 'claude-sonnet-5-5-medium', source: 'live' });
            expect(resolve('claude-haiku-5-5', PAID)).toEqual({ model: 'claude-sonnet-5-5-low', source: 'live' });
            expect(resolve('claude-fable-5-2[1m]', PAID)).toEqual({ model: 'claude-opus-5-5-high', source: 'live' });
            expect(resolve('claude-3-7-sonnet-20250219', PAID)).toEqual({
                model: 'claude-sonnet-5-5-medium',
                source: 'live'
            });
        });

        it('paid: Auto Mode classifier (claude-sonnet-5) gets low-effort Sonnet', () => {
            expect(resolve('claude-sonnet-5', PAID).model).toBe('claude-sonnet-5-5-low');
            expect(resolve('claude-sonnet-5[1m]', PAID).model).toBe('claude-sonnet-5-5-low');
        });

        it('paid: retired 4.6 ids from old configs resolve to 5.5', () => {
            expect(resolve('claude-opus-4-6-thinking', PAID)).toEqual({
                model: 'claude-opus-5-5-medium',
                source: 'live'
            });
            expect(resolve('claude-sonnet-4-6', PAID)).toEqual({ model: 'claude-sonnet-5-5-medium', source: 'live' });
        });

        it('paid: exact backend ids are never rewritten', () => {
            expect(resolve('claude-opus-5-5-high', PAID)).toEqual({ model: 'claude-opus-5-5-high', source: 'exact' });
            expect(resolve('claude-sonnet-5-5-low', PAID)).toEqual({ model: 'claude-sonnet-5-5-low', source: 'exact' });
        });
    });

    describe('free catalog (Claude 4.6)', () => {
        it('free: Claude Code aliases resolve to 4.6 models', () => {
            expect(resolve('claude-opus-5-5', FREE)).toEqual({ model: 'claude-opus-4-6-thinking', source: 'live' });
            expect(resolve('claude-sonnet-5-5[1m]', FREE)).toEqual({ model: 'claude-sonnet-4-6', source: 'live' });
            expect(resolve('claude-sonnet-5', FREE)).toEqual({ model: 'claude-sonnet-4-6', source: 'live' });
            expect(resolve('claude-haiku-5-5', FREE)).toEqual({ model: 'claude-sonnet-4-6', source: 'live' });
            expect(resolve('claude-fable-5-2', FREE)).toEqual({ model: 'claude-opus-4-6-thinking', source: 'live' });
        });

        it('free: 4.6 ids pass through unchanged', () => {
            expect(resolve('claude-sonnet-4-6', FREE)).toEqual({ model: 'claude-sonnet-4-6', source: 'exact' });
            expect(resolve('claude-opus-4-6-thinking', FREE)).toEqual({
                model: 'claude-opus-4-6-thinking',
                source: 'exact'
            });
        });
    });

    describe('future-proofing', () => {
        it('a newer generation wins automatically', () => {
            const future = [...PAID, 'claude-opus-6-0-medium', 'claude-opus-6-0-high'];
            expect(resolve('claude-opus-5-5', future).model).toBe('claude-opus-6-0-medium');
            expect(resolve('claude-fable-5-2', future).model).toBe('claude-opus-6-0-high');
            expect(pickNewestInFamily('sonnet', 'medium', future)).toBe('claude-sonnet-5-5-medium');
        });

        it('version compare is numeric (5-10 beats 5-9)', () => {
            expect(
                pickNewestInFamily('opus', 'medium', ['claude-opus-5-9-medium', 'claude-opus-5-10-medium'])
            ).toBe('claude-opus-5-10-medium');
        });

        it('disabled placeholders are ignored', () => {
            expect(
                pickNewestInFamily('opus', 'medium', ['claude-opus-6-0-disabled', 'claude-opus-5-5-medium'])
            ).toBe('claude-opus-5-5-medium');
        });
    });

    describe('non-Claude and edge cases', () => {
        it('Gemini ids are untouched; [1m] is stripped when the base id exists', () => {
            expect(resolve('gemini-3.8-flash-low', FREE)).toEqual({ model: 'gemini-3.8-flash-low', source: 'exact' });
            expect(resolve('gemini-3.8-flash-high[1m]', FREE)).toEqual({
                model: 'gemini-3.8-flash-high',
                source: 'exact'
            });
            expect(resolve('gemini-9-unknown', FREE)).toEqual({ model: 'gemini-9-unknown', source: 'none' });
        });

        it('no Claude in catalog: alias falls back to static table', () => {
            expect(resolve('claude-sonnet-5', ['gemini-3.8-flash-low'])).toEqual({
                model: 'claude-sonnet-5-5-low',
                source: 'static'
            });
        });

        it('no catalog (fetch failed): static table, then unchanged', () => {
            expect(resolve('claude-opus-5-5', null)).toEqual({ model: 'claude-opus-5-5-medium', source: 'static' });
            expect(resolve('claude-opus-5[1m]', new Set())).toEqual({
                model: 'claude-opus-5-5-medium',
                source: 'static'
            });
            expect(resolve('gemini-3.8-flash-low', null)).toEqual({ model: 'gemini-3.8-flash-low', source: 'none' });
        });
    });

    describe('quota fallback (fallback-config.js)', () => {
        afterEach(() => {
            clearModelRegistry();
        });

        it('fallback: no catalog yet uses the static map', () => {
            clearModelRegistry();
            expect(getFallbackModel('claude-sonnet-4-6')).toBe('gemini-3-flash');
            expect(getFallbackModel('claude-opus-5-5-medium')).toBeNull();
        });

        it('fallback: static target still offered is kept', () => {
            clearModelRegistry();
            recordModels(catalog(FREE, 'gemini-4-hydrogen-high'));
            expect(getFallbackModel('claude-sonnet-4-6')).toBe('gemini-3-flash');
        });

        it('fallback: models missing from the static map derive from the catalog', () => {
            clearModelRegistry();
            recordModels(catalog(PAID, 'gemini-4-hydrogen-high'));
            expect(getFallbackModel('claude-opus-5-5-medium')).toBe('gemini-4-hydrogen-high');
            expect(getFallbackModel('gemini-4-hydrogen-high')).toBe('claude-opus-5-5-medium');
            expect(getFallbackModel('gemini-3.8-flash-low')).toBe('claude-sonnet-5-5-medium');
        });

        it('fallback: stale static target is replaced', () => {
            clearModelRegistry();
            recordModels(catalog(PAID, 'gemini-4-hydrogen-high'));
            // static map says claude-opus-4-6-thinking -> gemini-3.1-pro-high, which is gone
            expect(getFallbackModel('claude-opus-4-6-thinking')).toBe('gemini-4-hydrogen-high');
        });
    });
});
