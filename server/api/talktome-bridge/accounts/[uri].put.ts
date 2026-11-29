import type {
  TalktomeAccountMapping,
  TalktomeAccountMappingInput,
} from '~/types';
import { withAccountAudioTransaction } from '../../../services/accounts-file';
import {
  getTalktomeBridgeConfigManager,
  normalizeAccountUri,
  TalktomeConfigValidationError,
  validateTalktomeBridgeConfig,
} from '../../../services/talktome-bridge-config';
import { readTalktomeBridgeEnvironment } from '../../../services/talktome/env';
import { getTalktomeBridgeRuntime } from '../../../services/talktome/runtime';
import { withTalktomeAccountLifecycleLock } from '../../../services/talktome/account-lifecycle-lock';
import { withTalktomeMappingJournal } from '../../../services/talktome/transaction-journal';
import { stateManager } from '../../../services/state-manager';
import { applyLiveAccountAudio } from '../../../services/talktome/live-account';

export default defineEventHandler(async (event) => {
  const environment = readTalktomeBridgeEnvironment();
  if (!environment.enabled) {
    throw createError({ statusCode: 404, message: 'Talktome bridge is disabled' });
  }

  let accountUri: string;
  try {
    accountUri = normalizeAccountUri(
      decodeURIComponent(getRouterParam(event, 'uri') || ''),
    );
  } catch (error) {
    throw createError({
      statusCode: 400,
      message: error instanceof Error ? error.message : 'Invalid account URI',
    });
  }

  const body = await readBody(event);
  if (!isRecord(body)) {
    throw createError({ statusCode: 400, message: 'Mapping body must be an object' });
  }

  const manager = getTalktomeBridgeConfigManager(
    environment.configPath,
  );
  await manager.load();

  let mapping!: TalktomeAccountMapping;
  let requiresRestart = false;
  let liveAccountError: string | undefined;
  await withTalktomeAccountLifecycleLock(accountUri, async () => {
    await withTalktomeMappingJournal(
      manager,
      environment.accountsConfigPath,
      async (journal) => {
        await withAccountAudioTransaction(
          environment.accountsConfigPath,
          async (transaction) => {
            const account = transaction.getAccountAudioDevices(accountUri);
            if (!account) {
              throw createError({ statusCode: 404, message: 'SIP account not found' });
            }
            const currentMapping = manager.getAccount(accountUri);
            const previousAudioSource =
              currentMapping?.previousAudioSource ??
              capturePreviousDevice(
                account.audioSource,
                environment.defaultAudioSource,
              );
            const previousAudioPlayer =
              currentMapping?.previousAudioPlayer ??
              capturePreviousDevice(
                account.audioPlayer,
                environment.defaultAudioPlayer,
              );

            try {
              const currentConfig = manager.getConfig();
              mapping = validateTalktomeBridgeConfig({
                version: 2,
                accounts: {
                  ...currentConfig.accounts,
                  [accountUri]: {
                    ...body,
                    previousAudioSource,
                    previousAudioPlayer,
                  },
                },
              }).accounts[accountUri];
            } catch (error) {
              if (error instanceof TalktomeConfigValidationError) {
                throw createError({
                  statusCode: 400,
                  message: 'Invalid talktome account mapping',
                  data: { issues: error.issues },
                });
              }
              throw error;
            }

            const nextSource = mapping.enabled
              ? `mediasoup,${mapping.key}`
              : previousAudioSource || environment.defaultAudioSource;
            const nextPlayer = mapping.enabled
              ? `mediasoup,${mapping.key}`
              : previousAudioPlayer || environment.defaultAudioPlayer;
            requiresRestart =
              account.audioSource !== nextSource ||
              account.audioPlayer !== nextPlayer;
            // GPIO rules, label and mix apply live; a new key or exposure
            // needs the account's calls ended.
            const mappingRestart =
              Boolean(currentMapping?.enabled || mapping.enabled) &&
              (currentMapping?.enabled !== mapping.enabled || currentMapping?.key !== mapping.key);
            assertNoActiveCallConflict(
              accountUri,
              requiresRestart || mappingRestart,
            );

            transaction.setAccountAudioDevices(accountUri, {
              audioSource: nextSource || null,
              audioPlayer: nextPlayer || null,
            });
            assertNoActiveCallConflict(
              accountUri,
              requiresRestart || mappingRestart,
            );
            await journal.prepare({
              operation: 'put',
              accountUri,
              previousMapping: currentMapping ?? null,
              expectedMapping: mapping,
              previousAudio: {
                audioSource: account.audioSource,
                audioPlayer: account.audioPlayer,
                audioSourcePresent: account.audioSourcePresent,
                audioPlayerPresent: account.audioPlayerPresent,
              },
              expectedAudio: {
                audioSource: nextSource,
                audioPlayer: nextPlayer,
                audioSourcePresent: Boolean(nextSource),
                audioPlayerPresent: Boolean(nextPlayer),
              },
            });
            await transaction.commit();
            assertNoActiveCallConflict(
              accountUri,
              requiresRestart || mappingRestart,
            );
            await manager.setAccount(
              accountUri,
              mapping as TalktomeAccountMappingInput,
            );
          },
        );
      },
    );
    // New audio devices take effect in the running baresip without a
    // restart. Still under the lock, and only while no call has arrived
    // since the check above: re-creating the UA would end it.
    if (requiresRestart && !accountHasActiveCall(accountUri)) {
      liveAccountError = await applyLiveAccountAudio(environment.accountsConfigPath, accountUri);
      if (!liveAccountError) requiresRestart = false;
    }
  });

  let runtimeError: string | undefined;
  const runtime = getTalktomeBridgeRuntime();
  if (!runtime) {
    runtimeError = 'Talktome bridge runtime is not initialized';
  } else {
    try {
      await runtime.refreshAccount(accountUri);
    } catch (error) {
      runtimeError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    success: true,
    accountUri,
    mapping: manager.getAccount(accountUri),
    requiresRestart,
    ...(liveAccountError ? { liveAccountError } : {}),
    runtimeRefreshed: !runtimeError,
    ...(runtimeError ? { runtimeError } : {}),
  };
});

function accountHasActiveCall(accountUri: string): boolean {
  return stateManager.getCallsByAccount(accountUri).some((call) => call.state !== 'Closing') ||
    Boolean(stateManager.getTalktomeBridgeStatus(accountUri)?.activeCallIds.length);
}

function assertNoActiveCallConflict(
  accountUri: string,
  disruptive: boolean,
): void {
  if (
    disruptive &&
    (stateManager
      .getCallsByAccount(accountUri)
      .some((call) => call.state !== 'Closing') ||
      Boolean(
        stateManager.getTalktomeBridgeStatus(accountUri)?.activeCallIds.length,
      ))
  ) {
    throw createError({
      statusCode: 409,
      message:
        'Exposing an account or changing its key needs the account to have no active calls',
    });
  }
}

function capturePreviousDevice(value: string, fallback: string): string {
  return value.startsWith('mediasoup,') ? fallback : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
