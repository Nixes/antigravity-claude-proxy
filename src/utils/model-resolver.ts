import { BUILTIN_MODEL_MAPPINGS } from '../constants.js';
import { logger } from './logger.js';

export interface ModelMappingEntry {
    mapping?: string;
}

/**
 * Apply only the user-configured modelMapping (no built-in aliases). Built-in
 * aliases are resolved afterwards against the live model catalog (see
 * resolvePoolModel), falling back to the static table.
 */
export function resolveUserModelMapping(
    requestedModel: string,
    modelMapping?: Record<string, ModelMappingEntry>
): string {
    const mapped = modelMapping && Object.hasOwn(modelMapping, requestedModel)
        ? modelMapping[requestedModel]?.mapping
        : undefined;
    if (mapped) {
        logger.info(`[Server] Mapping model ${requestedModel} -> ${mapped}`);
        return mapped;
    }
    return requestedModel;
}

/**
 * Resolve a requested client model ID through user-configured modelMapping
 * first, then built-in legacy/alias mappings.
 */
export function resolveModelId(
    requestedModel: string,
    modelMapping?: Record<string, ModelMappingEntry>
): string {
    const mapped = modelMapping && Object.hasOwn(modelMapping, requestedModel)
        ? modelMapping[requestedModel]?.mapping
        : undefined;
    if (mapped) {
        logger.info(`[Server] Mapping model ${requestedModel} -> ${mapped}`);
        return mapped;
    }

    const builtinMap = BUILTIN_MODEL_MAPPINGS as Record<string, string>;
    const builtin = Object.hasOwn(builtinMap, requestedModel) ? builtinMap[requestedModel] : undefined;
    if (builtin) {
        logger.info(`[Server] Built-in mapping model ${requestedModel} -> ${builtin}`);
        return builtin;
    }

    return requestedModel;
}
