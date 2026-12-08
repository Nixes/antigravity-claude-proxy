import { Router, Request, Response, NextFunction } from 'express';
import { accountManager, accountQuotaReporter, ensureInitialized } from '../server-state.js';
import { listModels, retrieveModel } from '../cloudcode/index.js';
import { getBackend } from '../backend.js';
import { listModels as listAgyModels } from '../agy/account.js';
import { config } from '../config.js';
import { createRequestGuard, safeEqual } from '../utils/request-guard.js';
import { logger } from '../utils/logger.js';

const modelsRouter = Router();

interface BackendError extends Error {
    anthropic?: { statusCode?: number; errorType?: string };
}

function sendError(res: Response, error: BackendError, fallbackStatus = 500): Response {
    return res.status(error.anthropic?.statusCode || fallbackStatus).json({
        type: 'error',
        error: {
            type: error.anthropic?.errorType || 'api_error',
            message: error.message
        }
    });
}

/**
 * List models endpoint (OpenAI-compatible format)
 */
modelsRouter.get('/models', async (req, res) => {
    try {
        if (getBackend() === 'agy') return res.json(await listAgyModels());

        await ensureInitialized();
        const { account } = accountManager.selectAccount();
        if (!account) {
            return res.status(503).json({
                type: 'error',
                error: {
                    type: 'api_error',
                    message: 'No accounts available'
                }
            });
        }
        const token = await accountManager.getTokenForAccount(account);
        const models = await listModels(token);
        res.json(models);
    } catch (error) {
        logger.error('[API] Error listing models:', error);
        sendError(res, error as BackendError);
    }
});

/**
 * Retrieve one model (Anthropic Models API format), so clients can read its
 * context window (max_input_tokens) and output cap (max_tokens) (#430).
 */
modelsRouter.get('/models/:modelId', async (req, res) => {
    const notFound = () => res.status(404).json({
        type: 'error',
        error: {
            type: 'not_found_error',
            message: `model: ${req.params.modelId}`
        }
    });
    try {
        if (getBackend() === 'agy') {
            const model = (await listAgyModels()).data.find((m: { id: string }) => m.id === req.params.modelId);
            return model ? res.json(model) : notFound();
        }

        await ensureInitialized();
        const { account } = accountManager.selectAccount();
        if (!account) {
            return res.status(503).json({
                type: 'error',
                error: {
                    type: 'api_error',
                    message: 'No accounts available'
                }
            });
        }
        const token = await accountManager.getTokenForAccount(account);
        const model = await retrieveModel(token, req.params.modelId);
        return model ? res.json(model) : notFound();
    } catch (error) {
        logger.error('[API] Error retrieving model:', error);
        sendError(res, error as BackendError);
    }
});

// /v1/account-quotas lists account emails. With an API key set, the /v1 key
// check protects it. Without one, the /v1 API is open to every machine and web
// page, so the endpoint gets the same protection as /account-limits instead:
// the request guard, then the WebUI password when one is set.
const accountQuotasGuard = createRequestGuard({ getConfig: () => config, logger, isProtected: () => true });

function guardAccountQuotasWithoutApiKey(req: Request, res: Response, next: NextFunction): void {
    if (config.apiKey) return next();
    accountQuotasGuard(req, res, () => {
        const password = config.webuiPassword;
        const provided = req.headers['x-webui-password'] || req.query?.password;
        if (password && !safeEqual(String(provided ?? ''), password)) {
            res.status(401).json({
                status: 'error',
                error: 'Unauthorized: set an API key, or send the WebUI password'
            });
            return;
        }
        next();
    });
}

/**
 * Account quotas endpoint - the 5-hour and weekly window of each quota group
 * for every account. Under /v1, so the API key protects it; with no API key
 * set, the WebUI request guard protects it. Each account's result is cached
 * for 60 s, and Google is asked about an account at most every 15 minutes
 * (?refresh=true: every minute); one account's failure does not fail the reply.
 */
modelsRouter.get('/account-quotas', guardAccountQuotasWithoutApiKey, async (req, res) => {
    try {
        if (getBackend() === 'agy') {
            return res.json({ backend: 'agy', fetchedAt: new Date().toISOString(), accounts: [] });
        }
        await ensureInitialized();
        res.json(await accountQuotaReporter.getAccountQuotas({ refresh: req.query.refresh === 'true' }));
    } catch (error) {
        logger.error('[API] Error fetching account quotas:', error);
        res.status(500).json({
            type: 'error',
            error: {
                type: 'api_error',
                message: (error as Error).message
            }
        });
    }
});

export default modelsRouter;
