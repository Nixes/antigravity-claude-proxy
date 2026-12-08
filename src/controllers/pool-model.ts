import { accountManager } from '../server-state.js';
import { isValidModel, getAvailableModelIds } from '../cloudcode/index.js';
import { resolveModelAlias } from '../cloudcode/model-resolver.js';
import { routeWebSearchModel } from '../format/web-search.js';
import { BUILTIN_MODEL_MAPPINGS } from '../constants.js';
import { logger } from '../utils/logger.js';

export interface PoolModelRequest {
    tools?: unknown[];
    tool_choice?: unknown;
}

/**
 * Cloud Code only: resolve the requested model against what the accounts offer
 * and make sure an account can serve it.
 *
 * @param model - The model after any user-configured modelMapping
 * @param request - Tools and tool choice, used to route web-search-only requests to Gemini
 * @returns The model id to request
 */
export async function resolvePoolModel(model: string, { tools, tool_choice }: PoolModelRequest = {}): Promise<string> {
    let requestedModel = model;
    const { account: validationAccount } = accountManager.selectAccount();
    let validationToken: string | null = null;
    let validationProjectId: string | null = null;
    let availableModels: Set<string> | null = null;
    if (validationAccount) {
        validationToken = await accountManager.getTokenForAccount(validationAccount);
        validationProjectId = validationAccount.subscription?.projectId || null;
        availableModels = await getAvailableModelIds(validationToken, validationProjectId);
    }

    // Resolve client aliases (claude-sonnet-5, claude-opus-5-5[1m], ...) and
    // retired ids against the models the account offers right now, falling
    // back to the static table only when the live list is unavailable.
    const resolved = resolveModelAlias(requestedModel, availableModels, BUILTIN_MODEL_MAPPINGS);
    if (resolved.model !== requestedModel) {
        const how = resolved.source === 'live' ? 'live catalog' : resolved.source === 'static' ? 'built-in table' : 'exact';
        logger.info(`[Server] Resolved model ${requestedModel} -> ${resolved.model} (${how})`);
        requestedModel = resolved.model;
    }

    // Google Search grounding only works on Gemini models: a request that
    // only asks for a web search (Claude Code's WebSearch tool) runs on a
    // Gemini model when another model was picked.
    const searchModel = routeWebSearchModel(requestedModel, { tools, tool_choice }, availableModels);
    if (searchModel !== requestedModel) {
        logger.info(`[Server] Web search request: running on ${searchModel} instead of ${requestedModel}`);
        requestedModel = searchModel;
    }

    const modelId = requestedModel;

    if (validationAccount) {
        // The validation cache holds one account's model list, and tiers differ:
        // a model any account offers is valid, and routing then picks an
        // account that has it (#420).
        const valid = accountManager.anyAccountOffers(modelId)
            || await isValidModel(modelId, validationToken, validationProjectId);

        if (!valid) {
            throw new Error(`invalid_request_error: Invalid model: ${modelId}. Use /v1/models to see available models.`);
        }
    }

    // Optimistic Retry: If ALL accounts are rate-limited for this model, reset them to force a fresh check.
    // If we have some available accounts, we try them first.
    if (accountManager.isAllRateLimited(modelId)) {
        logger.warn(`[Server] All accounts rate-limited for ${modelId}. Resetting state for optimistic retry.`);
        accountManager.resetAllRateLimits();
    }

    return modelId;
}
