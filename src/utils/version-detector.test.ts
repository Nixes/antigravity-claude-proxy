/**
 * Version detection tests
 *
 * Covers User-Agent generation, its integration in constants.js, and the
 * source priority of the X-Client-Version and User-Agent version resolvers.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateSmartUserAgent, resolveClientVersion, resolveUserAgentVersion } from './version-detector.js';
import { getPlatformUserAgent } from '../constants.js';

describe('version detection', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.resetModules();
    });

    it('generates an Antigravity Hub User-Agent', () => {
        const ua: string = generateSmartUserAgent();

        // UA should use the Antigravity Hub format (antigravity/hub/)
        expect(ua.startsWith('antigravity/hub/')).toBe(true);
        // UA should be "antigravity/hub/<version> <os>/<arch>"
        expect(ua).toMatch(/^antigravity\/hub\/\d+\.\d+\.\d+ (darwin|win32|linux)\/\S+$/);
    });

    it('constants.js User-Agent matches the generated User-Agent', () => {
        const ua: string = generateSmartUserAgent();
        const constantsUA: string = getPlatformUserAgent();
        expect(ua).toBe(constantsUA);
    });

    it('X-Client-Version source priority: env > config.json > product.json > fallback', () => {
        expect(resolveClientVersion({ envVersion: '9.9.9', configVersion: '2.2.2', productVersion: '1.1.1' })).toEqual({
            version: '9.9.9',
            source: 'env',
        });
        expect(resolveClientVersion({ configVersion: '2.2.2', productVersion: '1.1.1' })).toEqual({
            version: '2.2.2',
            source: 'config',
        });
        expect(resolveClientVersion({ productVersion: '1.1.1' })).toEqual({
            version: '1.1.1',
            source: 'product.json',
        });
        const fallback = resolveClientVersion({});
        expect(fallback.source).toBe('fallback');
        // Fallback should be a version number
        expect(fallback.version).toMatch(/^\d+\.\d+\.\d+/);
    });

    it('User-Agent version: detected installs are used as-is', () => {
        expect(resolveUserAgentVersion({ productVersion: '2.20.0' })).toEqual({ version: '2.20.0', source: 'product.json' });
        expect(resolveUserAgentVersion({ localVersion: '2.20.0' })).toEqual({ version: '2.20.0', source: 'local' });
        expect(resolveUserAgentVersion({ localVersion: '2.30.1' })).toEqual({ version: '2.30.1', source: 'local' });
    });

    it('User-Agent version: fallback only when none detected, legacy installs ignored', async () => {
        // The fallback version is read from FALLBACK_ANTIGRAVITY_VERSION when the module is
        // evaluated, so clear it and load a fresh copy to make the expectation independent of
        // the caller's environment.
        vi.stubEnv('FALLBACK_ANTIGRAVITY_VERSION', '');
        vi.resetModules();
        const fresh = await import('./version-detector.js');

        expect(fresh.resolveUserAgentVersion({})).toEqual({ version: '2.32.0', source: 'fallback' });
        // legacy installs are ignored
        expect(fresh.resolveUserAgentVersion({ localVersion: '1.0.0' })).toEqual({
            version: '2.32.0',
            source: 'fallback',
        });
    });
});
