import { Router } from 'express';
import { accountManager, accountQuotaReporter, ensureInitialized } from '../server-state.js';
import { formatDuration } from '../utils/helpers.js';
import { getModelQuotas } from '../cloudcode/index.js';
import { refreshAccountQuota } from '../account-manager/model-catalog.js';
import { isBanned, BANNED_REASON } from '../account-manager/rate-limits.js';
import { isBanError } from '../cloudcode/rate-limit-state.js';
import { createFreshCache } from '../utils/fresh-cache.js';
import { getBackend } from '../backend.js';
import { getStatus as getAgyStatus } from '../agy/account.js';
import { forceRefresh } from '../auth/token-extractor.js';
import { clearAllSignatureCaches } from '../format/signature-cache.js';
import { config } from '../config.js';
import usageStats from '../modules/usage-stats.js';
import { logger } from '../utils/logger.js';

const adminRouter = Router();

// Quotas shown by /health: reused for 5 minutes, and a ?refresh=true waits 60 s since the last read
const HEALTH_QUOTA_TTL_MS = 5 * 60 * 1000;
const HEALTH_QUOTA_REFRESH_MIN_MS = 60 * 1000;
const healthQuotas = createFreshCache({
    ttlMs: HEALTH_QUOTA_TTL_MS,
    minRefreshMs: HEALTH_QUOTA_REFRESH_MIN_MS,
    isFailure: (result: { error?: string }) => result.error !== undefined
});

/** One account's model quotas as /health lists them, or its error */
async function loadHealthQuotas(account: any): Promise<{ models?: Record<string, unknown>; error?: string }> {
    try {
        const token = await accountManager.getTokenForAccount(account);
        const projectId = account.subscription?.projectId || null;
        const quotas = await getModelQuotas(token, projectId);

        // Format quotas for readability
        const models: Record<string, unknown> = {};
        for (const [modelId, info] of Object.entries(quotas) as Array<[string, any]>) {
            models[modelId] = {
                remaining: info.remainingFraction !== null ? `${Math.round(info.remainingFraction * 100)}%` : 'N/A',
                remainingFraction: info.remainingFraction,
                resetTime: info.resetTime || null
            };
        }
        return { models };
    } catch (error: any) {
        // Google refused with its ToS ban message: mark the account, as a chat request would
        if (isBanError(error)) {
            accountManager.markInvalid(account.email, BANNED_REASON);
            return { error: BANNED_REASON };
        }
        return { error: error.message };
    }
}

/**
 * Test endpoint - Clear all signature caches (in-memory + persisted store)
 * Used for testing cold cache scenarios in cross-model tests
 */
adminRouter.post('/test/clear-signature-cache', (req, res) => {
    clearAllSignatureCaches();
    logger.debug('[Test] Cleared all signature caches and removed persisted store');
    res.json({ success: true, message: 'All signature caches cleared' });
});

/**
 * Health check endpoint - Detailed status
 * Returns status of all accounts including rate limits and model quotas
 */
adminRouter.get('/health', async (req, res) => {
    try {
        if (getBackend() === 'agy') {
            const agy = await getAgyStatus();
            const ready = agy.installed && agy.signedIn !== false;
            return res.status(ready ? 200 : 503).json({
                status: ready ? 'ok' : 'error',
                backend: 'agy',
                timestamp: new Date().toISOString(),
                agy
            });
        }

        await ensureInitialized();
        const start = Date.now();

        // Get high-level status first
        const status = accountManager.getStatus();
        const allAccounts = accountManager.getAllAccounts();

        const forceRefresh = req.query.refresh === 'true';

        // Fetch quotas for each account in parallel to get detailed model info
        const accountDetails = await Promise.allSettled(
            allAccounts.map(async (account) => {
                // Check model-specific rate limits
                const activeModelLimits = Object.entries(account.modelRateLimits || {})
                    .filter(([_, limit]) => limit.isRateLimited && limit.resetTime > Date.now());
                const isRateLimited = activeModelLimits.length > 0;
                const soonestReset = activeModelLimits.length > 0
                    ? Math.min(...activeModelLimits.map(([_, l]) => l.resetTime))
                    : null;

                const baseInfo = {
                    email: account.email,
                    lastUsed: account.lastUsed ? new Date(account.lastUsed).toISOString() : null,
                    modelRateLimits: account.modelRateLimits || {},
                    rateLimitCooldownRemaining: soonestReset ? Math.max(0, soonestReset - Date.now()) : 0
                };

                // Skip invalid accounts for quota check
                if (account.isInvalid) {
                    return {
                        ...baseInfo,
                        status: isBanned(account) ? 'banned' : 'invalid',
                        error: account.invalidReason,
                        models: {}
                    };
                }

                // Quotas cost Google calls, so a monitor probing /health reuses them (#435)
                const quotaResult = await healthQuotas.get(account.email, () => loadHealthQuotas(account), { refresh: forceRefresh });
                if (quotaResult.error !== undefined) {
                    return {
                        ...baseInfo,
                        status: 'error',
                        error: quotaResult.error,
                        models: {}
                    };
                }
                return {
                    ...baseInfo,
                    status: isRateLimited ? 'rate-limited' : 'ok',
                    models: quotaResult.models
                };
            })
        );

        // Process results
        const detailedAccounts = accountDetails.map((result, index) => {
            if (result.status === 'fulfilled') {
                return result.value;
            } else {
                const acc = allAccounts[index];
                return {
                    email: acc.email,
                    status: 'error',
                    error: result.reason?.message || 'Unknown error',
                    modelRateLimits: acc.modelRateLimits || {}
                };
            }
        });

        res.json({
            status: 'ok',
            timestamp: new Date().toISOString(),
            latencyMs: Date.now() - start,
            summary: status.summary,
            counts: {
                total: status.total,
                available: status.available,
                rateLimited: status.rateLimited,
                invalid: status.invalid
            },
            accounts: detailedAccounts
        });

    } catch (error) {
        logger.error('[API] Health check failed:', error);
        res.status(503).json({
            status: 'error',
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

/**
 * Account limits endpoint - fetch quota/limits for all accounts × all models
 * Returns a table showing remaining quota and reset time for each combination
 * Use ?format=table for ASCII table output, default is JSON
 */
adminRouter.get('/account-limits', async (req, res) => {
    try {
        // The agy backend leaves the account pool alone.
        if (getBackend() === 'agy') {
            if (req.query.format === 'table') {
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                return res.send('The agy backend uses one account: see its quota with "acc agy status". Account limits apply to the Cloud Code backend.');
            }
            return res.json({
                backend: 'agy',
                timestamp: new Date().toLocaleString(),
                totalAccounts: 0,
                models: [],
                modelConfig: config.modelMapping || {},
                accounts: [],
                ...(req.query.includeHistory === 'true' ? { history: usageStats.getHistory() } : {})
            });
        }

        await ensureInitialized();
        const allAccounts = accountManager.getAllAccounts();
        const format = req.query.format || 'json';
        const includeHistory = req.query.includeHistory === 'true';

        // Fetch quotas for each account in parallel
        const results = await Promise.allSettled(
            allAccounts.map(async (account) => {
                // Skip invalid accounts (a saved ToS ban shows as banned, so the
                // dashboard offers Appeal, and Refresh to clear it once lifted)
                if (account.isInvalid) {
                    return {
                        email: account.email,
                        status: isBanned(account) ? 'banned' : 'invalid',
                        error: account.invalidReason,
                        models: {}
                    };
                }

                const r = await refreshAccountQuota(accountManager, account);
                if (r.status === 'ok') {
                    return {
                        email: account.email,
                        status: 'ok',
                        subscription: account.subscription,
                        models: r.quotas
                    };
                }
                return {
                    email: account.email,
                    status: r.status,
                    error: r.error,
                    subscription: account.subscription || { tier: 'unknown', projectId: null },
                    models: {}
                };
            })
        );

        // Process results
        const accountLimits = results.map((result, index) => {
            if (result.status === 'fulfilled') {
                return result.value;
            } else {
                return {
                    email: allAccounts[index].email,
                    status: 'error',
                    error: result.reason?.message || 'Unknown error',
                    models: {}
                };
            }
        });

        // Collect all unique model IDs
        const allModelIds = new Set();
        for (const account of accountLimits) {
            for (const modelId of Object.keys(account.models || {})) {
                allModelIds.add(modelId);
            }
        }

        const sortedModels = Array.from(allModelIds).sort();

        // Return ASCII table format
        if (format === 'table') {
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');

            // Build table
            const lines = [];
            const timestamp = new Date().toLocaleString();
            lines.push(`Account Limits (${timestamp})`);

            // Get account status info
            const status = accountManager.getStatus();
            lines.push(`Accounts: ${status.total} total, ${status.available} available, ${status.rateLimited} rate-limited, ${status.invalid} invalid`);
            lines.push('');

            // Table 1: Account status
            const accColWidth = 25;
            const statusColWidth = 15;
            const lastUsedColWidth = 25;
            const resetColWidth = 25;

            let accHeader = 'Account'.padEnd(accColWidth) + 'Status'.padEnd(statusColWidth) + 'Last Used'.padEnd(lastUsedColWidth) + 'Quota Reset';
            lines.push(accHeader);
            lines.push('─'.repeat(accColWidth + statusColWidth + lastUsedColWidth + resetColWidth));

            for (const acc of status.accounts) {
                const shortEmail = acc.email.split('@')[0].slice(0, 22);
                const lastUsed = acc.lastUsed ? new Date(acc.lastUsed).toLocaleString() : 'never';

                // Get status and error from accountLimits
                const accLimit = accountLimits.find(a => a.email === acc.email);
                let accStatus;
                if (acc.isInvalid) {
                    accStatus = 'invalid';
                } else if (accLimit?.status === 'error') {
                    accStatus = 'error';
                } else {
                    // Count exhausted models (0% or null remaining)
                    const models = accLimit?.models || {};
                    const modelCount = Object.keys(models).length;
                    const exhaustedCount = Object.values(models).filter(
                        q => q.remainingFraction === 0 || q.remainingFraction === null
                    ).length;

                    if (exhaustedCount === 0) {
                        accStatus = 'ok';
                    } else {
                        accStatus = `(${exhaustedCount}/${modelCount}) limited`;
                    }
                }

                // Get reset time from quota API
                const claudeModel = sortedModels.find(m => m.includes('claude'));
                const quota = claudeModel && accLimit?.models?.[claudeModel];
                const resetTime = quota?.resetTime
                    ? new Date(quota.resetTime).toLocaleString()
                    : '-';

                let row = shortEmail.padEnd(accColWidth) + accStatus.padEnd(statusColWidth) + lastUsed.padEnd(lastUsedColWidth) + resetTime;

                // Add error on next line if present
                if (accLimit?.error) {
                    lines.push(row);
                    lines.push('  └─ ' + accLimit.error);
                } else {
                    lines.push(row);
                }
            }
            lines.push('');

            // Calculate column widths - need more space for reset time info
            const modelColWidth = Math.max(28, ...sortedModels.map(m => m.length)) + 2;
            const accountColWidth = 30;

            // Header row
            let header = 'Model'.padEnd(modelColWidth);
            for (const acc of accountLimits) {
                const shortEmail = acc.email.split('@')[0].slice(0, 26);
                header += shortEmail.padEnd(accountColWidth);
            }
            lines.push(header);
            lines.push('─'.repeat(modelColWidth + accountLimits.length * accountColWidth));

            // Data rows
            for (const modelId of sortedModels) {
                let row = modelId.padEnd(modelColWidth);
                for (const acc of accountLimits) {
                    const quota = acc.models?.[modelId];
                    let cell;
                    if (acc.status !== 'ok' && acc.status !== 'rate-limited') {
                        cell = `[${acc.status}]`;
                    } else if (!quota) {
                        cell = '-';
                    } else if (quota.remainingFraction === 0 || quota.remainingFraction === null) {
                        // Show reset time for exhausted models
                        if (quota.resetTime) {
                            const resetMs = new Date(quota.resetTime).getTime() - Date.now();
                            if (resetMs > 0) {
                                cell = `0% (wait ${formatDuration(resetMs)})`;
                            } else {
                                cell = '0% (resetting...)';
                            }
                        } else {
                            cell = '0% (exhausted)';
                        }
                    } else {
                        const pct = Math.round(quota.remainingFraction * 100);
                        cell = `${pct}%`;
                    }
                    row += cell.padEnd(accountColWidth);
                }
                lines.push(row);
            }

            return res.send(lines.join('\n'));
        }

        // Get account metadata from AccountManager
        const accountStatus = accountManager.getStatus();
        const accountMetadataMap = new Map(
            accountStatus.accounts.map(a => [a.email, a])
        );

        // Build response data
        const responseData = {
            timestamp: new Date().toLocaleString(),
            totalAccounts: allAccounts.length,
            models: sortedModels,
            modelConfig: config.modelMapping || {},
            globalQuotaThreshold: config.globalQuotaThreshold || 0,
            accounts: accountLimits.map(acc => {
                // Merge quota data with account metadata
                const metadata = accountMetadataMap.get(acc.email) || {};
                return {
                    email: acc.email,
                    status: acc.status,
                    error: acc.error || null,
                    // Include metadata from AccountManager (WebUI needs these)
                    source: metadata.source || 'unknown',
                    enabled: metadata.enabled !== false,
                    projectId: metadata.projectId || null,
                    isInvalid: metadata.isInvalid || false,
                    invalidReason: metadata.invalidReason || null,
                    verifyUrl: metadata.verifyUrl || null,
                    lastUsed: metadata.lastUsed || null,
                    modelRateLimits: metadata.modelRateLimits || {},
                    // Quota threshold settings
                    quotaThreshold: metadata.quotaThreshold,
                    modelQuotaThresholds: metadata.modelQuotaThresholds || {},
                    // Subscription data (new)
                    subscription: acc.subscription || metadata.subscription || { tier: 'unknown', projectId: null },
                    // Quota limits
                    limits: Object.fromEntries(
                        sortedModels.map(modelId => {
                            const quota = acc.models?.[modelId];
                            if (!quota) {
                                return [modelId, null];
                            }
                            return [modelId, {
                                remaining: quota.remainingFraction !== null
                                    ? `${Math.round(quota.remainingFraction * 100)}%`
                                    : 'N/A',
                                remainingFraction: quota.remainingFraction,
                                resetTime: quota.resetTime || null
                            }];
                        })
                    )
                };
            })
        };

        // Optionally include usage history (for dashboard performance optimization)
        if (includeHistory) {
            responseData.history = usageStats.getHistory();
        }

        res.json(responseData);
    } catch (error) {
        res.status(500).json({
            status: 'error',
            error: error.message
        });
    }
});

/**
 * Account quotas for the WebUI dashboard (#390): the 5-hour and weekly window of
 * each quota group. Under /api, so the WebUI password and request guard protect
 * it, and the dashboard works whether or not an API key is set.
 */
adminRouter.get('/api/account-quotas', async (req, res) => {
    try {
        if (getBackend() === 'agy') {
            return res.json({ status: 'ok', backend: 'agy', fetchedAt: new Date().toISOString(), accounts: [] });
        }
        await ensureInitialized();
        res.json({ status: 'ok', ...(await accountQuotaReporter.getAccountQuotas({ refresh: req.query.refresh === 'true' })) });
    } catch (error: any) {
        logger.error('[WebUI] Error fetching account quotas:', error);
        res.status(500).json({ status: 'error', error: error.message });
    }
});

/**
 * Force token refresh endpoint
 */
adminRouter.post('/refresh-token', async (req, res) => {
    try {
        await ensureInitialized();
        // Clear all caches
        accountManager.clearTokenCache();
        accountManager.clearProjectCache();
        // Force refresh default token
        const token = await forceRefresh();
        res.json({
            status: 'ok',
            message: 'Token caches cleared and refreshed',
            tokenPrefix: token.substring(0, 10) + '...'
        });
    } catch (error) {
        res.status(500).json({
            status: 'error',
            error: error.message
        });
    }
});

export default adminRouter;
