import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { accountManager, ensureInitialized, FALLBACK_ENABLED } from '../server-state.js';
import { sendMessageStandard, sendMessageStreamStandard } from '../cloudcode/index.js';
import { parseOpenAIRequest, formatOpenAIResponse, formatOpenAIStreamChunk, OpenAIStreamState } from '../api/openai.js';
import { OpenAIRequest, StandardResponse, StandardStreamChunk } from '../api/types.js';
import { parseError } from '../utils/error-parser.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { resolveUserModelMapping } from '../utils/model-resolver.js';
import { ClientDisconnectedError } from '../errors.js';
import { getBackend } from '../backend.js';
import { resolvePoolModel } from './pool-model.js';
import usageStats from '../modules/usage-stats.js';

const openaiRouter = Router();

/**
 * OpenAI-compatible Completions API
 * POST /v1/chat/completions
 */
openaiRouter.post('/chat/completions', async (req: Request, res: Response) => {
    const flushableRes = res as Response & { flush?: () => void };
    try {
        // The agy backend answers the Anthropic Messages API only.
        if (getBackend() === 'agy') {
            return res.status(501).json({
                error: {
                    type: 'not_implemented',
                    message: 'The OpenAI-compatible API is not available with the agy backend. Use /v1/messages, or switch back with "acc backend cloudcode".'
                }
            });
        }

        await ensureInitialized();

        const body = (req.body ?? {}) as Partial<OpenAIRequest> & { model?: string; stream?: boolean };
        const requestedModel = resolveUserModelMapping(
            body.model || 'gpt-4o',
            config.modelMapping
        );

        const parsedRequest = parseOpenAIRequest({ ...body, model: requestedModel } as OpenAIRequest);

        // Resolve aliases against the live model catalog and validate the model
        const modelId = await resolvePoolModel(requestedModel);
        const standardRequest = { ...parsedRequest, model: modelId };

        logger.info(`[API] OpenAI Request for model: ${modelId}, stream: ${!!body.stream}`);

        if (body.stream) {
            const clientGone = new AbortController();
            const onClose = () => {
                if (!res.writableFinished) clientGone.abort(new ClientDisconnectedError());
            };
            res.on('close', onClose);

            try {
                const generator = sendMessageStreamStandard(standardRequest, accountManager, FALLBACK_ENABLED, { signal: clientGone.signal });

                const firstResult = await generator.next();
                usageStats.track(modelId);

                res.status(200);
                res.setHeader('Content-Type', 'text/event-stream');
                res.setHeader('Cache-Control', 'no-cache');
                res.setHeader('Connection', 'keep-alive');
                res.setHeader('X-Accel-Buffering', 'no');
                res.flushHeaders();

                const state: OpenAIStreamState = {
                    model: modelId,
                    id: `chatcmpl-${crypto.randomUUID().replace(/-/g, '')}`,
                    created: Math.floor(Date.now() / 1000),
                    hasEmittedRole: false,
                    toolCallIndex: 0,
                    hasToolCalls: false
                };

                if (!firstResult.done) {
                    const chunkStr = formatOpenAIStreamChunk(firstResult.value as StandardStreamChunk, state);
                    if (chunkStr) {
                        res.write(chunkStr);
                        if (flushableRes.flush) flushableRes.flush();
                    }
                }

                for await (const event of generator) {
                    const chunkStr = formatOpenAIStreamChunk(event as StandardStreamChunk, state);
                    if (chunkStr) {
                        res.write(chunkStr);
                        if (flushableRes.flush) flushableRes.flush();
                    }
                }
                
                res.write('data: [DONE]\n\n');
                res.end();

            } catch (error: unknown) {
                if (clientGone.signal.aborted) {
                    logger.info(`[API] Client disconnected from ${modelId} stream; upstream request cancelled`);
                    return;
                }
                if (!res.headersSent) {
                    logger.error('[API] Initial stream error:', error);
                    const { errorType, statusCode, errorMessage } = parseError(error);
                    return res.status(statusCode).json({
                        error: {
                            type: errorType,
                            message: errorMessage
                        }
                    });
                }
                
                logger.error('[API] Mid-stream error:', error);
                res.end();
            } finally {
                res.off('close', onClose);
            }
        } else {
            const googleResponse = await sendMessageStandard(standardRequest, accountManager, FALLBACK_ENABLED);
            usageStats.track(modelId);
            const openAiResponse = formatOpenAIResponse(googleResponse as StandardResponse, modelId);
            res.json(openAiResponse);
        }
    } catch (error: unknown) {
        logger.error('[API] Request failed:', error);
        const { errorType, statusCode, errorMessage } = parseError(error);
        
        res.status(statusCode).json({
            error: {
                type: errorType,
                message: errorMessage
            }
        });
    }
});

export default openaiRouter;
