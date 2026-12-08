/**
 * OAuth no-browser mode tests.
 *
 * Tests extractCodeFromInput(), which enables OAuth authentication on headless
 * servers (no desktop environment, e.g. SSH sessions or Docker containers) via
 * `npm run accounts:add -- --no-browser`. The user pastes either the full
 * callback URL (http://localhost:51121/callback?code=xxx&state=yyy) or the raw
 * authorization code (4/0AQSTgQG...) and the function extracts the code.
 *
 * Throws on: empty/null input, too short input (< 10 chars), URL with an OAuth
 * error parameter, URL without a code parameter.
 */
import { describe, expect, it } from 'vitest';
import { extractCodeFromInput } from './oauth.js';

describe('extractCodeFromInput', () => {
    describe('valid URL inputs', () => {
        it('parses full callback URL with code and state', () => {
            const result = extractCodeFromInput('http://localhost:51121/oauth-callback?code=4/0AQSTg123&state=abc123');
            expect(result.code).toBe('4/0AQSTg123');
            expect(result.state).toBe('abc123');
        });

        it('parses URL with only code (no state)', () => {
            const result = extractCodeFromInput('http://localhost:51121/oauth-callback?code=4/0AQSTg456');
            expect(result.code).toBe('4/0AQSTg456');
            expect(result.state).toBeNull();
        });

        it('parses HTTPS URL', () => {
            const result = extractCodeFromInput('https://localhost:51121/callback?code=secureCode123&state=xyz');
            expect(result.code).toBe('secureCode123');
        });

        it('parses URL with additional query params', () => {
            const result = extractCodeFromInput('http://localhost:51121/?code=myCode&state=myState&scope=email');
            expect(result.code).toBe('myCode');
            expect(result.state).toBe('myState');
        });
    });

    describe('raw authorization code inputs', () => {
        it('parses raw authorization code (Google format)', () => {
            const input = '4/0AQSTgQGxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
            const result = extractCodeFromInput(input);
            expect(result.code).toBe(input);
            expect(result.state).toBeNull();
        });

        it('parses raw code with whitespace (should trim)', () => {
            const result = extractCodeFromInput('  4/0AQSTgQGcode123  \n');
            expect(result.code).toBe('4/0AQSTgQGcode123');
            expect(result.state).toBeNull();
        });
    });

    describe('error handling', () => {
        it('throws on empty input', () => {
            expect(() => extractCodeFromInput('')).toThrow(/No input/);
        });

        it('throws on null input', () => {
            expect(() => extractCodeFromInput(null)).toThrow(/No input/);
        });

        it('throws on too short code', () => {
            expect(() => extractCodeFromInput('abc')).toThrow(/too short/);
        });

        it('throws on OAuth error in URL', () => {
            expect(() =>
                extractCodeFromInput('http://localhost:51121/?error=access_denied&error_description=User%20denied')
            ).toThrow(/OAuth error/);
        });

        it('throws on URL without code param', () => {
            expect(() => extractCodeFromInput('http://localhost:51121/callback?state=onlyState')).toThrow(
                /No authorization code/
            );
        });
    });

    describe('edge cases', () => {
        it('handles URL-encoded characters in code', () => {
            // The URL class decodes the query string
            const result = extractCodeFromInput('http://localhost:51121/?code=4%2F0AQSTg%2B%2B&state=test');
            expect(result.code).toBe('4/0AQSTg++');
        });

        it('accepts minimum valid code length (10 chars)', () => {
            const input = '1234567890';
            expect(extractCodeFromInput(input).code).toBe(input);
        });
    });
});
