import { usesGoogleSearchGrounding } from '../format/web-search.js';
import { AnthropicRequest } from '../api/types.js';

/**
 * What the response converters need to know about the request: the replayed
 * conversation (signature-cache keys) and whether the client declared
 * Anthropic's server-side web_search tool (answered with web search blocks
 * instead of source footnotes).
 */
export interface ResponseRequestContext extends Record<string, unknown> {
    messages: unknown[];
    system: unknown;
    webSearch: boolean;
}

export function buildResponseContext(request: AnthropicRequest): ResponseRequestContext {
    return {
        messages: request.messages || [],
        system: request.system,
        webSearch: usesGoogleSearchGrounding(request.tools as unknown[] | undefined, request.tool_choice)
    };
}
