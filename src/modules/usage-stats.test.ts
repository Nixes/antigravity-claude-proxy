/**
 * Usage stats & model mapping tests
 *
 * The home directory is pointed at a throwaway folder before the modules are
 * loaded, so setupMiddleware() loads, migrates and saves a temporary
 * usage-history.json instead of the user's real
 * ~/.config/antigravity-proxy/usage-history.json.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type UsageStatsModule = typeof import('./usage-stats.js');
type ConstantsModule = typeof import('../constants.js');

interface FamilyUsage {
    _subtotal: number;
    [shortName: string]: number | undefined;
}

interface HourUsage {
    _total: number;
    claude?: FamilyUsage;
    [family: string]: FamilyUsage | number | undefined;
}

type UsageHistory = Record<string, HourUsage>;

let tmpHome: string;
let usageStats: UsageStatsModule['default'];
let normalizeHistory: UsageStatsModule['normalizeHistory'];
let BUILTIN_MODEL_MAPPINGS: ConstantsModule['BUILTIN_MODEL_MAPPINGS'];
let USAGE_HISTORY_PATH: ConstantsModule['USAGE_HISTORY_PATH'];
let addedSignalListeners: Array<{ signal: NodeJS.Signals; listener: NodeJS.SignalsListener }> = [];

beforeAll(async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-stats-test-'));
    vi.stubEnv('HOME', tmpHome);
    vi.stubEnv('USERPROFILE', tmpHome);
    vi.resetModules();

    const stats = await import('./usage-stats.js');
    const constants = await import('../constants.js');
    usageStats = stats.default;
    normalizeHistory = stats.normalizeHistory;
    BUILTIN_MODEL_MAPPINGS = constants.BUILTIN_MODEL_MAPPINGS;
    USAGE_HISTORY_PATH = constants.USAGE_HISTORY_PATH;
});

afterAll(() => {
    // setupMiddleware() registers process-wide SIGINT/SIGTERM handlers; remove them.
    for (const { signal, listener } of addedSignalListeners) process.off(signal, listener);
    addedSignalListeners = [];
    vi.unstubAllEnvs();
    vi.resetModules();
    fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('usage stats', () => {
    it('history path is under the temp home', () => {
        expect(USAGE_HISTORY_PATH.startsWith(tmpHome), `history path must be under the temp home, got ${USAGE_HISTORY_PATH}`).toBe(true);
    });

    it('model family and short name helpers', () => {
        expect(usageStats.getFamily('claude-opus-4-6-thinking')).toBe('claude');
        expect(usageStats.getFamily('gemini-2.5-pro')).toBe('gemini');
        expect(usageStats.getFamily('custom-model')).toBe('other');

        expect(usageStats.getShortName('claude-opus-4-6-thinking', 'claude')).toBe('opus-4-6-thinking');
        expect(usageStats.getShortName('gemini-2.5-pro', 'gemini')).toBe('2.5-pro');
        expect(usageStats.getShortName('custom-model', 'other')).toBe('custom-model');
    });

    it('tracks resolved models', () => {
        usageStats.track('claude-opus-4-6-thinking');
        const history = usageStats.getHistory() as UsageHistory;
        const timestamps = Object.keys(history);
        expect(timestamps.length, 'History should have at least one timestamp').toBeGreaterThan(0);

        const latestHour = history[timestamps[timestamps.length - 1]];
        expect(latestHour.claude, 'Should contain claude family').toBeTruthy();
        expect(latestHour.claude?.['opus-4-6-thinking'], 'Should track opus-4-6-thinking').toBeGreaterThanOrEqual(1);
        expect(latestHour.claude?._subtotal, 'Should track claude subtotal').toBeGreaterThanOrEqual(1);
        expect(latestHour._total, 'Should track global total').toBeGreaterThanOrEqual(1);
    });

    it('normalizes and migrates legacy/phantom model names', () => {
        const mockHistory: UsageHistory = {
            '2026-11-01T12:00:00.000Z': {
                claude: {
                    'opus-5-5': 52,
                    'sonnet-5-5': 24,
                    'haiku-5-5': 8,
                    'opus-4-6-thinking': 10,
                    _subtotal: 94,
                },
                _total: 94,
            },
        };

        const modified = normalizeHistory(mockHistory);
        expect(modified, 'normalizeHistory should return true when migrations occur').toBe(true);

        const migratedHour = mockHistory['2026-11-01T12:00:00.000Z'].claude as FamilyUsage;
        expect(migratedHour['opus-5-5'], 'opus-5-5 should be removed').toBeUndefined();
        expect(migratedHour['sonnet-5-5'], 'sonnet-5-5 should be removed').toBeUndefined();
        expect(migratedHour['haiku-5-5'], 'haiku-5-5 should be removed').toBeUndefined();
        expect(migratedHour['opus-4-6-thinking'], 'opus-5-5 (52) + existing (10) should equal 62').toBe(62);
        expect(migratedHour['sonnet-4-6'], 'sonnet-5-5 (24) + haiku-5-5 (8) should equal 32').toBe(32);

        // Idempotent check
        const secondPass = normalizeHistory(mockHistory);
        expect(secondPass, 'normalizeHistory should return false when no migrations needed').toBe(false);
    });

    it('built-in model mappings', () => {
        expect(BUILTIN_MODEL_MAPPINGS['claude-opus-5-5']).toBe('claude-opus-5-5-medium');
        expect(BUILTIN_MODEL_MAPPINGS['claude-sonnet-5-5']).toBe('claude-sonnet-5-5-medium');
        expect(BUILTIN_MODEL_MAPPINGS['claude-haiku-5-5']).toBe('claude-sonnet-5-5-low');
        expect(BUILTIN_MODEL_MAPPINGS['claude-opus-5']).toBe('claude-opus-5-5-medium');
        expect(BUILTIN_MODEL_MAPPINGS['claude-sonnet-5']).toBe('claude-sonnet-5-5-low');
        expect(BUILTIN_MODEL_MAPPINGS['claude-sonnet-5[1m]']).toBe('claude-sonnet-5-5-low');
        expect(BUILTIN_MODEL_MAPPINGS['claude-3-5-sonnet-20241022']).toBe('claude-sonnet-5-5-medium');
    });

    it('middleware does not prematurely intercept requests', () => {
        const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
        const before = new Map(signals.map((s) => [s, new Set<NodeJS.SignalsListener>(process.listeners(s))]));

        const dummyApp = {
            middlewareCount: 0,
            use(): void {
                this.middlewareCount++;
            },
        };
        usageStats.setupMiddleware(dummyApp);

        // Remember the signal handlers setupMiddleware added so afterAll can remove them.
        for (const signal of signals) {
            for (const listener of process.listeners(signal)) {
                if (!before.get(signal)?.has(listener)) addedSignalListeners.push({ signal, listener });
            }
        }

        expect(dummyApp.middlewareCount, 'setupMiddleware should not register premature interceptor middleware').toBe(0);
    });
});
