import { Router } from 'express';
import { accountManager, ensureInitialized, FALLBACK_ENABLED } from '../server-state.js';
import { forceRefresh } from '../auth/token-extractor.js';
import { sendMessage, sendMessageStream } from '../cloudcode/index.js';
import { parseError } from '../utils/error-parser.js';
import { config } from '../config.js';
import { STREAM_HEADER_GRACE_MS, STREAM_PING_INTERVAL_MS } from '../constants.js';
import { ClientDisconnectedError } from '../errors.js';
import { logger } from '../utils/logger.js';
import { resolveUserModelMapping } from '../utils/model-resolver.js';
import { firstEvent, writeEvents } from '../utils/stream-response.js';
import { geminiOutputSchema, assertGeminiStructuredResponse } from '../format/structured-output.js';
import { getBackend } from '../backend.js';
import * as agyBackend from '../agy/index.js';
import { resolvePoolModel } from './pool-model.js';
import usageStats from '../modules/usage-stats.js';

const anthropicRouter = Router();

/**
 * Count tokens endpoint - Anthropic Messages API compatible
 * Uses local tokenization with official tokenizers (@anthropic-ai/tokenizer for Claude, @lenml/tokenizer-gemini for Gemini)
 */
anthropicRouter.post('/messages/count_tokens', (req, res) => {
    res.status(501).json({
        type: 'error',
        error: {
            type: 'not_implemented',
            message: 'Token counting is not implemented. Use /v1/messages with max_tokens or configure your client to skip token counting.'
        }
    });
});

anthropicRouter.post('/messages', async (req, res) => {
    try {
        // Fixed for the whole reply, so switching does not affect running ones
        const backend = getBackend();
        // Ensure account manager is initialized
        if (backend === 'cloudcode') await ensureInitialized();

        const {
            model,
            messages,
            stream,
            system,
            max_tokens,
            tools,
            tool_choice,
            thinking,
            top_p,
            top_k,
            temperature,
            stop_sequences,
            output_config,
            google_search
        } = req.body ?? {};

        // Resolve the user's model mapping, then (Cloud Code) the live model catalog
        const requestedModel = resolveUserModelMapping(
            model || 'claude-3-5-sonnet-20241022',
            config.modelMapping
        );
        const modelId = backend === 'agy'
            ? requestedModel
            : await resolvePoolModel(requestedModel, { tools, tool_choice });

        // Validate required fields
        if (!messages || !Array.isArray(messages)) {
            return res.status(400).json({
                type: 'error',
                error: {
                    type: 'invalid_request_error',
                    message: 'messages is required and must be an array'
                }
            });
        }

        // Filter out "count" requests (often automated background checks)
        if (messages.length === 1 && messages[0].content === 'count') {
            return res.json({});
        }

        // Build the request object
        const request = {
            model: modelId,
            messages,
            max_tokens: max_tokens || 4096,
            stream,
            system,
            tools,
            tool_choice,
            thinking,
            top_p,
            top_k,
            temperature,
            stop_sequences,
            output_config,
            google_search
        };

        // Reject unsupported output formats before making a backend request.
        if (backend === 'cloudcode') geminiOutputSchema(request);
        logger.info(`[API] Request for model: ${request.model}, stream: ${!!stream}`);

        // Debug: Log message structure to diagnose tool_use/tool_result ordering
        if (logger.isDebugEnabled) {
            logger.debug('[API] Message structure:');
            messages.forEach((msg, i) => {
                const contentTypes = Array.isArray(msg.content)
                    ? msg.content.map(c => c.type || 'text').join(', ')
                    : (typeof msg.content === 'string' ? 'text' : 'unknown');
                logger.debug(`  [${i}] ${msg.role}: ${contentTypes}`);
            });
        }

        if (stream) {
            // Handle streaming response. Headers wait for the first upstream
            // event so an immediate failure (429, 503, 400) keeps its HTTP
            // status; a slow first event gets headers and pings instead (see
            // utils/stream-response.js).
            const started = Date.now();
            const clientGone = new AbortController();
            const onClose = () => {
                if (!res.writableFinished) clientGone.abort(new ClientDisconnectedError());
            };
            res.on('close', onClose);
            let slowStart = false;

            try {
                const generator = backend === 'agy'
                    ? agyBackend.sendMessageStream(request, { signal: clientGone.signal })
                    : sendMessageStream(request, accountManager, FALLBACK_ENABLED, { signal: clientGone.signal });
                const firstResult = await firstEvent(res, generator, {
                    graceMs: STREAM_HEADER_GRACE_MS,
                    pingMs: STREAM_PING_INTERVAL_MS,
                    onSlowStart: () => {
                        slowStart = true;
                        logger.info(`[API] No upstream event for ${modelId} after ${STREAM_HEADER_GRACE_MS}ms; sending headers and pings`);
                    }
                });
                if (slowStart) logger.info(`[API] First upstream event for ${modelId} after ${Date.now() - started}ms`);

                // agy answers every Claude model name with its own model
                const answeredBy = backend === 'agy' && firstResult.value?.message?.model;
                usageStats.track(answeredBy || modelId);
                await writeEvents(res, generator, firstResult);

            } catch (error) {
                if (clientGone.signal.aborted) {
                    logger.info(`[API] Client disconnected from ${modelId} stream after ${Date.now() - started}ms; upstream request cancelled`);
                    return;
                }

                // If we haven't sent headers yet, we can send a proper error status
                if (!res.headersSent) {
                    logger.error('[API] Initial stream error:', error);
                    const { errorType, statusCode, errorMessage } = parseError(error);

                    return res.status(statusCode).json({
                        type: 'error',
                        error: {
                            type: errorType,
                            message: errorMessage
                        }
                    });
                }

                // Headers already sent: mid-stream error, or an error after a
                // slow start. Report it as an SSE error event.
                logger.error('[API] Mid-stream error:', error);
                const { errorType, errorMessage } = parseError(error);

                res.write(`event: error\ndata: ${JSON.stringify({
                    type: 'error',
                    error: { type: errorType, message: errorMessage }
                })}\n\n`);
                res.end();
            } finally {
                res.off('close', onClose);
            }

        } else if (backend === 'agy') {
            const clientGone = new AbortController();
            res.on('close', () => {
                if (!res.writableFinished) clientGone.abort(new ClientDisconnectedError());
            });
            const response = await agyBackend.sendMessage(request, { signal: clientGone.signal });
            usageStats.track(response.model);
            res.json(response);
        } else {
            // Handle non-streaming response
            const response = await sendMessage(request, accountManager, FALLBACK_ENABLED);
            assertGeminiStructuredResponse(request, response);
            usageStats.track((response as { model?: string } | undefined)?.model || modelId);
            res.json(response);
        }

    } catch (error) {
        logger.error('[API] Error:', error);

        let { errorType, statusCode, errorMessage } = parseError(error);

        // For auth errors, try to refresh token
        if (errorType === 'authentication_error') {
            logger.warn('[API] Token might be expired, attempting refresh...');
            try {
                accountManager.clearProjectCache();
                accountManager.clearTokenCache();
                await forceRefresh();
                errorMessage = 'Token was expired and has been refreshed. Please retry your request.';
            } catch (refreshError) {
                logger.warn(`[API] Token refresh failed: ${(refreshError as Error).message}`);
                errorMessage = 'Could not refresh token. Make sure Antigravity is running.';
            }
        }

        logger.warn(`[API] Returning error response: ${statusCode} ${errorType} - ${errorMessage}`);

        // Check if headers have already been sent (for streaming that failed mid-way)
        if (res.headersSent) {
            logger.warn('[API] Headers already sent, writing error as SSE event');
            res.write(`event: error\ndata: ${JSON.stringify({
                type: 'error',
                error: { type: errorType, message: errorMessage }
            })}\n\n`);
            res.end();
        } else {
            res.status(statusCode).json({
                type: 'error',
                error: {
                    type: errorType,
                    message: errorMessage
                }
            });
        }
    }
});

export default anthropicRouter;
