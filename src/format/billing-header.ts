/**
 * Claude Code injects a billing pseudo-header as a system prompt block, e.g.
 * "x-anthropic-billing-header: cc_version=2.1.274.834; cc_entrypoint=sdk-cli;".
 * Cloud Code API answers any request containing it with a 429 RESOURCE_EXHAUSTED
 * even when quota remains (Issue #375). It also changes between requests.
 */

const BILLING_HEADER_LINE = /^x-anthropic-billing-header:[^\n]*\n?/gim;

/**
 * Strip Claude Code's x-anthropic-billing-header line from a system prompt string.
 * Non-string values are returned unchanged.
 */
export function stripBillingHeader<T>(text: T): T | string {
    if (typeof text !== 'string' || !/x-anthropic-billing-header:/i.test(text)) return text;
    return text.replace(BILLING_HEADER_LINE, '').trim();
}
