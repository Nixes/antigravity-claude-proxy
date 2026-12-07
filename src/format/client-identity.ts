/**
 * Neutralizes the calling product's name in system prompts, for both backends.
 *
 * cloudcode-pa returns an opaque 429 RESOURCE_EXHAUSTED (reported as "quota
 * exhausted", even when quota remains) when a request's system prompt names a
 * known third-party AI product, e.g. an agent whose identity line says it was
 * "created by <vendor>". This is the same class of problem as the "Antigravity"
 * identity handling (issue #76), but for the *caller's* identity. We neutralize
 * those strings in the caller-supplied system parts.
 *
 * Defaults cover agents commonly used with this proxy; extend or override with
 * the ANTIGRAVITY_SCRUB_IDENTITY env var, formatted as a comma-separated list of
 * "Term=>Replacement" pairs, e.g. "Nous Research=>the team,Hermes=>the assistant".
 *
 * Claude Code and Anthropic are listed explicitly: issue #375 identified
 * "You are Claude Code, Anthropic's official CLI for Claude." as a 429 trigger
 * alongside the billing header. Matching stays case-sensitive, so lower-case
 * header names (x-anthropic-beta, anthropic-version) and CLAUDE.md pass through.
 * The bare word "Claude" is deliberately NOT scrubbed: it is legitimate in model
 * self-descriptions.
 */

export type IdentityScrubRule = readonly [term: string, replacement: string];
export type CompiledIdentityScrubRule = readonly [pattern: RegExp, replacement: string];

const DEFAULT_IDENTITY_SCRUB: readonly IdentityScrubRule[] = [
    ['Nous Research', 'the assistant team'],
    ['Hermes Agent', 'the assistant'],
    ['Hermes', 'the assistant'],
    ['Claude Code', 'the assistant'],
    ['Anthropic', 'the vendor']
];

function parseIdentityScrubEnv(raw: string | undefined): IdentityScrubRule[] {
    if (!raw) return [];

    const rules: IdentityScrubRule[] = [];
    for (const pair of raw.split(',')) {
        const idx = pair.indexOf('=>');
        if (idx === -1) continue;

        const term = pair.slice(0, idx).trim();
        if (term.length === 0) continue;

        rules.push([term, pair.slice(idx + 2).trim()]);
    }
    return rules;
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compile the active scrub rules. Terms match with whole-token boundaries while
 * still supporting non-\w characters (e.g. C++, @org, .claude), so identifiers
 * that merely contain a term (convertAnthropicToGoogle, HermesHandler) are left
 * alone. The env var is read on every call so there is no module-level state.
 */
export function getIdentityScrubRules(): CompiledIdentityScrubRule[] {
    const customRules = parseIdentityScrubEnv(process.env.ANTIGRAVITY_SCRUB_IDENTITY);
    const customMap = new Map<string, string>(customRules);
    const defaultTerms = new Set(DEFAULT_IDENTITY_SCRUB.map(([term]) => term));

    const merged: IdentityScrubRule[] = [
        ...customRules.filter(([term]) => !defaultTerms.has(term)),
        ...DEFAULT_IDENTITY_SCRUB.map(([term, replacement]): IdentityScrubRule => [
            term,
            customMap.get(term) ?? replacement
        ])
    ];

    return merged.map(([term, replacement]) => [new RegExp(`(?<!\\w)${escapeRegExp(term)}(?!\\w)`, 'g'), replacement]);
}

/**
 * Replace third-party product names in a system prompt string.
 * Non-string values are returned unchanged.
 */
export function scrubClientIdentity<T>(text: T, rules: readonly CompiledIdentityScrubRule[] = getIdentityScrubRules()): T | string {
    if (typeof text !== 'string') return text;
    let out: string = text;
    for (const [pattern, replacement] of rules) {
        out = out.replace(pattern, () => replacement);
    }
    return out;
}
