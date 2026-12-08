import { AccountManager } from './account-manager/index.js';
import { ModelCatalogRefresher } from './account-manager/model-catalog.js';
import { createAccountQuotaReporter } from './cloudcode/quota-summary.js';
import { getBackend } from './backend.js';
import { config } from './config.js';
import { logger } from './utils/logger.js';

// Parse fallback flag directly from command line args to avoid circular dependency
const args = process.argv.slice(2);
export const FALLBACK_ENABLED = args.includes('--fallback') || process.env.FALLBACK === 'true';

// Parse --strategy flag (format: --strategy=sticky or --strategy sticky)
let STRATEGY_OVERRIDE: string | null = null;
for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--strategy=')) {
        STRATEGY_OVERRIDE = args[i].split('=')[1];
    } else if (args[i] === '--strategy' && args[i + 1]) {
        STRATEGY_OVERRIDE = args[i + 1];
    }
}

// Initialize account manager (will be fully initialized on first request or startup)
export const accountManager = new AccountManager();

// Per-account 5-hour and weekly quota for GET /v1/account-quotas (Google is asked once per 15 min per account; ?refresh=true once per minute)
export const accountQuotaReporter = createAccountQuotaReporter({ accountManager });

// Keeps each account's model list (quota.models) filled without the dashboard (#420)
const modelCatalog = new ModelCatalogRefresher(accountManager, {
    intervalMs: config.modelCatalogRefreshMs ?? 30 * 60 * 1000,
    // The agy backend leaves the account pool alone.
    isActive: () => getBackend() === 'cloudcode'
});

// Track initialization status
let isInitialized = false;
let initError: Error | null = null;
let initPromise: Promise<void> | null = null;

/**
 * Ensure account manager is initialized (with race condition protection)
 */
export async function ensureInitialized() {
    if (isInitialized) return;

    // If initialization is already in progress, wait for it
    if (initPromise) return initPromise;

    initPromise = (async () => {
        try {
            await accountManager.initialize(STRATEGY_OVERRIDE);
            isInitialized = true;
            const status = accountManager.getStatus();
            logger.success(`[Server] Account pool initialized: ${status.summary}`);
            // Load each account's model list in the background (#420)
            modelCatalog.start();
        } catch (error: any) {
            initError = error;
            initPromise = null; // Allow retry on failure
            logger.error('[Server] Failed to initialize account manager:', error.message);
            throw error;
        }
    })();

    return initPromise;
}

/**
 * Initialize the account pool at startup (instead of on the first request),
 * which also starts the background model-list refresh. Never throws.
 */
export function warmUp(): void {
    // The agy backend uses its own account, not the pool.
    if (getBackend() === 'agy') return;
    ensureInitialized().catch((err: Error) => {
        logger.debug(`[Server] Startup initialization deferred: ${err.message}`);
    });
}
