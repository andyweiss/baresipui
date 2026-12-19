import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  normalizeAccountUri,
  type TalktomeAccountMapping,
  type TalktomeGpioInputRule,
} from '../talktome-bridge-config';
import type {
  TalktomeBridgePhase,
  TalktomeBridgePortStatus,
  TalktomeBridgeStatus,
  TalktomePttMode,
  TalktomeTarget,
} from '~/types';
import { sameTalktomeTarget } from '~/types';
import { BridgeEventSubscriber } from './event-stream';
import { channelSelection, parseDeviceId } from './virtual-inventory';
import type {
  AccountMappingProvider,
  BridgeActiveProducer,
  BridgeAnnounceRequest,
  BridgeAnnounceResponse,
  BridgeApi,
  BridgeConsumer,
  BridgeControlEvent,
  BridgeIncomingTalkEntry,
  BridgeIncomingTalkStatePayload,
  BridgePanelCommandPayload,
  BridgePanelReport,
  BridgePort,
  BridgePortReport,
  BridgeProducerEventPayload,
  BridgeRuntimeConfig,
  BridgeTalkCommandPayload,
  BridgeTargetAudioCommandPayload,
  BridgeTriggerConfig,
  JsonObject,
} from './types';
import type { TalktomeModuleController } from './module-controller';
import {
  applyTargetAudioCommand,
  emptyPanelSettings,
  normalizePanelSettings,
  normalizeTargetAudioState,
  portLevelGain,
  sourceGain,
  sourceIdentityFromProducer,
  stateMap,
  targetAudioKey,
  type PanelSettings,
  type SourceIdentity,
  type TargetAudioState,
} from './target-audio';

export type { TalktomeBridgePhase, TalktomeBridgeStatus } from '~/types';

export interface TalktomeTallyUpdate {
  accountUri: string;
  /** Calls of the account as the bridge saw them in baresip events. */
  callIds: string[];
  portId: string;
  gpo: number;
  active: boolean;
}

export interface TalktomeBridgeOrchestratorCallbacks {
  onStatus?: (status: TalktomeBridgeStatus) => void | Promise<void>;
  onTally?: (update: TalktomeTallyUpdate) => void | Promise<void>;
  onAnnouncement?: (announcement: BridgeAnnounceResponse) => void | Promise<void>;
  /** Every new talktome config revision, after it was applied. */
  onConfig?: (config: BridgeRuntimeConfig) => void;
  /** Reachability of the talktome control API changed. */
  onServerReachable?: (reachable: boolean, error?: string) => void;
  onError?: (error: unknown, accountUri?: string) => void;
}

export interface TalktomeBridgeOrchestratorOptions {
  bridgeId: string;
  api: BridgeApi;
  module: TalktomeModuleController;
  accounts: AccountMappingProvider;
  /** Announce payload; rebuilt on every announce so the inventory follows the accounts. */
  buildAnnouncement: () => BridgeAnnounceRequest;
  /** talktome pushes no config changes; the official client polls every 2 s. */
  configPollIntervalMs?: number;
  /** POST /status cadence; talktome marks a bridge stale after 15 s without it. */
  statusIntervalMs?: number;
  heartbeatIntervalMs?: number;
  /** Release delay of the audio-level trigger, between words. */
  vadHoldMs?: number;
  eventPollIntervalMs?: number;
  eventReconcileIntervalMs?: number;
  eventIdleTimeoutMs?: number;
  callbacks?: TalktomeBridgeOrchestratorCallbacks;
}

/** Who wants a port to talk, and to whom. */
type TalkSelection =
  | { kind: 'group' }
  | { kind: 'reply' }
  | { kind: 'targets'; targets: TalktomeTarget[] };

interface ConsumerBinding {
  producerId: string;
  sourceId: string;
  consumerId: string;
  source: SourceIdentity;
  /** Gain last applied to the module source; undefined until the first set. */
  gain?: number;
  levelDb?: number;
}

interface PortRuntime {
  account: AccountRuntime;
  portId: string;
  port: BridgePort;
  input: [number, number] | null;
  output: [number, number] | null;
  phase: TalktomeBridgePhase;
  queue: Promise<void>;
  generation: number;
  laneOpen: boolean;
  sessionId?: string;
  producerId?: string;
  consumers: Map<string, ConsumerBinding>;
  subscriber?: BridgeEventSubscriber;
  eventTransport: 'sse' | 'poll' | 'disconnected';
  heartbeatTimer?: ReturnType<typeof setInterval>;
  vadTimer?: ReturnType<typeof setTimeout>;
  pttSafetyRetryTimer?: ReturnType<typeof setTimeout>;
  pttSafetyRetryDelayMs: number;
  /** Momentary talk sources: `auto`, `vad`, `api:<key>`, `panel`, `gpio:<n>:<call>`. */
  talk: Map<string, TalkSelection>;
  /** Latched talk: `api`, `panel`, `gpio:<n>`. */
  locks: Map<string, TalkSelection>;
  /** GPIO tap-to-lock press start, by `gpio:<n>:<call>`. */
  tapStarts: Map<string, number>;
  pttLive: boolean;
  pttOffPending: boolean;
  reportedLock: boolean;
  reportedTargets: string;
  incomingTalkActive: boolean;
  moduleReceiveActive: boolean;
  receiveActiveProducers: Set<string>;
  activeTally: boolean;
  replyTarget?: TalktomeTarget;
  panelSettings: PanelSettings;
  targetAudioStates: Map<string, TargetAudioState>;
  txGain?: number;
  toneHz?: number;
  /** Threshold the module's audio-level trigger runs with; null = off. */
  vadThreshold?: number | null;
  /** The module reports trigger crossings itself (MS_TX_VAD). */
  moduleVad: boolean;
  /** Transmit pre-roll the module runs with, in ms. */
  prerollMs?: number;
  inputLevelDb?: number;
  lifecycleEvents: Array<{ event: string; detail?: string }>;
  lastError?: string;
  warning?: string;
}

interface AccountRuntime {
  accountUri: string;
  key: string;
  calls: Set<string>;
  contextOpen: boolean;
  /** Key of the open module context; a renamed key needs a new context. */
  contextKey?: string;
  queue: Promise<void>;
  ports: Map<string, PortRuntime>;
  /** Config problems of ports on this account that could not start. */
  portIssues: Map<string, string>;
  retryTimer?: ReturnType<typeof setTimeout>;
  retryDelayMs: number;
  /** GPIO output rules last applied; a change re-sends the current tally. */
  tallyRules?: string;
  lastError?: string;
  updatedAt: number;
}

const DEFAULT_CONFIG_POLL_MS = 2_000;
const DEFAULT_STATUS_INTERVAL_MS = 3_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_VAD_HOLD_MS = 300;
const TAP_TO_LOCK_MS = 400;
/** Talk stays open this much longer than the pre-roll after the level drops. */
const PREROLL_HOLD_MARGIN_MS = 150;
/** Lanes per module context (MS_MAX_LANES in mediasoup_bridge.h). */
const MAX_PORTS_PER_ACCOUNT = 8;
const INITIAL_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;
const INITIAL_PTT_SAFETY_RETRY_MS = 500;
const MAX_PTT_SAFETY_RETRY_MS = 10_000;

/**
 * Port-based control plane. talktome Admin decides which user or feed uses
 * which channel of which SIP account (the announced devices), its trigger
 * mode, talk targets, levels and test tone; this class follows that config
 * and never writes it back. Per SIP account it opens one module context
 * while calls are up, and per talktome port one lane with its own session,
 * producer and consumers.
 */
export class TalktomeBridgeOrchestrator {
  private readonly accounts = new Map<string, AccountRuntime>();
  private readonly configPollIntervalMs: number;
  private readonly statusIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly vadHoldMs: number;
  private config?: BridgeRuntimeConfig;
  private pollTimer?: ReturnType<typeof setInterval>;
  private statusTimer?: ReturnType<typeof setInterval>;
  private pollInFlight = false;
  private statusInFlight = false;
  private announceInFlight?: Promise<void>;
  private serverReachable = false;
  private initialized = false;
  private disposed = false;

  constructor(private readonly options: TalktomeBridgeOrchestratorOptions) {
    if (!options.bridgeId.trim()) throw new Error('Talktome bridgeId is required');
    this.configPollIntervalMs = validateInterval(
      options.configPollIntervalMs, DEFAULT_CONFIG_POLL_MS, 250, 60_000, 'config poll interval');
    this.statusIntervalMs = validateInterval(
      options.statusIntervalMs, DEFAULT_STATUS_INTERVAL_MS, 250, 10_000, 'status interval');
    this.heartbeatIntervalMs = validateInterval(
      options.heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS, 1_000, 120_000, 'heartbeat interval');
    this.vadHoldMs = validateInterval(options.vadHoldMs, DEFAULT_VAD_HOLD_MS, 0, 10_000, 'VAD hold');
  }

  /** Announces the bridge, loads the talktome config and starts polling. */
  async initialize(): Promise<BridgeAnnounceResponse> {
    if (this.disposed) throw new Error('Talktome bridge orchestrator is disposed');
    if (this.initialized) throw new Error('Talktome bridge orchestrator is already initialized');
    const announcement = await this.announce();
    this.initialized = true;
    for (const [uri] of this.options.accounts.getEnabledAccounts()) {
      this.getOrCreateAccount(normalizeAccountUri(uri));
    }
    this.pollTimer = setInterval(() => void this.pollConfig(), this.configPollIntervalMs);
    this.pollTimer.unref?.();
    this.statusTimer = setInterval(() => void this.reportStatus(), this.statusIntervalMs);
    this.statusTimer.unref?.();
    for (const account of this.accounts.values()) this.emitStatus(account);
    void this.reportStatus();
    return announcement;
  }

  getConfig(): BridgeRuntimeConfig | undefined {
    return this.config;
  }

  async callEstablished(accountUri: string, callId: string): Promise<void> {
    if (!this.active()) return;
    const uri = normalizeAccountUri(accountUri);
    if (!this.options.accounts.getAccount(uri)?.enabled) return;
    const account = this.getOrCreateAccount(uri);
    const id = requireCallId(callId);
    await this.enqueueAccount(account, async () => {
      if (account.calls.has(id)) return;
      account.calls.add(id);
      await this.reconcileAccount(account);
    });
  }

  async callEnded(accountUri: string, callId: string): Promise<void> {
    if (!this.initialized) return;
    const account = this.accounts.get(normalizeAccountUri(accountUri));
    if (!account) return;
    const id = requireCallId(callId);
    await this.enqueueAccount(account, async () => {
      account.calls.delete(id);
      // A GPIO held by the departed call no longer keeps any port talking.
      for (const port of account.ports.values()) {
        await this.enqueuePort(port, async () => {
          let changed = false;
          for (const source of [...port.talk.keys()]) {
            if (source.startsWith('gpio:') && source.endsWith(`:${id}`)) {
              port.talk.delete(source);
              port.tapStarts.delete(source);
              changed = true;
            }
          }
          if (changed) await this.applyDesiredPttSafely(port);
        });
      }
      await this.reconcileAccount(account);
    });
  }

  async allCallsEnded(accountUri: string): Promise<void> {
    if (!this.initialized) return;
    const account = this.accounts.get(normalizeAccountUri(accountUri));
    if (!account) return;
    await this.enqueueAccount(account, async () => {
      account.calls.clear();
      await this.reconcileAccount(account);
    });
  }

  /**
   * Re-reads the exposed accounts after a baresipui change: re-announces the
   * inventory and reconciles every account (added, removed, renamed).
   */
  async refreshAccounts(): Promise<void> {
    if (!this.active()) return;
    try {
      await this.announce();
    } catch (error) {
      this.reportError(error);
    }
    const enabled = new Set(
      this.options.accounts.getEnabledAccounts().map(([uri]) => normalizeAccountUri(uri)),
    );
    for (const uri of enabled) this.getOrCreateAccount(uri);
    await Promise.all(
      [...this.accounts.values()].map((account) =>
        this.enqueueAccount(account, async () => {
          await this.reconcileAccount(account);
          if (!enabled.has(account.accountUri) && !account.contextOpen) {
            this.accounts.delete(account.accountUri);
          }
        }),
      ),
    );
  }

  /** Module TX telemetry: level of one lane, drives the audio-level trigger. */
  async updateTxLevel(key: string, lane: string, levelDbfs: number, observedAt = Date.now()): Promise<void> {
    const port = this.portByLane(key, lane);
    if (!port || !Number.isFinite(levelDbfs)) return;
    port.inputLevelDb = levelDbfs;
    const trigger = userTrigger(port.port);
    // A module with its own 20 ms trigger reports crossings via updateVad.
    if (!trigger || trigger.mode !== 'audio-level' || port.moduleVad) return;
    await this.enqueuePort(port, async () => {
      const current = userTrigger(port.port);
      if (!port.sessionId || !current || current.mode !== 'audio-level') return;
      if (levelDbfs >= current.thresholdDb) {
        if (port.vadTimer) clearTimeout(port.vadTimer);
        port.vadTimer = undefined;
        if (!port.talk.has('vad')) {
          port.talk.set('vad', { kind: 'group' });
          await this.applyDesiredPttSafely(port);
        }
        return;
      }
      if (!port.talk.has('vad') || port.vadTimer) return;
      if (this.holdMs(port) === 0) {
        port.talk.delete('vad');
        await this.applyDesiredPttSafely(port);
        return;
      }
      const dueAt = observedAt + this.holdMs(port);
      const generation = port.generation;
      port.vadTimer = setTimeout(() => {
        port.vadTimer = undefined;
        void this.enqueuePort(port, async () => {
          if (port.generation !== generation || Date.now() < dueAt) return;
          if (!port.talk.delete('vad')) return;
          await this.applyDesiredPttSafely(port);
        });
      }, Math.max(0, dueAt - Date.now()));
      port.vadTimer.unref?.();
    });
  }

  /**
   * The module's audio-level trigger crossed the Admin threshold (MS_TX_VAD).
   * Talk opens at once; it closes after the hold time without speech.
   */
  async updateVad(key: string, lane: string, active: boolean): Promise<void> {
    const port = this.portByLane(key, lane);
    if (!port) return;
    await this.enqueuePort(port, async () => {
      if (!port.sessionId || userTrigger(port.port)?.mode !== 'audio-level') return;
      if (active) {
        if (port.vadTimer) clearTimeout(port.vadTimer);
        port.vadTimer = undefined;
        if (!port.talk.has('vad')) {
          port.talk.set('vad', { kind: 'group' });
          await this.applyDesiredPttSafely(port);
        }
        return;
      }
      if (!port.talk.has('vad') || port.vadTimer) return;
      const generation = port.generation;
      port.vadTimer = setTimeout(() => {
        port.vadTimer = undefined;
        void this.enqueuePort(port, async () => {
          if (port.generation !== generation || !port.talk.delete('vad')) return;
          await this.applyDesiredPttSafely(port);
        });
      }, this.holdMs(port));
      port.vadTimer.unref?.();
    });
  }

  /**
   * Release delay of the audio-level trigger. With a pre-roll the audio
   * reaches talktome that much later, so talk stays open at least as long
   * plus a margin: the end of the sentence is not cut off.
   */
  private holdMs(port: PortRuntime): number {
    const preroll = port.prerollMs ?? 0;
    return preroll ? Math.max(this.vadHoldMs, preroll + PREROLL_HOLD_MARGIN_MS) : this.vadHoldMs;
  }

  /** Per-stream receive activity of one lane (module MS_RX_LEVEL). */
  async setReceiveActivity(key: string, lane: string, sourceId: string, active: boolean, levelDb?: number): Promise<void> {
    const port = this.portByLane(key, lane);
    if (!port) return;
    const binding = [...port.consumers.values()].find((entry) => entry.sourceId === sourceId);
    if (binding && Number.isFinite(levelDb)) binding.levelDb = levelDb;
    await this.enqueuePort(port, async () => {
      const producerId = binding?.producerId ?? sourceId;
      if (active) port.receiveActiveProducers.add(producerId);
      else port.receiveActiveProducers.delete(producerId);
      await this.updateActiveTally(port);
    });
  }

  /** Aggregate receive activity of one lane (module MS_RX_ACTIVE). */
  async setLaneReceiveActivity(key: string, lane: string, active: boolean): Promise<void> {
    const port = this.portByLane(key, lane);
    if (!port) return;
    await this.enqueuePort(port, async () => {
      port.moduleReceiveActive = active;
      await this.updateActiveTally(port);
    });
  }

  async reportModuleError(key: string, message: string): Promise<void> {
    const account = this.accountByKey(key);
    if (!account || !message) return;
    account.lastError = `module: ${message}`;
    this.emitStatus(account);
  }

  /**
   * An inbound GPIO of a SIP call on this account changed. The account's
   * GPIO rules decide which talktome port it keys and to whom it talks.
   */
  async gpioInput(accountUri: string, callId: string, gpi: number, pressed: boolean): Promise<void> {
    if (!this.active()) return;
    const uri = normalizeAccountUri(accountUri);
    const mapping = this.options.accounts.getAccount(uri);
    const rule = mapping?.enabled ? mapping.gpio.inputs.find((entry) => entry.gpi === gpi) : undefined;
    const account = this.accounts.get(uri);
    const port = rule ? account?.ports.get(rule.port) : undefined;
    if (!rule || !port) return;
    // GPIO keys a port only in talktome's External mode; Audio level and
    // Always on are triggered by the audio itself.
    if (userTrigger(port.port)?.mode !== 'external') return;
    const id = requireCallId(callId);
    await this.enqueuePort(port, () => this.applyGpioInput(port, rule, id, pressed));
  }

  getStatus(accountUri: string): TalktomeBridgeStatus | undefined {
    const account = this.accounts.get(normalizeAccountUri(accountUri));
    return account ? this.snapshot(account) : undefined;
  }

  getAllStatuses(): TalktomeBridgeStatus[] {
    return [...this.accounts.values()].map((account) => this.snapshot(account));
  }

  async stop(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.pollTimer = undefined;
    this.statusTimer = undefined;
    await this.announceInFlight?.catch(() => undefined);
    await Promise.all(
      [...this.accounts.values()].map((account) =>
        this.enqueueAccount(account, async () => {
          if (account.retryTimer) clearTimeout(account.retryTimer);
          account.retryTimer = undefined;
          for (const port of [...account.ports.values()]) {
            await this.enqueuePort(port, () => this.teardownPort(port, 'orchestrator-stopped'));
            account.ports.delete(port.portId);
          }
          await this.closeContext(account);
          account.calls.clear();
          this.emitStatus(account);
        }),
      ),
    );
    if (this.initialized && this.options.api.disconnect) {
      await settle(this.options.api.disconnect(this.options.bridgeId), (error) => this.reportError(error));
    }
  }

  // ---------------------------------------------------------------------
  // talktome registry, config and status
  // ---------------------------------------------------------------------

  private announce(): Promise<BridgeAnnounceResponse> {
    const run = (async () => {
      const request = this.options.buildAnnouncement();
      if (request.bridgeId !== this.options.bridgeId) {
        throw new Error('Announcement bridgeId does not match orchestrator bridgeId');
      }
      const response = await this.options.api.announce(request);
      this.setServerReachable(true);
      await this.options.callbacks?.onAnnouncement?.(response);
      if (response.config) await this.applyConfig(response.config, true);
      return response;
    })();
    this.announceInFlight = run.then(() => undefined, () => undefined);
    return run;
  }

  private async pollConfig(): Promise<void> {
    if (!this.active() || this.pollInFlight) return;
    this.pollInFlight = true;
    try {
      const config = await this.options.api.getConfig(this.options.bridgeId);
      this.setServerReachable(true);
      await this.applyConfig(config, false);
    } catch (error) {
      if (statusOf(error) === 401 || statusOf(error) === 403 || statusOf(error) === 404) {
        // A restarted server forgets bridge tokens and registrations.
        await this.announce().catch((announceError) => {
          this.setServerReachable(false, errorMessage(announceError));
          this.reportError(announceError);
        });
      } else {
        this.setServerReachable(false, errorMessage(error));
        this.reportError(error);
      }
    } finally {
      this.pollInFlight = false;
    }
  }

  private async applyConfig(config: BridgeRuntimeConfig, force: boolean): Promise<void> {
    if (!force && this.config && this.config.revision === config.revision) return;
    this.config = config;
    if (!this.initialized) return;
    await Promise.all(
      [...this.accounts.values()].map((account) =>
        this.enqueueAccount(account, () => this.reconcileAccount(account)),
      ),
    );
    this.options.callbacks?.onConfig?.(config);
  }

  private async reportStatus(): Promise<void> {
    if (!this.active() || this.statusInFlight || !this.config) return;
    this.statusInFlight = true;
    try {
      const ports: Record<string, BridgePortReport> = {};
      for (const port of this.config.ports) {
        const placement = this.placePort(port);
        if (!placement.account) continue;
        ports[reportKey(port)] = this.portReport(port, placement.account, placement.issue);
      }
      await this.options.api.postStatus(this.options.bridgeId, { ports });
    } catch (error) {
      if (statusOf(error) === 410 || statusOf(error) === 404 || statusOf(error) === 403) {
        await this.announce().catch((announceError) => this.reportError(announceError));
      } else {
        this.reportError(error);
      }
    } finally {
      this.statusInFlight = false;
    }
  }

  private portReport(port: BridgePort, accountUri: string, issue?: string): BridgePortReport {
    const account = this.accounts.get(accountUri);
    const runtime = account?.ports.get(port.id);
    const meter = (db?: number) => ({ rmsDb: clampDb(db), peakDb: clampDb(db) });
    if (issue) return { state: 'Error', error: issue };
    if (!account?.calls.size) return { state: 'Waiting for SIP call' };
    if (!runtime) return { state: 'Starting' };
    const output = Math.max(
      -120,
      ...[...runtime.consumers.values()].map((binding) => binding.levelDb ?? -120),
    );
    return {
      state: phaseLabel(runtime.phase),
      error: runtime.lastError ?? runtime.warning ?? '',
      ...(runtime.input ? { input: meter(runtime.inputLevelDb) } : {}),
      ...(runtime.output ? { output: meter(output) } : {}),
    };
  }

  private setServerReachable(reachable: boolean, error?: string): void {
    if (this.serverReachable === reachable && reachable) return;
    this.serverReachable = reachable;
    this.options.callbacks?.onServerReachable?.(reachable, error);
  }

  // ---------------------------------------------------------------------
  // Account lifecycle
  // ---------------------------------------------------------------------

  /**
   * Brings one account in line with the calls, the account mapping and the
   * talktome config. Runs on the account queue; port work runs on each
   * port's queue and is awaited here.
   */
  private async reconcileAccount(account: AccountRuntime): Promise<void> {
    const mapping = this.options.accounts.getAccount(account.accountUri);
    const wanted = new Map<string, { port: BridgePort; input: [number, number] | null; output: [number, number] | null }>();
    account.portIssues.clear();
    if (mapping?.enabled) {
      const placed = (this.config?.ports ?? [])
        .map((port) => ({ port, placement: this.placePort(port) }))
        .filter(({ placement }) => placement.account === account.accountUri)
        .sort((left, right) => left.port.id.localeCompare(right.port.id, undefined, { numeric: true }));
      for (const { port, placement } of placed) {
        if (placement.issue) {
          account.portIssues.set(port.id, placement.issue);
          continue;
        }
        // The module holds a fixed number of lanes per account.
        if (wanted.size >= MAX_PORTS_PER_ACCOUNT) {
          account.portIssues.set(
            port.id,
            `More than ${MAX_PORTS_PER_ACCOUNT} TalkToMe ports use this SIP account`,
          );
          continue;
        }
        wanted.set(port.id, { port, input: placement.input ?? null, output: placement.output ?? null });
      }
    }
    const live = Boolean(mapping?.enabled && account.calls.size > 0 && wanted.size > 0);

    // A renamed key or a stopped account needs every lane gone first.
    const contextStale = account.contextOpen && account.contextKey !== mapping?.key;
    for (const port of [...account.ports.values()]) {
      const next = wanted.get(port.portId);
      if (!live || contextStale || !next || laneChanged(port, next.port, next.input, next.output)) {
        await this.enqueuePort(port, () => this.teardownPort(port, 'port-config-changed'));
        account.ports.delete(port.portId);
        continue;
      }
      await this.enqueuePort(port, () => this.applyPortConfig(port, next.port));
    }
    if (!live || contextStale) {
      await this.closeContext(account);
    }
    // Module calls of running ports use the key of the open context; a new
    // key applies only once the old context is gone.
    if (mapping?.enabled && !account.contextOpen) account.key = mapping.key;
    if (!live) {
      account.lastError = undefined;
      this.clearRetry(account);
      this.emitStatus(account);
      return;
    }

    try {
      await this.openContext(account, mapping!);
    } catch (error) {
      account.lastError = `context: ${errorMessage(error)}`;
      this.reportError(error, account.accountUri);
      this.scheduleRetry(account);
      this.emitStatus(account);
      return;
    }

    let failed = false;
    for (const [portId, next] of wanted) {
      let port = account.ports.get(portId);
      if (!port) {
        port = this.createPort(account, next.port, next.input, next.output);
        account.ports.set(portId, port);
      }
      if (port.sessionId || port.laneOpen) continue;
      const started = await this.enqueuePort(port, () => this.startPort(port!, mapping!));
      if (!started) failed = true;
    }
    if (failed) this.scheduleRetry(account);
    else {
      this.clearRetry(account);
      account.retryDelayMs = INITIAL_RETRY_MS;
    }
    await this.resendTallyOnRuleChange(account, mapping!);
    this.emitStatus(account);
  }

  /** New or changed GPO rules get the current state at once, not on the next change. */
  private async resendTallyOnRuleChange(account: AccountRuntime, mapping: TalktomeAccountMapping): Promise<void> {
    const rules = JSON.stringify(mapping.gpio.outputs);
    if (account.tallyRules === rules) return;
    const first = account.tallyRules === undefined;
    account.tallyRules = rules;
    if (first) return;
    for (const port of account.ports.values()) {
      await this.enqueuePort(port, async () => {
        await this.emitTally(port, port.activeTally);
      });
    }
  }

  private async openContext(account: AccountRuntime, mapping: TalktomeAccountMapping): Promise<void> {
    if (!account.contextOpen) {
      await this.options.module.openContext(mapping.key);
      account.contextOpen = true;
      account.contextKey = mapping.key;
    }
    await this.options.module.configureContext(mapping.key, {
      mixLocalCallers: mapping.mixLocalCallers,
      bitrateBps: mapping.bitrateBps,
    });
  }

  private async closeContext(account: AccountRuntime): Promise<void> {
    if (!account.contextOpen || !account.contextKey) return;
    const key = account.contextKey;
    account.contextOpen = false;
    account.contextKey = undefined;
    await settle(this.options.module.closeContext(key), (error) =>
      this.reportError(error, account.accountUri));
  }

  private scheduleRetry(account: AccountRuntime): void {
    if (this.disposed || account.retryTimer || account.calls.size === 0) return;
    const delay = account.retryDelayMs;
    account.retryDelayMs = Math.min(MAX_RETRY_MS, Math.max(INITIAL_RETRY_MS, delay * 2));
    account.retryTimer = setTimeout(() => {
      account.retryTimer = undefined;
      if (!this.active()) return;
      void this.enqueueAccount(account, () => this.reconcileAccount(account));
    }, delay);
    account.retryTimer.unref?.();
  }

  private clearRetry(account: AccountRuntime): void {
    if (account.retryTimer) clearTimeout(account.retryTimer);
    account.retryTimer = undefined;
  }

  /**
   * Which exposed account a talktome port uses, from the device ids talktome
   * Admin assigned, and the channels it picked. Ports on devices of other
   * bridges, or on no device, belong to no account.
   */
  private placePort(port: BridgePort): {
    account?: string;
    input?: [number, number] | null;
    output?: [number, number] | null;
    issue?: string;
  } {
    const inputDevice = parseDeviceId(port.input?.deviceId);
    const outputDevice = port.kind === 'user' ? parseDeviceId(port.output?.deviceId) : undefined;
    const inputKey = inputDevice?.direction === 'input' ? inputDevice.key : undefined;
    const outputKey = outputDevice?.direction === 'output' ? outputDevice.key : undefined;
    const key = inputKey ?? outputKey;
    if (!key) return {};
    const account = this.accountUriByKey(key);
    if (!account) return {};
    if (port.enabled === false) return { account, issue: 'Port is disabled in talktome' };
    if (inputKey && outputKey && inputKey !== outputKey) {
      return { account, issue: 'Input and output must use the same SIP account' };
    }
    try {
      const input = inputKey ? channelSelection(port.input) : null;
      const output = outputKey && port.kind === 'user' ? channelSelection(port.output) : null;
      if (!input && !output) return { account, issue: 'No SIP channel selected' };
      return { account, input, output };
    } catch (error) {
      return { account, issue: errorMessage(error) };
    }
  }

  // ---------------------------------------------------------------------
  // Port lifecycle
  // ---------------------------------------------------------------------

  private createPort(
    account: AccountRuntime,
    port: BridgePort,
    input: [number, number] | null,
    output: [number, number] | null,
  ): PortRuntime {
    return {
      account,
      portId: port.id,
      port,
      input,
      output,
      phase: 'idle',
      queue: Promise.resolve(),
      generation: 0,
      laneOpen: false,
      consumers: new Map(),
      eventTransport: 'disconnected',
      pttSafetyRetryDelayMs: INITIAL_PTT_SAFETY_RETRY_MS,
      talk: new Map(),
      locks: new Map(),
      tapStarts: new Map(),
      pttLive: false,
      pttOffPending: false,
      reportedLock: false,
      reportedTargets: '',
      incomingTalkActive: false,
      moduleReceiveActive: false,
      receiveActiveProducers: new Set(),
      activeTally: false,
      panelSettings: emptyPanelSettings(),
      targetAudioStates: new Map(),
      lifecycleEvents: [],
      moduleVad: false,
    };
  }

  /** Returns false when setup failed; resources are then released again. */
  private async startPort(port: PortRuntime, mapping: TalktomeAccountMapping): Promise<boolean> {
    if (port.sessionId || port.laneOpen) return true;
    const generation = ++port.generation;
    const key = port.account.key;
    const user = port.port.kind === 'user';
    port.phase = 'starting';
    port.lastError = undefined;
    port.lifecycleEvents.push({ event: 'session-starting' });
    this.emitStatus(port.account);
    try {
      // A lane left by an earlier app process (baresip kept running) would
      // keep its old transmit target and receive sources: start clean.
      await this.options.module.closeLane(key, port.portId).catch(() => undefined);
      await this.options.module.openLane(key, port.portId, {
        input: port.input,
        output: user ? port.output : null,
        bitrateBps: mapping.bitrateBps,
      });
      port.laneOpen = true;
      port.txGain = undefined;
      port.toneHz = undefined;
      await this.applyInputProcessing(port);

      const session = await this.options.api.createSession(this.options.bridgeId, {
        portId: port.portId,
      });
      port.sessionId = session.sessionId;
      if (session.port.kind !== port.port.kind) {
        throw new Error(`talktome port ${port.portId} is not a ${port.port.kind} port`);
      }
      port.panelSettings = normalizePanelSettings(session.panelSettings);
      port.targetAudioStates = stateMap(
        (session.targetAudioStates ?? [])
          .map((state) => normalizeTargetAudioState(state))
          .filter((state): state is TargetAudioState => Boolean(state)),
      );
      this.startEventSubscriber(port, generation);

      if (port.input) {
        const transport = await this.options.api.createPlainSendTransport(session.sessionId);
        const producer = await this.options.api.createProducer(
          session.sessionId, transport.payloadType, transport.ssrc);
        port.producerId = producer.id;
        const txIp = await resolveMediaEndpointIp(transport.ip);
        await this.options.module.bindTransmit(key, port.portId, {
          ip: txIp, port: transport.port, payloadType: transport.payloadType, ssrc: transport.ssrc,
        });
        // A feed streams continuously; a user producer starts paused.
        await this.options.module.setTransmitMuted(key, port.portId, user);
        if (!user) port.pttLive = true;
        await this.dropSiblingConsumers(port);
      }
      if (user && port.output) {
        const active = await this.options.api.getActiveProducers(session.sessionId);
        await this.reconcileProducers(port, active);
      }
      this.startHeartbeat(port, generation);
      port.phase = 'connected';
      port.lifecycleEvents.push({ event: 'session-connected' });
      this.syncAutoTalk(port);
      await this.applyDesiredPttSafely(port);
      this.emitStatus(port.account);
      return true;
    } catch (error) {
      const message = errorMessage(error);
      this.reportError(error, port.account.accountUri);
      await this.teardownPort(port, 'setup-failed');
      port.phase = 'failed';
      port.lastError = message;
      this.emitStatus(port.account);
      return false;
    }
  }

  /** Applies a changed talktome config that needs no new lane or session. */
  private async applyPortConfig(port: PortRuntime, next: BridgePort): Promise<void> {
    const previous = port.port;
    port.port = next;
    if (!port.laneOpen) return;
    if (JSON.stringify(previous.audioLevels) !== JSON.stringify(next.audioLevels) ||
        previous.testToneHz !== next.testToneHz) {
      await this.applyInputProcessing(port);
      await this.applyAllSourceGains(port);
    }
    if (next.kind === 'user') {
      await this.applyVad(port);
      if (userTrigger(next)?.mode !== 'audio-level') {
        if (port.vadTimer) clearTimeout(port.vadTimer);
        port.vadTimer = undefined;
        port.talk.delete('vad');
      }
      if (userTrigger(next)?.mode !== 'external') {
        for (const source of [...port.talk.keys()]) {
          if (source.startsWith('gpio:')) port.talk.delete(source);
        }
        for (const source of [...port.locks.keys()]) {
          if (source.startsWith('gpio:')) port.locks.delete(source);
        }
        port.tapStarts.clear();
      }
      this.syncAutoTalk(port);
      await this.applyDesiredPttSafely(port);
    }
    this.emitStatus(port.account);
  }

  /** Always-on talks to the port's talk group whenever the session is up. */
  private syncAutoTalk(port: PortRuntime): void {
    if (port.sessionId && userTrigger(port.port)?.mode === 'always-on') {
      port.talk.set('auto', { kind: 'group' });
    } else {
      port.talk.delete('auto');
    }
  }

  private async teardownPort(port: PortRuntime, reason: string): Promise<void> {
    port.generation += 1;
    const key = port.account.contextKey ?? port.account.key;
    if (port.sessionId || port.laneOpen) port.phase = 'stopping';
    if (port.heartbeatTimer) clearInterval(port.heartbeatTimer);
    if (port.vadTimer) clearTimeout(port.vadTimer);
    this.clearPttSafetyRetry(port);
    port.heartbeatTimer = undefined;
    port.vadTimer = undefined;
    port.subscriber?.stop(reason);
    port.subscriber = undefined;
    port.eventTransport = 'disconnected';
    port.talk.clear();
    port.locks.clear();
    port.tapStarts.clear();

    const sessionId = port.sessionId;
    if (sessionId && port.producerId && port.port.kind === 'user') {
      await this.applyPttOff(port, false).catch((error) =>
        this.reportError(error, port.account.accountUri));
    }
    for (const producerId of [...port.consumers.keys()]) {
      await this.removeConsumer(port, producerId, false);
    }
    if (sessionId) {
      // talktome also closes a session when its last event stream ends.
      await settle(this.options.api.deleteSession(sessionId, reason), (error) => {
        if (!isSessionAbsentError(error)) this.reportError(error, port.account.accountUri);
      });
    }
    if (port.laneOpen && port.account.contextOpen) {
      await settle(this.options.module.closeLane(key, port.portId), (error) =>
        this.reportError(error, port.account.accountUri));
    }
    port.laneOpen = false;
    port.vadThreshold = undefined;
    port.moduleVad = false;
    port.prerollMs = undefined;
    port.sessionId = undefined;
    port.producerId = undefined;
    port.consumers.clear();
    port.receiveActiveProducers.clear();
    port.pttLive = false;
    port.pttOffPending = false;
    port.reportedLock = false;
    port.reportedTargets = '';
    port.incomingTalkActive = false;
    port.moduleReceiveActive = false;
    port.replyTarget = undefined;
    port.inputLevelDb = undefined;
    port.warning = undefined;
    port.phase = 'idle';
    await this.updateActiveTally(port);
  }

  /** talktome lost the session (restart, kick): rebuild it, the call stays. */
  private async recoverPort(port: PortRuntime, reason: string, detail: string): Promise<void> {
    this.reportError(new Error(`${port.portId}: ${detail}`), port.account.accountUri);
    await this.teardownPort(port, reason);
    port.phase = 'failed';
    port.lastError = `${detail}; reconnecting`;
    this.emitStatus(port.account);
    this.scheduleRetry(port.account);
  }

  private startHeartbeat(port: PortRuntime, generation: number): void {
    if (port.heartbeatTimer) clearInterval(port.heartbeatTimer);
    port.heartbeatTimer = setInterval(() => {
      if (port.generation !== generation) return;
      void this.enqueuePort(port, async () => {
        if (port.generation === generation) await this.sendHeartbeat(port);
      });
    }, this.heartbeatIntervalMs);
    port.heartbeatTimer.unref?.();
  }

  private async sendHeartbeat(port: PortRuntime): Promise<void> {
    if (!port.sessionId) return;
    let module: JsonObject | null = null;
    try {
      module = laneStats(await this.options.module.getStats(port.account.key), port.portId);
    } catch (error) {
      this.reportError(error, port.account.accountUri);
    }
    const lifecycleEvents = port.lifecycleEvents.splice(0, 20);
    // talktome watches these counters for stalls, like the official client's.
    const lane = Array.isArray(module?.lanes) ? module.lanes[0] as JsonObject | undefined : undefined;
    const sources = Array.isArray(module?.sources) ? module.sources as JsonObject[] : [];
    const outputs = [...port.consumers.values()].map((binding) => {
      const source = sources.find((entry) => entry.producerId === binding.sourceId);
      return {
        streamId: binding.producerId,
        decodedFrames: numberField(source?.rxPackets),
        rmsDb: clampDb(binding.levelDb),
        peakDb: clampDb(binding.levelDb),
      };
    });
    try {
      await this.options.api.heartbeat(port.sessionId, {
        mediaDiagnostics: {
          ...(port.input
            ? {
                input: {
                  capturedFrames: numberField((lane?.tx as JsonObject | undefined)?.packets),
                  rmsDb: clampDb(port.inputLevelDb),
                  peakDb: clampDb(port.inputLevelDb),
                },
              }
            : {}),
          outputs,
          errors: port.lastError ? [port.lastError] : [],
          module,
        },
        lifecycleEvents,
      });
      if (port.phase === 'degraded' && !port.pttOffPending) {
        port.phase = 'connected';
        port.lastError = undefined;
        this.emitStatus(port.account);
      }
    } catch (error) {
      if (isSessionAbsentError(error)) {
        await this.recoverPort(port, 'session-absent', `heartbeat: ${errorMessage(error)}`);
        return;
      }
      port.phase = 'degraded';
      port.lastError = `heartbeat: ${errorMessage(error)}`;
      this.reportError(error, port.account.accountUri);
      this.emitStatus(port.account);
    }
  }

  // ---------------------------------------------------------------------
  // Control events
  // ---------------------------------------------------------------------

  private startEventSubscriber(port: PortRuntime, generation: number): void {
    if (!port.sessionId) return;
    const sessionId = port.sessionId;
    const current = () => port.generation === generation && port.sessionId === sessionId && !this.disposed;
    const subscriber: BridgeEventSubscriber = new BridgeEventSubscriber({
      api: this.options.api,
      sessionId,
      pollIntervalMs: this.options.eventPollIntervalMs,
      reconcileIntervalMs: this.options.eventReconcileIntervalMs,
      sseIdleTimeoutMs: this.options.eventIdleTimeoutMs,
      onEvent: (event) => {
        if (!current() || port.subscriber !== subscriber) return;
        return this.enqueuePort(port, async () => {
          if (current() && port.subscriber === subscriber) await this.handleControlEvent(port, event);
        });
      },
      ...(port.port.kind === 'user' && port.output
        ? {
            onReconcile: (active: BridgeActiveProducer[]) => {
              if (!current()) return;
              return this.enqueuePort(port, async () => {
                if (current()) await this.reconcileProducers(port, active);
              });
            },
          }
        : {}),
      onError: (error, source) => {
        if (!current()) return;
        void this.enqueuePort(port, async () => {
          if (!current()) return;
          if (isSessionAbsentError(error)) {
            await this.recoverPort(port, 'session-absent', `${source}: ${errorMessage(error)}`);
            return;
          }
          this.reportError(error, port.account.accountUri);
          if (port.phase === 'connected') port.phase = 'degraded';
          port.lastError = `${source}: ${errorMessage(error)}`;
          this.emitStatus(port.account);
        });
      },
      onTransportChange: (transport) => {
        if (!current()) return;
        port.eventTransport = transport;
        this.emitStatus(port.account);
      },
      onTransportLoss: (error) => {
        if (!current()) return;
        return this.enqueuePort(port, async () => {
          if (!current()) return;
          if (isSessionAbsentError(error)) {
            await this.recoverPort(port, 'session-absent', `event transport: ${errorMessage(error)}`);
            return;
          }
          // Remote presses cannot be released while events are lost.
          for (const source of [...port.talk.keys()]) {
            if (source.startsWith('api') || source === 'panel') port.talk.delete(source);
          }
          port.locks.delete('api');
          port.locks.delete('panel');
          port.phase = 'degraded';
          port.lastError = `event transport lost: ${errorMessage(error)}`;
          await this.applyDesiredPttSafely(port);
          this.emitStatus(port.account);
        });
      },
    });
    port.subscriber = subscriber;
    subscriber.start();
  }

  private async handleControlEvent(port: PortRuntime, event: BridgeControlEvent): Promise<void> {
    if (!port.sessionId) return;
    const user = port.port.kind === 'user';
    switch (event.event) {
      case 'new-producer': {
        const producer = producerFromPayload(event.payload);
        if (user && port.output && producer && !producer.retainOnly) {
          await this.ensureConsumer(port, producer).catch((error) => {
            port.phase = 'degraded';
            port.lastError = `consumer ${producer.producerId}: ${errorMessage(error)}`;
            this.reportError(error, port.account.accountUri);
          });
        }
        break;
      }
      case 'producer-closed': {
        const producerId = stringProperty(event.payload, 'producerId');
        if (producerId) await this.removeConsumer(port, producerId, true);
        break;
      }
      case 'consumer-closed': {
        const consumerId = stringProperty(event.payload, 'consumerId');
        const producerId = stringProperty(event.payload, 'producerId') ??
          [...port.consumers.values()].find((binding) => binding.consumerId === consumerId)?.producerId;
        const binding = producerId ? port.consumers.get(producerId) : undefined;
        if (producerId && binding && (!consumerId || binding.consumerId === consumerId)) {
          await this.removeConsumer(port, producerId, true);
        }
        break;
      }
      case 'incoming-talk-state': {
        if (!user) break;
        const payload = event.payload as BridgeIncomingTalkStatePayload;
        port.incomingTalkActive = Boolean(payload.state?.addressedNow?.length);
        const reply = replyTargetFromEntry(payload.state?.replyTarget);
        const replyChanged = JSON.stringify(reply) !== JSON.stringify(port.replyTarget);
        port.replyTarget = reply;
        await this.updateActiveTally(port);
        if (replyChanged) this.emitStatus(port.account);
        // A held Reply follows the newest caller.
        if ([...port.talk.values(), ...port.locks.values()].some((sel) => sel.kind === 'reply')) {
          await this.applyDesiredPttSafely(port);
        }
        break;
      }
      case 'api-talk-command':
        await this.handleApiTalkCommand(port, event.payload as unknown as BridgeTalkCommandPayload);
        break;
      case 'api-target-audio-command':
        await this.handleTargetAudioCommand(port, event.payload as unknown as BridgeTargetAudioCommandPayload);
        break;
      case 'panel-command':
        await this.handlePanelCommand(port, event.payload as unknown as BridgePanelCommandPayload);
        break;
      case 'panel-state-request':
        await this.sendPanelResult(port, {}, { ok: true });
        break;
      case 'session-kicked':
        await this.recoverPort(
          port, 'session-kicked', stringProperty(event.payload, 'reason') || 'talktome closed the session');
        break;
      default:
        break;
    }
  }

  // ---------------------------------------------------------------------
  // Receive path
  // ---------------------------------------------------------------------

  private async reconcileProducers(port: PortRuntime, activeProducers: BridgeActiveProducer[]): Promise<void> {
    if (!port.sessionId || !port.output) return;
    const activeById = new Map(
      activeProducers
        .filter((producer) => producer.producerId && !this.isOwnProducer(port.account, producer.producerId))
        .map((producer) => [producer.producerId, producer]),
    );
    for (const producer of activeById.values()) {
      // Paused talk producers stay listed with retainOnly so existing
      // consumers survive PTT gaps; they get no new consumer.
      if (producer.retainOnly) continue;
      try {
        await this.ensureConsumer(port, producer);
      } catch (error) {
        port.phase = 'degraded';
        port.lastError = `consumer ${producer.producerId}: ${errorMessage(error)}`;
        this.reportError(error, port.account.accountUri);
      }
    }
    for (const producerId of [...port.consumers.keys()]) {
      if (!activeById.has(producerId)) await this.removeConsumer(port, producerId, false);
    }
    this.emitStatus(port.account);
  }

  /**
   * A port never plays a producer of its own SIP account: ch2's caller audio
   * would otherwise come back on ch1 when both ports share a conference.
   */
  private isOwnProducer(account: AccountRuntime, producerId: string): boolean {
    return [...account.ports.values()].some((port) => port.producerId === producerId);
  }

  private async dropSiblingConsumers(port: PortRuntime): Promise<void> {
    if (!port.producerId) return;
    for (const sibling of port.account.ports.values()) {
      if (sibling === port || !sibling.consumers.has(port.producerId)) continue;
      const producerId = port.producerId;
      await this.enqueuePort(sibling, () => this.removeConsumer(sibling, producerId, false));
    }
  }

  /** Load-bearing order: module reserve -> consumer -> module activation/probe -> resume. */
  private async ensureConsumer(port: PortRuntime, producer: BridgeActiveProducer): Promise<void> {
    if (!port.sessionId || port.consumers.has(producer.producerId)) return;
    if (this.isOwnProducer(port.account, producer.producerId)) return;
    const key = port.account.key;
    const producerId = producer.producerId;
    const sourceId = `${port.portId}/${producerId}`;
    await this.options.module.reserveSource(key, port.portId, sourceId);
    let consumer: BridgeConsumer | undefined;
    try {
      consumer = await this.options.api.createConsumer(port.sessionId, producerId);
      const opus = consumer.rtpParameters.codecs.find(
        (codec) => codec.mimeType.toLowerCase() === 'audio/opus') ?? consumer.rtpParameters.codecs[0];
      if (!opus) throw new Error('Consumer response contains no RTP codec');
      const ssrc = consumer.rtpParameters.encodings[0]?.ssrc;
      const rxIp = await resolveMediaEndpointIp(consumer.transport.ip);
      await this.options.module.addSource(key, {
        producerId: sourceId,
        ip: rxIp,
        port: consumer.transport.port,
        payloadType: opus.payloadType,
        ...(ssrc === undefined ? {} : { ssrc }),
      });
      const binding: ConsumerBinding = {
        producerId,
        sourceId,
        consumerId: consumer.id,
        source: sourceIdentityFromProducer(producer),
      };
      // Set the gain before audio flows, so a muted member is never heard.
      await this.applySourceGain(port, binding);
      await this.options.api.resumeConsumer(port.sessionId, consumer.id);
      port.consumers.set(producerId, binding);
      port.lifecycleEvents.push({ event: 'consumer-added', detail: producerId });
      this.emitStatus(port.account);
    } catch (error) {
      if (consumer) {
        await settle(this.options.api.deleteConsumer(port.sessionId, consumer.id), (cleanup) =>
          this.reportError(cleanup, port.account.accountUri));
      }
      await settle(this.options.module.removeSource(key, sourceId), (cleanup) =>
        this.reportError(cleanup, port.account.accountUri));
      throw error;
    }
  }

  private async removeConsumer(port: PortRuntime, producerId: string, serverClosed: boolean): Promise<void> {
    const binding = port.consumers.get(producerId);
    port.consumers.delete(producerId);
    port.receiveActiveProducers.delete(producerId);
    if (!binding) return;
    const operations: Promise<unknown>[] = [];
    if (port.account.contextOpen) {
      operations.push(this.options.module.removeSource(port.account.key, binding.sourceId));
    }
    if (port.sessionId && !serverClosed) {
      operations.push(this.options.api.deleteConsumer(port.sessionId, binding.consumerId));
    }
    for (const result of await Promise.allSettled(operations)) {
      if (result.status === 'rejected' && !isSessionAbsentError(result.reason)) {
        this.reportError(result.reason, port.account.accountUri);
      }
    }
    await this.updateActiveTally(port);
    this.emitStatus(port.account);
  }

  /** Port input gain, mute and test tone from talktome Admin. */
  private async applyInputProcessing(port: PortRuntime): Promise<void> {
    if (!port.laneOpen || !port.input) return;
    const key = port.account.key;
    const gain = portLevelGain(port.port.audioLevels?.input);
    if (gain !== (port.txGain ?? 1)) {
      try {
        await this.options.module.setTransmitGain(key, port.portId, gain);
        port.txGain = gain;
      } catch (error) {
        this.reportError(error, port.account.accountUri);
      }
    }
    await this.applyVad(port);
    const tone = [400, 1000].includes(Number(port.port.testToneHz)) ? Number(port.port.testToneHz) : 0;
    if (tone !== (port.toneHz ?? 0)) {
      try {
        await this.options.module.setTestTone(key, port.portId, tone);
        port.toneHz = tone;
      } catch (error) {
        this.reportError(error, port.account.accountUri);
      }
    }
  }

  /** Runs the module's audio-level trigger with the Admin threshold, or stops it. */
  private async applyVad(port: PortRuntime): Promise<void> {
    const trigger = userTrigger(port.port);
    const threshold = trigger?.mode === 'audio-level' ? Number(trigger.thresholdDb) : null;
    const wanted = threshold !== null && Number.isFinite(threshold)
      ? Math.max(-96, Math.min(0, threshold))
      : null;
    await this.applyPreroll(port, wanted !== null);
    if (port.vadThreshold === wanted) return;
    try {
      await this.options.module.setVad(port.account.key, port.portId, wanted);
      port.vadThreshold = wanted;
      port.moduleVad = wanted !== null;
    } catch (error) {
      // An older module without ms_lane_vad: fall back to 200 ms telemetry.
      port.vadThreshold = wanted;
      port.moduleVad = false;
      this.reportError(error, port.account.accountUri);
    }
  }

  /**
   * Audio-level ports send their audio late by the account's pre-roll, so
   * the first syllable is still buffered when the trigger has opened talk.
   * Other modes open talk before anyone speaks and need no delay.
   */
  private async applyPreroll(port: PortRuntime, audioLevel: boolean): Promise<void> {
    const mapping = this.options.accounts.getAccount(port.account.accountUri);
    const wanted = audioLevel ? mapping?.prerollMs ?? 0 : 0;
    if ((port.prerollMs ?? 0) === wanted && port.prerollMs !== undefined) return;
    try {
      await this.options.module.setPreroll(port.account.key, port.portId, wanted);
      port.prerollMs = wanted;
    } catch (error) {
      // An older module without ms_lane_preroll keeps sending undelayed.
      port.prerollMs = 0;
      this.reportError(error, port.account.accountUri);
    }
  }

  private async applyAllSourceGains(port: PortRuntime): Promise<void> {
    for (const binding of port.consumers.values()) await this.applySourceGain(port, binding);
  }

  /** Target volume x member level x port output gain; failures keep full level. */
  private async applySourceGain(port: PortRuntime, binding: ConsumerBinding): Promise<void> {
    if (port.port.kind !== 'user') return;
    const gain = Math.min(
      100,
      sourceGain(port.port.userId, binding.source, port.targetAudioStates, port.panelSettings) *
        portLevelGain(port.port.audioLevels?.output),
    );
    if (gain === (binding.gain ?? 1)) return;
    try {
      await this.options.module.setSourceGain(port.account.key, binding.sourceId, gain);
      binding.gain = gain;
    } catch (error) {
      this.reportError(error, port.account.accountUri);
    }
  }

  // ---------------------------------------------------------------------
  // Talk
  // ---------------------------------------------------------------------

  private async applyGpioInput(
    port: PortRuntime,
    rule: TalktomeGpioInputRule,
    callId: string,
    pressed: boolean,
  ): Promise<void> {
    if (port.port.kind !== 'user') return;
    const selection: TalkSelection = rule.talkTo.kind === 'targets'
      ? { kind: 'targets', targets: rule.talkTo.targets.map((target) => ({ ...target })) }
      : { kind: 'reply' };
    const momentary = `gpio:${rule.gpi}:${callId}`;
    const latch = `gpio:${rule.gpi}`;
    switch (rule.action) {
      case 'ptt':
        if (pressed) port.talk.set(momentary, selection);
        else port.talk.delete(momentary);
        break;
      case 'latch':
        if (!pressed) return;
        if (port.locks.has(latch)) port.locks.delete(latch);
        else port.locks.set(latch, selection);
        break;
      case 'ptt-tap-lock':
        if (pressed) {
          if (port.locks.delete(latch)) {
            // This press only releases the latch; its release does nothing.
            port.tapStarts.delete(momentary);
            break;
          }
          port.talk.set(momentary, selection);
          port.tapStarts.set(momentary, Date.now());
        } else {
          const started = port.tapStarts.get(momentary);
          port.tapStarts.delete(momentary);
          if (!port.talk.delete(momentary)) break;
          if (started !== undefined && Date.now() - started < TAP_TO_LOCK_MS) {
            port.locks.set(latch, selection);
          }
        }
        break;
    }
    await this.applyDesiredPttSafely(port);
  }

  private async handleApiTalkCommand(port: PortRuntime, command: BridgeTalkCommandPayload): Promise<void> {
    let result: { ok: boolean; reason?: string } = { ok: true };
    const previousTalk = new Map(port.talk);
    const previousLocks = new Map(port.locks);
    try {
      if (port.port.kind !== 'user') throw new Error('feed-bridge-port');
      if (!['press', 'release', 'lock-toggle'].includes(command.action)) {
        throw new Error('Unsupported talk command action');
      }
      const source = `api:${command.inputKey ?? ''}`;
      if (command.action === 'press') {
        port.talk.set(source, this.commandSelection(port, command.targetType, command.targetId));
      } else if (command.action === 'release') {
        const held = port.talk.get(source);
        port.talk.delete(source);
        // talktome marks a tap with tapToLock when the user enabled it.
        if (command.tapToLock === true && held) port.locks.set('api', held);
      } else if (port.locks.has('api')) {
        port.locks.delete('api');
      } else {
        port.locks.set('api', this.commandSelection(port, command.targetType, command.targetId));
      }
      await this.applyDesiredPtt(port);
    } catch (error) {
      port.talk = previousTalk;
      port.locks = previousLocks;
      result = { ok: false, reason: errorMessage(error) };
      await this.applyDesiredPttSafely(port);
    }
    if (command.commandId && port.sessionId) {
      await settle(
        this.options.api.sendCommandResult(port.sessionId, {
          commandId: command.commandId,
          ok: result.ok,
          action: command.action,
          ...(command.targetType ? { targetType: command.targetType } : {}),
          ...(command.targetId === undefined ? {} : { targetId: command.targetId }),
          ...(result.reason ? { reason: result.reason } : {}),
        }),
        (error) => this.reportError(error, port.account.accountUri),
      );
    }
  }

  /**
   * Target of a Companion/API or panel press: Reply, one allowed user or
   * conference, or the port's talk group when the command names none.
   */
  private commandSelection(port: PortRuntime, targetType?: string, targetId?: number): TalkSelection {
    if (targetType === 'reply') {
      if (!port.replyTarget) throw new Error('No caller to reply to');
      return { kind: 'reply' };
    }
    if (!targetType) return { kind: 'group' };
    if (targetType !== 'user' && targetType !== 'conference') throw new Error('Invalid talk target');
    const target: TalktomeTarget = { type: targetType, id: Number(targetId) };
    if (!this.allowedTarget(port, target)) {
      throw new Error('Requested talk target is not allowed for this bridge port');
    }
    return { kind: 'targets', targets: [target] };
  }

  private allowedTarget(port: PortRuntime, target: TalktomeTarget): boolean {
    if (port.port.kind !== 'user') return false;
    return port.port.triggerTargets.some((allowed) => sameTalktomeTarget(allowed, target));
  }

  private async handleTargetAudioCommand(port: PortRuntime, command: BridgeTargetAudioCommandPayload): Promise<void> {
    let result: { ok: boolean; reason?: string; volume?: number; muted?: boolean };
    try {
      if (port.port.kind !== 'user') throw new Error('feed-bridge-port');
      const state = applyTargetAudioCommand(port.targetAudioStates, command);
      await this.applyAllSourceGains(port);
      result = { ok: true, volume: state.volume, muted: state.muted };
    } catch (error) {
      result = { ok: false, reason: errorMessage(error) };
    }
    if (command.commandId && port.sessionId) {
      await settle(
        this.options.api.sendCommandResult(port.sessionId, {
          commandId: command.commandId,
          ok: result.ok,
          action: command.action,
          targetType: command.targetType,
          targetId: command.targetId,
          ...(result.reason ? { reason: result.reason } : {}),
          ...(result.volume === undefined ? {} : { volume: result.volume }),
          ...(result.muted === undefined ? {} : { muted: result.muted }),
          ...(result.ok ? { report: this.panelReport(port) } : {}),
        }),
        (error) => this.reportError(error, port.account.accountUri),
      );
    }
  }

  /**
   * Remote panel change for this bridge user. Every command is answered,
   * otherwise talktome reports "Bridge did not confirm the change".
   */
  private async handlePanelCommand(port: PortRuntime, command: BridgePanelCommandPayload): Promise<void> {
    let result: { ok: boolean; reason?: string; message?: string } = { ok: true };
    try {
      if (port.port.kind !== 'user') throw new Error('feed-bridge-port');
      if (command.kind !== 'talk' && command.panelSettings) {
        port.panelSettings = normalizePanelSettings(command.panelSettings);
      }
      switch (command.kind) {
        case 'target-audio': {
          const state = normalizeTargetAudioState(command.audio);
          const key = state && targetAudioKey(state.targetType, state.targetId);
          if (!state || !key) throw new Error('Invalid audio target');
          port.targetAudioStates.set(key, state);
          await this.applyAllSourceGains(port);
          break;
        }
        case 'preferences':
          if (Object.keys(command.patch ?? {}).some((key) => key.startsWith('preferredAudio'))) {
            throw new Error('Bridge audio devices are configured in talktome Admin');
          }
          await this.applyAllSourceGains(port);
          break;
        case 'talk':
          await this.applyPanelTalk(port, command);
          break;
        case 'audio-settings':
          result = { ok: true, message: 'Saved for browser client' };
          break;
        case 'order':
          break;
        case 'production':
          throw new Error('Bridge routing is configured in Admin Users');
        default:
          throw new Error('unsupported-action');
      }
    } catch (error) {
      result = { ok: false, reason: errorMessage(error) };
    }
    await this.sendPanelResult(port, command, result);
  }

  private async applyPanelTalk(port: PortRuntime, command: BridgePanelCommandPayload): Promise<void> {
    const action = command.action;
    if (!action || !['press', 'release', 'lock', 'unlock', 'stop'].includes(action)) {
      throw new Error('Invalid talk action');
    }
    const previousTalk = new Map(port.talk);
    const previousLocks = new Map(port.locks);
    try {
      if (action === 'press') {
        port.talk.set('panel', this.commandSelection(port, command.targetType, command.targetId));
      } else if (action === 'lock') {
        port.locks.set('panel', this.commandSelection(port, command.targetType, command.targetId));
      } else if (action === 'release') {
        port.talk.delete('panel');
      } else if (action === 'unlock') {
        port.locks.delete('panel');
      } else {
        // Stop ends every manual talk; the automatic trigger stays.
        for (const source of [...port.talk.keys()]) {
          if (source !== 'auto' && source !== 'vad') port.talk.delete(source);
        }
        port.locks.clear();
      }
      await this.applyDesiredPtt(port);
    } catch (error) {
      port.talk = previousTalk;
      port.locks = previousLocks;
      await this.applyDesiredPttSafely(port);
      throw error;
    }
  }

  private async sendPanelResult(
    port: PortRuntime,
    command: Partial<BridgePanelCommandPayload>,
    result: { ok: boolean; reason?: string; message?: string },
  ): Promise<void> {
    if (!port.sessionId || port.port.kind !== 'user') return;
    await settle(
      this.options.api.sendCommandResult(port.sessionId, {
        ...(command.commandId ? { commandId: command.commandId } : {}),
        ok: result.ok,
        ...(command.action ? { action: command.action } : {}),
        ...(command.targetType ? { targetType: command.targetType } : {}),
        ...(command.targetId === undefined ? {} : { targetId: command.targetId }),
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.message ? { message: result.message } : {}),
        report: this.panelReport(port),
      }),
      (error) => this.reportError(error, port.account.accountUri),
    );
  }

  private panelReport(port: PortRuntime): BridgePanelReport {
    const targets = this.talkTargets(port).map(({ type, id }) => ({ type, id }));
    const locked = this.resolve(port, [...port.locks.values()]).map(({ type, id }) => ({ type, id }));
    return {
      revision: port.panelSettings.revision,
      storage: port.panelSettings.storage,
      audioStates: [...port.targetAudioStates.values()].map(
        ({ targetType, targetId, volume, muted }) => ({ targetType, targetId, volume, muted })),
      runtime: {
        devices: [],
        outputSupported: false,
        talking: port.pttLive,
        targets: port.pttLive ? targets : [],
        lockedTargets: locked,
      },
    };
  }

  /** Everyone the port talks to now: the union of all active sources. */
  private talkTargets(port: PortRuntime): TalktomeTarget[] {
    return this.resolve(port, [...port.talk.values(), ...port.locks.values()]);
  }

  private resolve(port: PortRuntime, selections: TalkSelection[]): TalktomeTarget[] {
    const targets: TalktomeTarget[] = [];
    const add = (target: TalktomeTarget) => {
      if (!targets.some((existing) => sameTalktomeTarget(existing, target))) targets.push({ ...target });
    };
    for (const selection of selections) {
      if (selection.kind === 'group') serverTalkGroup(userTrigger(port.port)).forEach(add);
      else if (selection.kind === 'reply') {
        if (port.replyTarget) add(port.replyTarget);
      } else {
        selection.targets.filter((target) => this.allowedTarget(port, target)).forEach(add);
      }
    }
    return targets;
  }

  private async applyDesiredPttSafely(port: PortRuntime): Promise<void> {
    try {
      await this.applyDesiredPtt(port);
    } catch (error) {
      port.phase = 'degraded';
      port.lastError = `PTT: ${errorMessage(error)}`;
      this.reportError(error, port.account.accountUri);
      this.emitStatus(port.account);
    }
  }

  private async applyDesiredPtt(port: PortRuntime): Promise<void> {
    if (port.port.kind !== 'user' || port.phase === 'stopping' || !port.sessionId || !port.producerId) return;
    const targets = this.talkTargets(port);
    const wanted = port.talk.size + port.locks.size > 0;
    port.warning = wanted && !targets.length
      ? 'No talk target: set one in talktome Admin, or no caller to reply to'
      : undefined;
    const desired = wanted && targets.length > 0;
    const lockActive = port.locks.size > 0;
    if (port.pttOffPending) {
      await this.applyPttOff(port, false);
      if (!desired) return;
    }
    if (desired === port.pttLive) {
      if (desired && (port.reportedLock !== lockActive || port.reportedTargets !== targetsKey(targets))) {
        await this.options.api.setTalkState(port.sessionId, { talking: true, targets, lockActive });
        port.reportedLock = lockActive;
        port.reportedTargets = targetsKey(targets);
        this.emitStatus(port.account);
      }
      return;
    }
    if (!desired) {
      await this.applyPttOff(port, false);
      return;
    }
    const key = port.account.key;
    try {
      await this.options.module.setTransmitMuted(key, port.portId, false);
      // Both are needed before audio reaches anyone; sent together they
      // cost one round trip to talktome instead of two.
      const [producerState, talkState] = await Promise.all([
        this.options.api.resumeProducer(port.sessionId, port.producerId),
        this.options.api.setTalkState(port.sessionId, { talking: true, targets, lockActive }),
      ]);
      if (!producerState.ok || producerState.paused) {
        throw new Error('Talktome server did not confirm producer resume');
      }
      if (!talkState.ok || !talkState.talking) {
        throw new Error('Talktome server did not confirm talk-state true');
      }
      port.pttLive = true;
      port.pttOffPending = false;
      port.reportedLock = lockActive;
      port.reportedTargets = targetsKey(targets);
    } catch (error) {
      await this.applyPttOff(port, false).catch((rollback) =>
        this.reportError(rollback, port.account.accountUri));
      throw error;
    }
    this.emitStatus(port.account);
  }

  /** Closes talk on every layer; a failed layer is retried until it confirms. */
  private async applyPttOff(port: PortRuntime, lockActive: boolean): Promise<void> {
    if (port.port.kind !== 'user' || !port.sessionId || !port.producerId) return;
    const sessionId = port.sessionId;
    const producerId = port.producerId;
    const [mute, talkState, pause] = await Promise.allSettled([
      port.laneOpen
        ? this.options.module.setTransmitMuted(port.account.key, port.portId, true)
        : Promise.resolve(),
      this.options.api.setTalkState(sessionId, { talking: false, targets: [], lockActive }).then((state) => {
        if (!state.ok || state.talking) throw new Error('Talktome server did not confirm talk-state false');
      }),
      this.options.api.pauseProducer(sessionId, producerId).then((state) => {
        if (!state.ok || !state.paused) throw new Error('Talktome server did not confirm producer pause');
      }),
    ]);
    const sessionAbsent = [talkState, pause].some(
      (result) => result.status === 'rejected' && isSessionAbsentError(result.reason));
    const failures: unknown[] = [];
    if (mute.status === 'rejected') failures.push(mute.reason);
    if (!sessionAbsent) {
      if (talkState.status === 'rejected') failures.push(talkState.reason);
      if (pause.status === 'rejected') failures.push(pause.reason);
    }
    if (failures.length) {
      port.pttLive = true;
      port.pttOffPending = true;
      if (port.phase !== 'stopping') port.phase = 'degraded';
      const failure = combinedError('PTT safety gate failed', failures);
      port.lastError = errorMessage(failure);
      this.schedulePttSafetyRetry(port);
      this.emitStatus(port.account);
      throw failure;
    }
    this.clearPttSafetyRetry(port);
    port.pttSafetyRetryDelayMs = INITIAL_PTT_SAFETY_RETRY_MS;
    port.pttLive = false;
    port.pttOffPending = false;
    port.reportedLock = false;
    port.reportedTargets = '';
    this.emitStatus(port.account);
  }

  private schedulePttSafetyRetry(port: PortRuntime): void {
    if (port.pttSafetyRetryTimer || !port.sessionId) return;
    const generation = port.generation;
    const delay = port.pttSafetyRetryDelayMs;
    port.pttSafetyRetryDelayMs = Math.min(MAX_PTT_SAFETY_RETRY_MS, delay * 2);
    port.pttSafetyRetryTimer = setTimeout(() => {
      port.pttSafetyRetryTimer = undefined;
      if (port.generation !== generation) return;
      void this.enqueuePort(port, async () => {
        if (port.generation !== generation) return;
        try {
          await this.applyPttOff(port, false);
          await this.applyDesiredPtt(port);
        } catch (error) {
          this.reportError(error, port.account.accountUri);
        }
      });
    }, delay);
    port.pttSafetyRetryTimer.unref?.();
  }

  private clearPttSafetyRetry(port: PortRuntime): void {
    if (port.pttSafetyRetryTimer) clearTimeout(port.pttSafetyRetryTimer);
    port.pttSafetyRetryTimer = undefined;
  }

  // ---------------------------------------------------------------------
  // Tally
  // ---------------------------------------------------------------------

  private async updateActiveTally(port: PortRuntime): Promise<void> {
    const active = port.incomingTalkActive || port.moduleReceiveActive || port.receiveActiveProducers.size > 0;
    if (active === port.activeTally) return;
    port.activeTally = active;
    await this.emitTally(port, active);
  }

  private async emitTally(port: PortRuntime, active: boolean): Promise<void> {
    const mapping = this.options.accounts.getAccount(port.account.accountUri);
    for (const rule of mapping?.gpio.outputs ?? []) {
      if (rule.port !== port.portId) continue;
      try {
        await this.options.callbacks?.onTally?.({
          accountUri: port.account.accountUri,
          callIds: [...port.account.calls],
          portId: port.portId,
          gpo: rule.gpo,
          active,
        });
      } catch (error) {
        this.reportError(error, port.account.accountUri);
      }
    }
  }

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------

  private active(): boolean {
    return this.initialized && !this.disposed;
  }

  private getOrCreateAccount(uri: string): AccountRuntime {
    let account = this.accounts.get(uri);
    if (!account) {
      account = {
        accountUri: uri,
        key: this.options.accounts.getAccount(uri)?.key ?? '',
        calls: new Set(),
        contextOpen: false,
        queue: Promise.resolve(),
        ports: new Map(),
        portIssues: new Map(),
        retryDelayMs: INITIAL_RETRY_MS,
        updatedAt: Date.now(),
      };
      this.accounts.set(uri, account);
    }
    return account;
  }

  private accountUriByKey(key: string): string | undefined {
    for (const [uri, mapping] of this.options.accounts.getEnabledAccounts()) {
      if (mapping.key === key) return normalizeAccountUri(uri);
    }
    return undefined;
  }

  private accountByKey(key: string): AccountRuntime | undefined {
    for (const account of this.accounts.values()) {
      if (account.contextKey === key || account.key === key) return account;
    }
    return undefined;
  }

  private portByLane(key: string, lane: string): PortRuntime | undefined {
    return this.accountByKey(key)?.ports.get(lane);
  }

  private enqueueAccount<T>(account: AccountRuntime, operation: () => Promise<T>): Promise<T> {
    const result = account.queue.then(operation, operation);
    account.queue = result.then(() => undefined, (error) => {
      account.lastError = errorMessage(error);
      this.reportError(error, account.accountUri);
    });
    return result;
  }

  private enqueuePort<T>(port: PortRuntime, operation: () => Promise<T>): Promise<T> {
    const result = port.queue.then(operation, operation);
    port.queue = result.then(() => undefined, (error) => {
      port.lastError = errorMessage(error);
      this.reportError(error, port.account.accountUri);
    });
    return result;
  }

  private emitStatus(account: AccountRuntime): void {
    account.updatedAt = Date.now();
    try {
      const result = this.options.callbacks?.onStatus?.(this.snapshot(account));
      void Promise.resolve(result).catch((error) => this.reportError(error, account.accountUri));
    } catch (error) {
      this.reportError(error, account.accountUri);
    }
  }

  private snapshot(account: AccountRuntime): TalktomeBridgeStatus {
    const mapping = this.options.accounts.getAccount(account.accountUri);
    const ports: TalktomeBridgePortStatus[] = [...account.ports.values()].map((port) => ({
      portId: port.portId,
      kind: port.port.kind,
      label: port.port.label,
      phase: port.phase,
      input: port.input,
      output: port.output,
      ...(port.port.kind === 'user' ? { mode: port.port.trigger.mode as TalktomePttMode } : {}),
      targets: port.pttLive ? this.talkTargets(port) : serverTalkGroup(userTrigger(port.port)),
      ...(port.sessionId ? { sessionId: port.sessionId } : {}),
      consumerCount: port.consumers.size,
      pttLive: port.pttLive,
      pttLocked: port.locks.size > 0,
      receiving: port.activeTally,
      ...(port.replyTarget ? { replyTarget: { ...port.replyTarget } } : {}),
      ...(port.inputLevelDb === undefined ? {} : { inputLevelDb: port.inputLevelDb }),
      eventTransport: port.eventTransport,
      ...(port.lastError || port.warning ? { lastError: port.lastError ?? port.warning } : {}),
    }));
    for (const [portId, issue] of account.portIssues) {
      const port = this.config?.ports.find((candidate) => candidate.id === portId);
      ports.push({
        portId,
        kind: port?.kind ?? 'user',
        label: port?.label ?? portId,
        phase: 'failed',
        input: null,
        output: null,
        targets: [],
        consumerCount: 0,
        pttLive: false,
        pttLocked: false,
        receiving: false,
        eventTransport: 'disconnected',
        lastError: issue,
      });
    }
    const phases = ports.map((port) => port.phase);
    const phase: TalktomeBridgePhase = !mapping?.enabled
      ? 'disabled'
      : account.lastError && account.calls.size
        ? 'degraded'
        : (['failed', 'degraded', 'starting', 'stopping', 'connected'] as const).find((candidate) =>
            phases.includes(candidate)) ?? 'idle';
    return {
      accountUri: account.accountUri,
      key: account.key,
      phase,
      activeCallIds: [...account.calls],
      ports,
      consumerCount: ports.reduce((sum, port) => sum + port.consumerCount, 0),
      pttLive: ports.some((port) => port.pttLive),
      pttLocked: ports.some((port) => port.pttLocked),
      eventTransport: ports.find((port) => port.eventTransport !== 'disconnected')?.eventTransport ?? 'disconnected',
      ...(account.lastError ? { lastError: account.lastError } : {}),
      updatedAt: account.updatedAt,
    };
  }

  private reportError(error: unknown, accountUri?: string): void {
    try {
      this.options.callbacks?.onError?.(error, accountUri);
    } catch {
      // Error observers must not affect SIP or bridge lifecycle.
    }
  }
}

function userTrigger(port: BridgePort): BridgeTriggerConfig | undefined {
  return port.kind === 'user' ? port.trigger : undefined;
}

/** Talk group stored on the server; older servers send only `target`. */
function serverTalkGroup(trigger: BridgeTriggerConfig | undefined): TalktomeTarget[] {
  if (!trigger) return [];
  if (Array.isArray(trigger.targets)) return trigger.targets.map(({ type, id }) => ({ type, id }));
  return trigger.target ? [{ type: trigger.target.type, id: trigger.target.id }] : [];
}

/** Channel or device kind changes need a new lane and session. */
function laneChanged(
  port: PortRuntime,
  next: BridgePort,
  input: [number, number] | null,
  output: [number, number] | null,
): boolean {
  return port.port.kind !== next.kind ||
    JSON.stringify(port.input) !== JSON.stringify(input) ||
    JSON.stringify(port.output) !== JSON.stringify(output);
}

function reportKey(port: BridgePort): string {
  return port.kind === 'user' ? `user:${port.userId}` : `feed:${port.feedId}`;
}

function phaseLabel(phase: TalktomeBridgePhase): string {
  switch (phase) {
    case 'connected': return 'Connected';
    case 'starting': return 'Starting';
    case 'degraded': return 'Degraded';
    case 'failed': return 'Error';
    case 'stopping': return 'Stopping';
    default: return 'Idle';
  }
}

function numberField(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function clampDb(value: number | undefined): number {
  return Number.isFinite(value) ? Math.max(-120, Math.min(40, value as number)) : -120;
}

/** The module's stats restricted to one lane and its sources. */
function laneStats(stats: JsonObject, lane: string): JsonObject {
  const lanes = Array.isArray(stats.lanes) ? stats.lanes : [];
  const sources = Array.isArray(stats.sources) ? stats.sources : [];
  const ofLane = (entry: unknown) =>
    typeof entry === 'object' && entry !== null && (entry as JsonObject).lane === lane;
  return {
    ...stats,
    lanes: lanes.filter(ofLane),
    sources: sources.filter(ofLane),
  };
}

function targetsKey(targets: TalktomeTarget[]): string {
  return targets.map((target) => `${target.type}:${target.id}`).sort().join(',');
}

/** Reply destination of an `incoming-talk-state` entry, if the bridge may use it. */
function replyTargetFromEntry(entry: BridgeIncomingTalkEntry | null | undefined): TalktomeTarget | undefined {
  if (!entry || entry.canReply === false) return undefined;
  const type = entry.replyTargetType;
  const id = Number(entry.replyTargetId);
  // Bridge sessions talk to users and conferences; guests are browser-only.
  if ((type !== 'user' && type !== 'conference') || !Number.isSafeInteger(id) || id < 1) return undefined;
  return { type, id };
}

function producerFromPayload(payload: JsonObject): BridgeActiveProducer | undefined {
  const producerId = stringProperty(payload, 'producerId');
  const peerId = stringProperty(payload, 'peerId');
  if (!producerId || !peerId) return undefined;
  const typed = payload as unknown as BridgeProducerEventPayload;
  return {
    peerId,
    producerId,
    appData: typed.appData && typeof typed.appData === 'object' && !Array.isArray(typed.appData)
      ? typed.appData
      : {},
    ...(typeof typed.retainOnly === 'boolean' ? { retainOnly: typed.retainOnly } : {}),
    ...(typed.speakerUserId === null || typeof typed.speakerUserId === 'number'
      ? { speakerUserId: typed.speakerUserId }
      : {}),
    ...(typed.speakerName === null || typeof typed.speakerName === 'string'
      ? { speakerName: typed.speakerName }
      : {}),
    ...(typed.speakerKind === null || typeof typed.speakerKind === 'string'
      ? { speakerKind: typed.speakerKind }
      : {}),
  };
}

function stringProperty(object: JsonObject, key: string): string | undefined {
  const value = object[key];
  return typeof value === 'string' && value ? value : undefined;
}

function requireCallId(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('callId is required');
  return value.trim();
}

function validateInterval(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  label: string,
): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) {
    throw new Error(`${label} must be between ${minimum} and ${maximum} ms`);
  }
  return result;
}

async function settle(promise: Promise<unknown>, onError: (error: unknown) => void): Promise<void> {
  try {
    await promise;
  } catch (error) {
    onError(error);
  }
}

function combinedError(message: string, errors: unknown[]): Error {
  const detail = errors.map(errorMessage).join('; ');
  const combined = new Error(detail ? `${message}: ${detail}` : message) as Error & { errors: unknown[] };
  combined.errors = errors;
  return combined;
}

/**
 * mediasoup_bridge ctrl_tcp commands take a single IP token, so hostnames
 * from talktome's announced media address are resolved here first.
 */
async function resolveMediaEndpointIp(ipOrHost: string): Promise<string> {
  if (typeof ipOrHost !== 'string' || !ipOrHost.trim()) {
    throw new Error('Talktome media endpoint address is empty');
  }
  const trimmed = ipOrHost.trim();
  if (isIP(trimmed)) return trimmed;
  if (trimmed.startsWith('[') && trimmed.endsWith(']') && isIP(trimmed.slice(1, -1))) {
    return trimmed.slice(1, -1);
  }
  try {
    return (await dnsLookup(trimmed)).address;
  } catch (error) {
    throw new Error(
      `Cannot resolve talktome media endpoint "${trimmed}": ${errorMessage(error)}. ` +
        'Set the talktome server announced/public media address to a routable IP reachable from this host.',
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  const status = Number(candidate.status ?? candidate.statusCode ?? candidate.response?.status);
  return Number.isFinite(status) ? status : undefined;
}

function isSessionAbsentError(error: unknown): boolean {
  if (statusOf(error) === 404) return true;
  return error instanceof Error && /session not found/i.test(error.message);
}
