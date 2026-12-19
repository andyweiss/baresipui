import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import type {
  BaresipEvent,
  TalktomeAccountMapping,
  TalktomeBridgeDevice,
  TalktomeBridgeGlobalPhase,
  TalktomeBridgeGlobalStatus,
  TalktomeBridgeServerPort,
  TalktomeBridgeStatus,
} from '~/types';
import { dtmfToGpio, gpioToDtmf } from '~/types';
import {
  BaresipCommandError,
  type BaresipConnection,
} from '../baresip-connection';
import { registerBaresipEventObserver } from '../baresip-parser';
import {
  getTalktomeBridgeConfigManager,
  normalizeAccountUri,
  type TalktomeBridgeConfigManager,
} from '../talktome-bridge-config';
import { stateManager } from '../state-manager';
import { TalktomeBridgeHttpClient, type BridgeAuthMode } from './http-client';
import { CtrlTcpTalktomeModuleController } from './module-controller';
import {
  TalktomeBridgeOrchestrator,
  type TalktomeTallyUpdate,
} from './orchestrator';
import type { BridgePort, JsonObject } from './types';
import {
  buildBridgeInventory,
  channelSelection,
  inputDeviceId,
  LEGACY_VIRTUAL_DEVICE_IDS,
  outputDeviceId,
  parseDeviceId,
} from './virtual-inventory';
import { withTalktomeAccountLifecycleLock } from './account-lifecycle-lock';
import { resolveBridgeClientVersion } from './version';

function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
import { persistAnnouncedBridgeId } from './bridge-identity';
import {
  DEFAULT_TALKTOME_TESTED_VERSION,
  isTalktomeServerNewerThanTested,
  resolveComparableTalktomeVersion,
  resolveTalktomeTestedVersion,
} from './version';

export interface TalktomeBridgeRuntimeOptions {
  connection: BaresipConnection;
  baseUrl: string;
  bridgeId: string;
  token: string;
  mediaAnnounceIp: string;
  configPath: string;
  bridgeName?: string;
  authMode?: string;
  commandTimeoutMs?: number;
  testedVersion?: string;
  /** Fallback when health/announce omit appVersion. */
  serverVersionOverride?: string;
}

export interface TalktomeBridgePublicServerConfig {
  bridgeId: string;
  revision: string;
  ports: TalktomeBridgeServerPort[];
  devices: TalktomeBridgeDevice[];
}

/**
 * Globally gated integration runtime. This class is only constructed by the
 * Nitro plugin after TALKTOME_BRIDGE_ENABLED has been checked.
 */
export class TalktomeBridgeRuntime {
  private readonly configManager: TalktomeBridgeConfigManager;
  private readonly authMode: BridgeAuthMode;
  private readonly commandTimeoutMs: number;
  private readonly testedVersion: string;
  private readonly serverVersionOverride?: string;
  private orchestrator?: TalktomeBridgeOrchestrator;
  private client?: TalktomeBridgeHttpClient;
  private module?: CtrlTcpTalktomeModuleController;
  private lifecycle: Promise<void> = Promise.resolve();
  private unregisterEventObserver?: () => void;
  private unregisterConnectionListener?: () => void;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryDelayMs = 5_000;
  private started = false;
  private stopped = false;
  private serverVersion?: string;
  private legacyWarning = '';
  private serverNewerThanTested = false;
  private loggedNewerServerWarning = false;
  /** True after one health probe for this connection (avoids announce-interval spam). */
  private healthVersionProbeDone = false;

  constructor(private readonly options: TalktomeBridgeRuntimeOptions) {
    validateOptions(options);
    this.authMode = options.authMode === 'api-key' ? 'api-key' : 'bearer';
    this.commandTimeoutMs = validateCommandTimeout(options.commandTimeoutMs);
    this.testedVersion = resolveTalktomeTestedVersion(
      options.testedVersion,
      (invalid, fallback) =>
        stateManager.addLog(
          'warn',
          'talktome-bridge',
          `Ignoring invalid TALKTOME_TESTED_VERSION "${invalid}"; using ${fallback}`,
        ),
    );
    this.serverVersionOverride = resolveComparableTalktomeVersion(
      options.serverVersionOverride,
    );
    this.configManager = getTalktomeBridgeConfigManager(options.configPath);
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    this.setGlobalStatus('starting', false);

    try {
      const config = await this.configManager.load();
      for (const [accountUri, mapping] of Object.entries(config.accounts)) {
        this.seedAccountStatus(accountUri, mapping);
      }

      this.unregisterEventObserver = registerBaresipEventObserver((event) => {
        void this.handleBaresipEvent(event).catch((error) => {
          this.reportError(error);
        });
      });
      this.unregisterConnectionListener =
        this.options.connection.onConnectionStatusChange((connected) => {
          void this.enqueueLifecycle(() =>
            connected ? this.handleConnected() : this.handleDisconnected(),
          );
        });

      await this.enqueueLifecycle(() =>
        this.options.connection.isConnected()
          ? this.handleConnected()
          : this.handleDisconnected(),
      );
    } catch (error) {
      this.setGlobalStatus('failed', false, errorMessage(error));
      this.reportError(error);
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.unregisterEventObserver?.();
    this.unregisterConnectionListener?.();
    this.unregisterEventObserver = undefined;
    this.unregisterConnectionListener = undefined;
    this.clearRetry();
    this.setGlobalStatus('stopping', false);
    await this.enqueueLifecycle(async () => {
      const orchestrator = this.orchestrator;
      this.orchestrator = undefined;
      this.client = undefined;
      await orchestrator?.stop();
    });
  }

  async refreshAccount(accountUri: string): Promise<void> {
    const uri = normalizeAccountUri(accountUri);
    await withTalktomeAccountLifecycleLock(uri, () =>
      this.refreshAccountLocked(uri),
    );
  }

  private async refreshAccountLocked(uri: string): Promise<void> {
    const mapping = this.configManager.getAccount(uri);
    if (mapping && !stateManager.getTalktomeBridgeStatus(uri)) {
      this.seedAccountStatus(uri, mapping);
    }

    const orchestrator = this.orchestrator;
    if (!orchestrator) {
      if (!mapping) stateManager.removeTalktomeBridgeStatus(uri);
      throw new Error('Talktome bridge runtime is not connected');
    }
    // The inventory changes with the exposed accounts: announce it again.
    await orchestrator.refreshAccounts();
    if (!mapping) stateManager.removeTalktomeBridgeStatus(uri);
    else if (!mapping.enabled) this.seedAccountStatus(uri, mapping);

    if (mapping?.enabled) {
      for (const call of stateManager.getCalls()) {
        if (call.localUri.toLowerCase().trim() === uri && call.state === 'Established') {
          await orchestrator.callEstablished(uri, call.callId);
        }
      }
    }
  }

  async refreshServerConfig(): Promise<TalktomeBridgePublicServerConfig | undefined> {
    return this.getPublicServerConfig();
  }

  /**
   * The ports talktome assigned to this bridge, resolved to the SIP account
   * whose device each uses, for the read-only overview in baresipui.
   */
  /**
   * The module's statistics of one exposed account (lanes, transmit and
   * receive counters, levels), for diagnostics. Uses the app's ctrl_tcp
   * connection: baresip accepts only one client.
   */
  async getModuleStats(key: string): Promise<JsonObject> {
    if (!this.module || !this.options.connection.isConnected()) {
      throw new Error('baresip is not connected');
    }
    return this.module.getStats(key);
  }

  getPublicServerConfig(): TalktomeBridgePublicServerConfig | undefined {
    const config = this.orchestrator?.getConfig();
    if (!config) return undefined;
    const accounts = this.configManager.getEnabledAccounts();
    const byKey = new Map(accounts.map(([uri, mapping]) => [mapping.key, uri]));
    const devices: TalktomeBridgeDevice[] = accounts.flatMap(([uri, mapping]) => [
      { id: inputDeviceId(mapping.key), name: `${mapping.label} (SIP → Talktome)`, direction: 'input' as const, accountUri: uri },
      { id: outputDeviceId(mapping.key), name: `${mapping.label} (Talktome → SIP)`, direction: 'output' as const, accountUri: uri },
    ]);
    return {
      bridgeId: config.bridgeId,
      revision: config.revision,
      ports: config.ports.map((port) => publicPort(port, byKey)),
      devices,
    };
  }

  private async handleConnected(): Promise<void> {
    if (this.stopped || !this.options.connection.isConnected()) return;
    this.setGlobalStatus('starting', false);

    const previous = this.orchestrator;
    this.orchestrator = undefined;
    if (previous) await previous.stop();

    try {
      await this.refreshCallInventory();
      await this.loadModule();
      if (!this.options.connection.isConnected()) {
        throw new Error('Baresip disconnected while loading the bridge module');
      }

      const client = new TalktomeBridgeHttpClient({
        baseUrl: this.options.baseUrl,
        token: this.options.token,
        authMode: this.authMode,
        // The announced token is scoped to this bridge and is authorized to
        // update its own endpoint configuration.
        adoptAnnouncedBridgeToken: true,
      });
      const module = this.module = new CtrlTcpTalktomeModuleController({
        execute: (command, params) =>
          this.options.connection.executeCommand(command, params, {
            timeoutMs: this.commandTimeoutMs,
          }),
      });
      const clientVersion = resolveBridgeClientVersion(process.env, readTextFile);
      const orchestrator = new TalktomeBridgeOrchestrator({
        bridgeId: this.options.bridgeId,
        api: client,
        module,
        accounts: this.configManager,
        buildAnnouncement: () => ({
          bridgeId: this.options.bridgeId,
          name: this.options.bridgeName || 'baresipui',
          platform: `baresipui-${process.platform}`,
          ...(clientVersion ? { clientVersion } : {}),
          inventory: buildBridgeInventory(
            this.options.mediaAnnounceIp,
            this.configManager.getEnabledAccounts(),
          ),
        }),
        callbacks: {
          onStatus: (status) => this.handleOrchestratorStatus(status),
          onTally: (update) => this.handleTally(update),
          onAnnouncement: (announcement) => {
            const announcedId =
              typeof announcement.bridge?.id === 'string' ? announcement.bridge.id.trim() : '';
            if (announcedId) {
              void persistAnnouncedBridgeId({
                configPath: this.options.configPath,
                bridgeId: announcedId,
              }).catch((error) => this.reportError(error));
            }
            if (announcement.appVersion) {
              void this.refreshServerVersion(client, announcement.appVersion);
            }
          },
          onConfig: (config) => this.warnLegacyDevices(config.ports),
          onServerReachable: (reachable, error) => {
            if (!this.orchestrator) return;
            this.setGlobalStatus(reachable ? 'connected' : 'degraded', reachable, error);
          },
          onError: (error, accountUri) => this.reportError(error, accountUri),
        },
      });

      const announcement = await orchestrator.initialize();
      this.client = client;
      this.orchestrator = orchestrator;
      this.warnLegacyDevices(orchestrator.getConfig()?.ports ?? []);
      await this.refreshServerVersion(client, announcement.appVersion);

      for (const call of stateManager.getCalls()) {
        if (call.state === 'Established') {
          await withTalktomeAccountLifecycleLock(call.localUri, async () => {
            if (this.orchestrator !== orchestrator) return;
            await orchestrator.callEstablished(call.localUri, call.callId);
          });
        }
      }
      this.clearRetry();
      this.retryDelayMs = 5_000;
      this.setGlobalStatus('connected', true);
    } catch (error) {
      this.client = undefined;
      if (this.options.connection.isConnected()) {
        this.setGlobalStatus('failed', false, errorMessage(error));
      } else {
        this.setGlobalStatus('waiting-baresip', false, errorMessage(error));
      }
      this.reportError(error);
      if (this.options.connection.isConnected()) this.scheduleRetry();
    }
  }

  private async handleDisconnected(): Promise<void> {
    if (this.stopped) return;
    this.clearRetry();
    this.retryDelayMs = 5_000;
    this.serverVersion = undefined;
    this.serverNewerThanTested = false;
    this.loggedNewerServerWarning = false;
    this.healthVersionProbeDone = false;
    this.setGlobalStatus('waiting-baresip', false);
    const orchestrator = this.orchestrator;
    this.orchestrator = undefined;
    this.client = undefined;
    await orchestrator?.stop();
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.stopped) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(60_000, this.retryDelayMs * 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.enqueueLifecycle(() => this.handleConnected());
    }, delay);
    this.retryTimer.unref?.();
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private async loadModule(): Promise<void> {
    try {
      const response = await this.options.connection.executeCommand(
        'insmod',
        'mediasoup_bridge.so',
        { timeoutMs: this.commandTimeoutMs },
      );
      const responseText =
        typeof response.data === 'string' ? response.data.trim() : '';
      if (
        responseText &&
        (/\bERROR\b/.test(responseText) ||
          /(?:^|\n)\s*failed\b/i.test(responseText))
      ) {
        if (/\b(already|exists|loaded)\b/i.test(responseText)) return;
        throw new BaresipCommandError(
          `Baresip insmod failed: ${responseText.slice(0, 500)}`,
          response,
        );
      }
    } catch (error) {
      const responseText =
        error instanceof BaresipCommandError
          ? String(error.response?.data || error.message)
          : errorMessage(error);
      if (!/\b(already|exists|loaded)\b/i.test(responseText)) throw error;
    }
  }

  private async refreshCallInventory(): Promise<void> {
    stateManager.clearCalls();
    stateManager.setAllCallStatus('Idle');
    const response = await this.options.connection.executeCommand(
      'listcalls',
      undefined,
      { timeoutMs: this.commandTimeoutMs },
    );
    const responseText =
      typeof response.data === 'string' ? response.data.trim() : '';
    if (
      /\bERROR\b/.test(responseText) ||
      /(?:^|\n)\s*(?:failed|invalid)\b/i.test(responseText) ||
      !/\b(?:active calls?|no active calls?|no calls)\b/i.test(responseText)
    ) {
      throw new BaresipCommandError(
        `Baresip listcalls inventory failed: ${responseText.slice(0, 500)}`,
        response,
      );
    }
  }

  private async handleBaresipEvent(event: BaresipEvent): Promise<void> {
    if (this.stopped) return;
    const eventType = event.type || '';
    const rawAccountUri =
      event.accountaor || event.localuri || event.local_uri;
    if (
      (eventType === 'CALL_ESTABLISHED' || eventType === 'CALL_RTPESTAB') &&
      rawAccountUri &&
      event.id
    ) {
      await withTalktomeAccountLifecycleLock(rawAccountUri, async () => {
        const orchestrator = this.orchestrator;
        if (orchestrator) {
          await orchestrator.callEstablished(rawAccountUri, event.id!);
        }
      });
      return;
    }
    if (
      (eventType === 'CALL_CLOSED' ||
        eventType === 'CALL_END' ||
        eventType === 'CALL_TERMINATE') &&
      rawAccountUri
    ) {
      await withTalktomeAccountLifecycleLock(rawAccountUri, async () => {
        const orchestrator = this.orchestrator;
        if (!orchestrator) return;
        if (event.id) await orchestrator.callEnded(rawAccountUri, event.id);
        else await orchestrator.allCallsEnded(rawAccountUri);
      });
      return;
    }
    const orchestrator = this.orchestrator;
    if (!orchestrator) return;
    if (
      (eventType === 'CALL_DTMF_START' || eventType === 'CALL_DTMF') &&
      rawAccountUri &&
      event.param &&
      event.id
    ) {
      // GPIO rules of the account decide which talktome port a GPI keys.
      const gpio = dtmfToGpio(event.param.trim());
      if (gpio) {
        await orchestrator.gpioInput(rawAccountUri, event.id, gpio.gpioIndex, gpio.state);
      }
      return;
    }

    const telemetry = parseModuleTelemetry(event);
    if (!telemetry) return;
    const key = stringValue(telemetry.payload.key);
    const lane = stringValue(telemetry.payload.lane);
    if (!key) return;
    switch (telemetry.name) {
      case 'MS_TX_ACTIVE': {
        const dbfs = Number(telemetry.payload.dbfs);
        if (lane && Number.isFinite(dbfs)) await orchestrator.updateTxLevel(key, lane, dbfs);
        break;
      }
      case 'MS_TX_VAD':
        if (lane && typeof telemetry.payload.active === 'boolean') {
          await orchestrator.updateVad(key, lane, telemetry.payload.active);
        }
        break;
      case 'MS_RX_LEVEL': {
        const sourceId = stringValue(telemetry.payload.producerId);
        if (lane && sourceId && typeof telemetry.payload.active === 'boolean') {
          await orchestrator.setReceiveActivity(
            key,
            lane,
            sourceId,
            telemetry.payload.active,
            Number(telemetry.payload.dbfs),
          );
        }
        break;
      }
      case 'MS_RX_ACTIVE':
        if (lane && typeof telemetry.payload.active === 'boolean') {
          await orchestrator.setLaneReceiveActivity(key, lane, telemetry.payload.active);
        }
        break;
      case 'MS_CTX_ERROR':
        await orchestrator.reportModuleError(
          key,
          stringValue(telemetry.payload.reason) || 'unknown module error',
        );
        break;
      default:
        break;
    }
  }

  /** Ports still on the single virtual device of older baresipui releases. */
  private warnLegacyDevices(ports: BridgePort[]): void {
    const legacy = ports.filter((port) =>
      LEGACY_VIRTUAL_DEVICE_IDS.has(port.input?.deviceId ?? '') ||
      (port.kind === 'user' && LEGACY_VIRTUAL_DEVICE_IDS.has(port.output?.deviceId ?? '')));
    const signature = legacy.map((port) => port.id).sort().join(',');
    if (!signature || signature === this.legacyWarning) return;
    this.legacyWarning = signature;
    stateManager.addLog(
      'warn',
      'talktome-bridge',
      `talktome ports ${signature} still use the old "Baresip SIP" device; ` +
        'select the SIP account device and channel in talktome Admin → Users/Feeds → Bridge',
    );
  }

  private async handleTally(update: TalktomeTallyUpdate): Promise<void> {
    stateManager.updateGpioOut(update.accountUri, update.gpo, update.active);
    if (!update.callIds.length || !this.options.connection.isConnected()) return;

    // The bridge's own call ids, not the shared call list: two legs of a
    // call routed back into this baresip share one SIP Call-ID there.
    const digit = gpioToDtmf(update.gpo, update.active);
    for (const callId of update.callIds) {
      try {
        await this.options.connection.executeCommandSequence(
          [
            { command: 'callfind', params: callId },
            { command: digit },
          ],
          { timeoutMs: this.commandTimeoutMs },
        );
      } catch (error) {
        this.reportError(error, update.accountUri);
      }
    }
  }

  private seedAccountStatus(
    accountUri: string,
    mapping: TalktomeAccountMapping,
  ): void {
    const status: TalktomeBridgeStatus = {
      accountUri,
      key: mapping.key,
      phase: mapping.enabled ? 'idle' : 'disabled',
      activeCallIds: [],
      ports: [],
      consumerCount: 0,
      pttLive: false,
      pttLocked: false,
      eventTransport: 'disconnected',
      updatedAt: Date.now(),
    };
    stateManager.setTalktomeBridgeStatus(status);
  }

  private handleOrchestratorStatus(status: TalktomeBridgeStatus): void {
    stateManager.setTalktomeBridgeStatus(status);
    const global = stateManager.getTalktomeBridgeGlobalStatus();
    if (
      global.phase === 'degraded' &&
      global.serverReachable &&
      !stateManager
        .getTalktomeBridgeStatuses()
        .some((candidate) =>
          candidate.phase === 'degraded' || candidate.phase === 'failed',
        )
    ) {
      this.setGlobalStatus('connected', true);
    }
  }

  private setGlobalStatus(
    phase: TalktomeBridgeGlobalPhase,
    serverReachable: boolean,
    lastError?: string,
  ): void {
    const status: TalktomeBridgeGlobalStatus = {
      enabled: true,
      phase,
      bridgeId: this.options.bridgeId,
      baresipConnected: this.options.connection.isConnected(),
      serverReachable,
      testedVersion: this.testedVersion,
      ...(this.serverVersion ? { serverVersion: this.serverVersion } : {}),
      ...(this.serverNewerThanTested ? { serverNewerThanTested: true } : {}),
      ...(lastError ? { lastError } : {}),
      updatedAt: Date.now(),
    };
    stateManager.setTalktomeBridgeGlobalStatus(status);
  }

  private async refreshServerVersion(
    client: TalktomeBridgeHttpClient,
    announcedVersion?: string,
  ): Promise<void> {
    let next = resolveComparableTalktomeVersion(announcedVersion);
    if (!next && !this.healthVersionProbeDone) {
      this.healthVersionProbeDone = true;
      try {
        const health = await client.getHealth();
        next = resolveComparableTalktomeVersion(health.appVersion);
      } catch {
        // Health is best-effort; keep any previously observed version.
      }
    }
    if (!next) next = this.serverVersionOverride;
    if (!next || next === this.serverVersion) return;

    this.serverVersion = next;
    this.serverNewerThanTested = isTalktomeServerNewerThanTested(
      next,
      this.testedVersion,
    );
    if (this.serverNewerThanTested && !this.loggedNewerServerWarning) {
      this.loggedNewerServerWarning = true;
      stateManager.addLog(
        'warn',
        'talktome-bridge',
        `TalkToMe server version ${next} is newer than tested version ${this.testedVersion}; bridge behavior may differ`,
      );
    }
    const current = stateManager.getTalktomeBridgeGlobalStatus();
    this.setGlobalStatus(
      current.phase === 'disabled' ? 'starting' : current.phase,
      current.serverReachable,
      current.lastError,
    );
  }

  private reportError(error: unknown, accountUri?: string): void {
    const message = errorMessage(error);
    stateManager.addLog('error', 'talktome-bridge', message, accountUri);
    if (this.options.connection.isConnected()) {
      const current = stateManager.getTalktomeBridgeGlobalStatus();
      if (current.phase === 'connected') {
        this.setGlobalStatus('degraded', current.serverReachable, message);
      }
    }
  }

  private enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
    const result = this.lifecycle.then(operation, operation);
    this.lifecycle = result.catch((error) => {
      this.reportError(error);
    });
    return result;
  }
}

let runtime: TalktomeBridgeRuntime | undefined;

export function setTalktomeBridgeRuntime(
  value: TalktomeBridgeRuntime | undefined,
): void {
  runtime = value;
}

export function getTalktomeBridgeRuntime(): TalktomeBridgeRuntime | undefined {
  return runtime;
}

function validateOptions(options: TalktomeBridgeRuntimeOptions): void {
  const required: Array<[string, string]> = [
    ['TALKTOME_BASE_URL', options.baseUrl],
    ['TALKTOME_BRIDGE_TOKEN', options.token],
    ['TALKTOME_MEDIA_ANNOUNCE_IP', options.mediaAnnounceIp],
  ];
  const missing = required
    .filter(([, value]) => !value?.trim())
    .map(([name]) => name);
  if (missing.length) {
    throw new Error(`Missing required talktome environment: ${missing.join(', ')}`);
  }
  if (!options.bridgeId?.trim()) {
    throw new Error('Talktome bridgeId is required (set TALKTOME_BRIDGE_ID or persist an identity)');
  }
  if (isIP(options.mediaAnnounceIp.trim()) === 0) {
    throw new Error('TALKTOME_MEDIA_ANNOUNCE_IP must be an IPv4 or IPv6 address');
  }
  if (options.authMode && !['bearer', 'api-key'].includes(options.authMode)) {
    throw new Error('TALKTOME_BRIDGE_AUTH_MODE must be bearer or api-key');
  }
}

function validateCommandTimeout(value: number | undefined): number {
  const timeout = value ?? 5_000;
  if (!Number.isSafeInteger(timeout) || timeout < 100 || timeout > 120_000) {
    throw new Error('Talktome command timeout must be between 100 and 120000 ms');
  }
  return timeout;
}

function publicPort(port: BridgePort, accountsByKey: Map<string, string>): TalktomeBridgeServerPort {
  const inputDevice = parseDeviceId(port.input?.deviceId);
  const outputDevice = port.kind === 'user' ? parseDeviceId(port.output?.deviceId) : undefined;
  const key = inputDevice?.key ?? outputDevice?.key;
  const accountUri = key ? accountsByKey.get(key) ?? null : null;
  const issues: string[] = [];
  if (LEGACY_VIRTUAL_DEVICE_IDS.has(port.input?.deviceId ?? '') ||
      (port.kind === 'user' && LEGACY_VIRTUAL_DEVICE_IDS.has(port.output?.deviceId ?? ''))) {
    issues.push('Uses the old "Baresip SIP" device: select a SIP account device in talktome Admin');
  } else if (key && !accountUri) {
    issues.push('Uses a SIP account that is not exposed to talktome');
  }
  if (inputDevice && outputDevice && inputDevice.key !== outputDevice.key) {
    issues.push('Input and output must use the same SIP account');
  }
  for (const [label, selection] of [['Input', port.input], ['Output', port.kind === 'user' ? port.output : null]] as const) {
    try {
      if (parseDeviceId(selection?.deviceId)) channelSelection(selection);
    } catch (error) {
      issues.push(`${label}: ${errorMessage(error)}`);
    }
  }
  return {
    id: port.id,
    kind: port.kind,
    userId: port.kind === 'user' ? port.userId : null,
    feedId: port.kind === 'feed' ? port.feedId : null,
    label: port.label,
    enabled: port.enabled,
    input: port.input ? { ...port.input } : null,
    output: port.kind === 'user' && port.output ? { ...port.output } : null,
    accountUri,
    trigger: port.kind === 'user'
      ? {
          mode: port.trigger.mode,
          targets: Array.isArray(port.trigger.targets)
            ? port.trigger.targets.map(({ type, id }) => ({ type, id }))
            : port.trigger.target ? [{ ...port.trigger.target }] : [],
          thresholdDb: port.trigger.thresholdDb,
        }
      : null,
    triggerTargets: port.kind === 'user' ? port.triggerTargets.map((target) => ({ ...target })) : [],
    ...(port.audioLevels ? { audioLevels: JSON.parse(JSON.stringify(port.audioLevels)) } : {}),
    testToneHz: Number(port.testToneHz) || 0,
    issues,
  };
}

function parseModuleTelemetry(
  event: BaresipEvent,
): { name: string; payload: JsonObject } | undefined {
  if (event.type !== 'MODULE' || typeof event.param !== 'string') return undefined;
  const firstComma = event.param.indexOf(',');
  const secondComma =
    firstComma < 0 ? -1 : event.param.indexOf(',', firstComma + 1);
  if (firstComma < 0 || secondComma < 0) return undefined;
  if (event.param.slice(0, firstComma).trim() !== 'mediasoup_bridge') {
    return undefined;
  }
  const name = event.param.slice(firstComma + 1, secondComma).trim();
  try {
    const payload = JSON.parse(event.param.slice(secondComma + 1)) as unknown;
    if (!isRecord(payload)) return undefined;
    return { name, payload: payload as JsonObject };
  } catch {
    return undefined;
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
