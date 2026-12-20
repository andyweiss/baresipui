import { getTalktomeBridgeConfigManager, normalizeAccountUri } from '../../services/talktome-bridge-config';
import { readTalktomeBridgeEnvironment } from '../../services/talktome/env';
import { getTalktomeBridgeRuntime } from '../../services/talktome/runtime';

/**
 * Module statistics of an exposed account, for troubleshooting:
 * GET /api/talktome-bridge/stats?account=<sip uri>
 * Only open contexts (accounts with a call) have statistics.
 */
export default defineEventHandler(async (event) => {
  const environment = readTalktomeBridgeEnvironment();
  if (!environment.enabled) {
    throw createError({ statusCode: 404, message: 'Talktome bridge is disabled' });
  }
  const account = getQuery(event).account;
  if (typeof account !== 'string' || !account) {
    throw createError({ statusCode: 400, message: 'account is required' });
  }
  const manager = getTalktomeBridgeConfigManager(environment.configPath);
  await manager.load();
  let mapping;
  try {
    mapping = manager.getAccount(normalizeAccountUri(account));
  } catch (error) {
    throw createError({ statusCode: 400, message: error instanceof Error ? error.message : 'Invalid account' });
  }
  if (!mapping?.enabled) {
    throw createError({ statusCode: 404, message: 'Account is not exposed to Talktome' });
  }
  const runtime = getTalktomeBridgeRuntime();
  if (!runtime) throw createError({ statusCode: 503, message: 'Talktome bridge runtime is not initialized' });
  try {
    return await runtime.getModuleStats(mapping.key);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw createError({
      statusCode: /context-not-found/.test(message) ? 404 : 502,
      message: /context-not-found/.test(message) ? 'No call on this account' : message,
    });
  }
});
