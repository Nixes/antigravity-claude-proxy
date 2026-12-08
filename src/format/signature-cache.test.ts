/**
 * Signature cache unit tests
 *
 * Verifies the persistent, no-TTL signature store:
 * - tool_use_id -> signature round trip, including entries "older than any TTL"
 * - signature -> model family round trip
 * - unknown keys return null
 * - entries survive a process restart (simulated by loading a fresh module
 *   instance) via the on-disk store, with 0600 permissions (on POSIX)
 * - LRU caps prune on load and evict least-recently-used entries
 * - clearAllSignatureCaches empties memory and removes the store file
 *
 * The cache reads its store path and caps from the environment when the module
 * is evaluated, so each "process" is a fresh module instance loaded with the
 * relevant variables stubbed. Uses a throwaway store directory under os.tmpdir().
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type SignatureCacheModule = typeof import('./signature-cache.js');

interface LoadOptions {
    storePath: string;
    maxTool?: number;
    maxThink?: number;
}

const LONG = 's'.repeat(80); // >= MIN_SIGNATURE_LENGTH
const toolSig = `sig-tool-${LONG}`;

let tmpDir: string;
let storePath: string;
let mod: SignatureCacheModule;
const loadedInstances: SignatureCacheModule[] = [];

/** Evaluate a fresh copy of the module with the given environment. */
async function loadFresh(options: LoadOptions): Promise<SignatureCacheModule> {
    vi.stubEnv('ANTIGRAVITY_SIGNATURE_STORE', options.storePath);
    vi.stubEnv('ANTIGRAVITY_SIGNATURE_CACHE_MAX_TOOL', options.maxTool === undefined ? '' : String(options.maxTool));
    vi.stubEnv('ANTIGRAVITY_SIGNATURE_CACHE_MAX_THINK', options.maxThink === undefined ? '' : String(options.maxThink));
    vi.resetModules();
    const instance = await import('./signature-cache.js');
    loadedInstances.push(instance);
    return instance;
}

beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigstore-'));
    storePath = path.join(tmpDir, 'store.json');
    mod = await loadFresh({ storePath });
});

afterAll(() => {
    // Drop pending flush state on every instance so none rewrites the temp dir after cleanup.
    for (const instance of loadedInstances) instance.clearAllSignatureCaches();
    vi.unstubAllEnvs();
    vi.resetModules();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

// The tests below share one module instance and build on each other, so they run in order.
describe('signature cache', { timeout: 30_000 }, () => {
    it('tool signature round trip', () => {
        mod.cacheSignature('toolu_1', toolSig);
        // signature should be readable immediately
        expect(mod.getCachedSignature('toolu_1')).toBe(toolSig);
    });

    it('tool signature kept after arbitrary age (no TTL)', () => {
        // Entries have no timestamps anymore: there is nothing to expire and
        // getCachedSignature performs no time check - age cannot evict.
        expect(mod.getCachedSignature('toolu_1')).toBe(toolSig);
    });

    it('thinking family round trip + unknown family', () => {
        mod.cacheThinkingSignature(`think-${LONG}`, 'gemini');
        expect(mod.getCachedSignatureFamily(`think-${LONG}`)).toBe('gemini');
        // unknown signature family is null
        expect(mod.getCachedSignatureFamily('never-seen')).toBeNull();
        // null key is null
        expect(mod.getCachedSignature(null)).toBeNull();
    });

    it('short thinking signatures are ignored', () => {
        mod.cacheThinkingSignature('short', 'gemini');
        // below MIN_SIGNATURE_LENGTH must not be cached
        expect(mod.getCachedSignatureFamily('short')).toBeNull();
    });

    it('store file written with 0600 on flush', async () => {
        await mod.flushSignatureStore();
        expect(fs.existsSync(storePath), `store file should exist at ${storePath}`).toBe(true);
        if (process.platform !== 'win32') {
            const mode = fs.statSync(storePath).mode & 0o777;
            expect(mode.toString(8)).toBe('600');
        }
        const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8')) as {
            version: number;
            tool: Record<string, string>;
            think: Record<string, string>;
        };
        expect(parsed.version).toBe(1);
        expect(parsed.tool.toolu_1).toBe(toolSig);
        expect(parsed.think[`think-${LONG}`]).toBe('gemini');
    });

    it('entries survive a fresh process (restart simulation)', async () => {
        const fresh = await loadFresh({ storePath });
        expect(fresh.getCachedSignature('toolu_1'), 'tool signature lost across restart').toBe(toolSig);
        expect(fresh.getCachedSignatureFamily(`think-${LONG}`), 'family lost across restart').toBe('gemini');
    });

    it('LRU cap evicts oldest entries and refreshes accessed entries', async () => {
        const lruStorePath = path.join(tmpDir, 'lru-store.json');
        // Seed an oversized store on disk (5 tool entries, 4 think entries) and load with cap=3 / cap=2
        const s1 = `think-1-${LONG}`;
        const s2 = `think-2-${LONG}`;
        const s3 = `think-3-${LONG}`;
        const s4 = `think-4-${LONG}`;
        const s5 = `think-5-${LONG}`;
        fs.writeFileSync(
            lruStorePath,
            JSON.stringify({
                version: 1,
                tool: { t1: 'sig1', t2: 'sig2', t3: 'sig3', t4: 'sig4', t5: 'sig5' },
                think: { [s1]: 'gemini', [s2]: 'claude', [s3]: 'gemini', [s4]: 'claude' },
            }),
            { mode: 0o600 }
        );

        const lru = await loadFresh({ storePath: lruStorePath, maxTool: 3, maxThink: 2 });

        const loadedOld = lru.getCachedSignature('t1');
        const loadedT3 = lru.getCachedSignature('t3');
        lru.cacheSignature('t6', 'sig6');
        const afterT4 = lru.getCachedSignature('t4');
        const afterT3 = lru.getCachedSignature('t3');
        const afterT5 = lru.getCachedSignature('t5');
        const afterT6 = lru.getCachedSignature('t6');

        const thinkS1 = lru.getCachedSignatureFamily(s1);
        const thinkS3 = lru.getCachedSignatureFamily(s3);
        lru.cacheThinkingSignature(s5, 'gemini');
        const thinkS4 = lru.getCachedSignatureFamily(s4);
        const thinkS3After = lru.getCachedSignatureFamily(s3);
        const thinkS5 = lru.getCachedSignatureFamily(s5);

        expect(loadedOld, 't1 should be pruned on load').toBeNull();
        expect(loadedT3, 't3 should survive load').toBe('sig3');
        expect(afterT4, 't4 should be evicted as least-recently-used').toBeNull();
        expect(afterT3, 'touched t3 should be retained').toBe('sig3');
        expect(afterT5, 't5 should be retained').toBe('sig5');
        expect(afterT6, 'new t6 should be retained').toBe('sig6');
        expect(thinkS1, 's1 should be pruned on load').toBeNull();
        expect(thinkS3, 's3 should survive load').toBe('gemini');
        expect(thinkS4, 's4 should be evicted after touching s3 and inserting s5').toBeNull();
        expect(thinkS3After, 'touched s3 should be retained').toBe('gemini');
        expect(thinkS5, 'new s5 should be retained').toBe('gemini');
    });

    it('clearAllSignatureCaches empties memory and removes the store file', () => {
        mod.clearAllSignatureCaches();
        expect(mod.getCachedSignature('toolu_1'), 'memory should be empty').toBeNull();
        expect(fs.existsSync(storePath), 'store file should be removed').toBe(false);
    });

    it('clear during an in-flight write does not resurrect the store', async () => {
        mod.cacheSignature('toolu_race', 'sig-race-' + 'r'.repeat(60));
        const pending = mod.flushSignatureStore(); // async write starts now
        mod.clearAllSignatureCaches(); // clear before it finishes
        await pending;
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        expect(fs.existsSync(storePath), 'store must stay deleted after clear').toBe(false);
        const leftovers = fs.readdirSync(path.dirname(storePath)).filter((f) => f.includes('.tmp-'));
        expect(leftovers, `no tmp files should remain, found ${leftovers.join(',')}`).toHaveLength(0);
    });
});
