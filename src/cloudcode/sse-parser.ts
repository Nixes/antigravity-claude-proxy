/**
 * SSE Parser for Cloud Code
 *
 * Parses SSE responses for non-streaming thinking models.
 * Accumulates all parts and returns a single response.
 */

import { convertGoogleToAnthropic, mergeGroundingMetadata, resolveGroundingMetadataUrls } from '../format/index.js';
import { MIN_SIGNATURE_LENGTH } from '../constants.js';
import { StandardResponse, GPart } from '../api/types.js';
import { logger } from '../utils/logger.js';

type GroundingMetadata = Record<string, unknown>;

interface ResponseCandidate {
    content: { parts: GPart[] };
    finishReason: string;
    groundingMetadata?: GroundingMetadata;
}

/**
 * Parse SSE response for thinking models and accumulate all parts into a
 * single Google-format response (shared by the Anthropic and OpenAI paths).
 *
 * @param response - The HTTP response with SSE body
 */
export async function parseThinkingSSEResponseStandard(response: Response): Promise<StandardResponse> {
    let accumulatedThinkingText = '';
    let accumulatedThinkingSignature = '';
    let accumulatedText = '';
    let trailingTextSignature = '';
    const finalParts: GPart[] = [];
    let usageMetadata: Record<string, unknown> = {};
    let finishReason = 'STOP';
    let groundingMetadata: GroundingMetadata | null = null;

    const flushThinking = (): void => {
        if (accumulatedThinkingText) {
            finalParts.push({
                thought: true,
                text: accumulatedThinkingText,
                thoughtSignature: accumulatedThinkingSignature
            });
            accumulatedThinkingText = '';
            accumulatedThinkingSignature = '';
        }
    };

    const flushText = (): void => {
        if (accumulatedText) {
            finalParts.push({ text: accumulatedText });
            accumulatedText = '';
        }
    };

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const jsonText = line.slice(5).trim();
            if (!jsonText) continue;

            try {
                const data = JSON.parse(jsonText);
                const innerResponse = data.response || data;

                if (innerResponse.usageMetadata) {
                    usageMetadata = innerResponse.usageMetadata;
                }

                const candidates = innerResponse.candidates || [];
                const firstCandidate = candidates[0] || {};
                if (firstCandidate.finishReason) {
                    finishReason = firstCandidate.finishReason;
                }
                if (firstCandidate.groundingMetadata) {
                    groundingMetadata = mergeGroundingMetadata(groundingMetadata, firstCandidate.groundingMetadata);
                }

                const parts: GPart[] = firstCandidate.content?.parts || [];
                for (const part of parts) {
                    if (part.thought === true) {
                        flushText();
                        accumulatedThinkingText += (part.text || '');
                        if (part.thoughtSignature) {
                            accumulatedThinkingSignature = part.thoughtSignature;
                        }
                    } else if (part.functionCall) {
                        flushThinking();
                        flushText();
                        finalParts.push(part);
                    } else if (part.text !== undefined) {
                        if (part.thoughtSignature && part.thoughtSignature.length >= MIN_SIGNATURE_LENGTH) {
                            trailingTextSignature = part.thoughtSignature;
                        }
                        if (!part.text) continue;
                        flushThinking();
                        accumulatedText += part.text;
                    } else if (part.inlineData) {
                        // Handle image content
                        flushThinking();
                        flushText();
                        finalParts.push(part);
                    }
                }
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                logger.debug('[CloudCode] SSE parse warning:', message, 'Raw:', jsonText.slice(0, 100));
            }
        }
    }

    flushThinking();
    flushText();

    if (trailingTextSignature) {
        const lastTextPart = [...finalParts].reverse().find(part => part.thought !== true && part.text !== undefined);
        if (lastTextPart) lastTextPart.thoughtSignature = trailingTextSignature;
    }

    const candidate: ResponseCandidate = { content: { parts: finalParts }, finishReason };
    if (groundingMetadata) {
        candidate.groundingMetadata = await resolveGroundingMetadataUrls(groundingMetadata);
    }
    const accumulatedResponse = {
        candidates: [candidate],
        usageMetadata
    } as unknown as StandardResponse;

    const partTypes = finalParts.map(p => p.thought ? 'thought' : (p.functionCall ? 'functionCall' : (p.inlineData ? 'inlineData' : 'text')));
    logger.debug('[CloudCode] Response received (SSE), part types:', partTypes);
    if (finalParts.some(p => p.thought)) {
        const thinkingPart = finalParts.find(p => p.thought);
        logger.debug('[CloudCode] Thinking signature length:', thinkingPart?.thoughtSignature?.length || 0);
    }

    return accumulatedResponse;
}

/**
 * Parse SSE response for thinking models and convert it to an Anthropic response.
 *
 * @param response - The HTTP response with SSE body
 * @param originalModel - The original model name
 * @param requestContext - Request fields used for signature-cache keys
 * @returns Anthropic-format response object
 */
export async function parseThinkingSSEResponse(
    response: Response,
    originalModel: string,
    requestContext: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
    const accumulatedResponse = await parseThinkingSSEResponseStandard(response);
    return convertGoogleToAnthropic(accumulatedResponse, originalModel, requestContext);
}
