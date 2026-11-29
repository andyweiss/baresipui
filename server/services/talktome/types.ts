import type {
  TalktomeAccountMapping,
  TalktomePttMode,
  TalktomeTarget,
} from '../talktome-bridge-config';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}

export interface BridgeAudioChannelPair {
  label: string;
  left_channel: number;
  right_channel: number;
}

export interface BridgeAudioDevice {
  id: string;
  name: string;
  direction: 'input' | 'output';
  is_default: boolean;
  max_channels: number;
  supports_48k: boolean;
  channel_pairs: BridgeAudioChannelPair[];
}

export interface BridgeInventory {
  host: string;
  devices: BridgeAudioDevice[];
}

export interface BridgeAnnounceRequest {
  bridgeId: string;
  bridgeName?: string;
  name?: string;
  platform: string;
  /** baresipui release, shown on the talktome admin status page. */
  clientVersion?: string;
  inventory: BridgeInventory;
}

export interface BridgeRegistryEntry {
  id: string;
  name: string;
  platform: string;
  host: string;
  inventory: BridgeInventory;
  connectedAt: string;
  lastSeenAt: string;
  remoteAddress: string | null;
  stale: boolean;
}

export interface BridgePortDeviceSelection {
  deviceId: string;
  leftChannel: number;
  rightChannel: number;
}

export interface BridgeTriggerConfig {
  mode: TalktomePttMode;
  /** Legacy first entry of `targets`. */
  target: TalktomeTarget | null;
  /** Talk group; older servers send only `target`. */
  targets?: TalktomeTarget[];
  thresholdDb: number;
}

export interface BridgeTriggerTarget extends TalktomeTarget {
  name: string;
}

export interface BridgeUserPort {
  id: string;
  kind: 'user';
  userId: number;
  feedId: null;
  label: string;
  enabled: boolean;
  input: BridgePortDeviceSelection;
  output: BridgePortDeviceSelection;
  trigger: BridgeTriggerConfig;
  triggerTargets: BridgeTriggerTarget[];
  /** Port gain and mute set in talktome Admin (v1.5.13+). */
  audioLevels?: BridgePortAudioLevels;
  /** Admin test tone replacing the input: 0, 400 or 1000 Hz. */
  testToneHz?: number;
  updatedAt: string | null;
}

export interface BridgePortAudioLevel {
  /** -40 to +40 dB. */
  gainDb: number;
  muted: boolean;
  /** Input noise suppression of the official client; not applied here. */
  noiseSuppression?: boolean;
}

export interface BridgePortAudioLevels {
  /** SIP caller toward talktome. */
  input: BridgePortAudioLevel;
  /** talktome toward the SIP caller; feeds have none. */
  output?: BridgePortAudioLevel;
}

export interface BridgeFeedPort {
  id: string;
  kind: 'feed';
  userId: null;
  feedId: number;
  label: string;
  enabled: boolean;
  input: BridgePortDeviceSelection;
  output: null;
  audioLevels?: BridgePortAudioLevels;
  testToneHz?: number;
  updatedAt: string | null;
}

export type BridgePort = BridgeUserPort | BridgeFeedPort;

export interface BridgeRuntimeConfig {
  bridgeId: string;
  revision: string;
  ports: BridgePort[];
}

export interface BridgeAnnounceResponse {
  bridge: BridgeRegistryEntry;
  bridgeToken: string;
  config: BridgeRuntimeConfig;
  /** Present when the server includes app/server version on announce. */
  appVersion?: string;
}

export interface BridgeHealthResponse {
  ok: boolean;
  serverStartedAt?: string;
  /** Present when the server exposes appVersion on GET /api/v1/health. */
  appVersion?: string;
}

export interface BridgeSessionResponse {
  sessionId: string;
  port: BridgePort;
  /** Remote panel state of the bridge user (talktome v1.5.12+). */
  panelSettings?: JsonObject | null;
  targetAudioStates?: JsonValue[];
}

/** talktome port id (`user-12`, `feed-3`) of this bridge. */
export interface BridgeSessionEndpoint {
  portId: string;
}

export interface BridgePortMeter {
  rmsDb: number;
  peakDb: number;
}

/** One port's state for talktome Admin, keyed `user:12` / `feed:3`. */
export interface BridgePortReport {
  state: string;
  error?: string;
  input?: BridgePortMeter;
  output?: BridgePortMeter;
}

export interface BridgeStatusRequest {
  ports: Record<string, BridgePortReport>;
}

export interface BridgePlainSendTransport {
  id: string;
  ip: string;
  port: number;
  protocol: string;
  payloadType: number;
  ssrc: number;
}

export interface BridgeProducer {
  id: string;
}

export interface BridgeProducerState {
  ok: boolean;
  paused: boolean;
}

export interface BridgeRtpCodecParameters {
  mimeType: string;
  payloadType: number;
  clockRate: number;
  channels?: number;
  parameters?: Record<string, JsonPrimitive>;
  rtcpFeedback?: JsonObject[];
}

export interface BridgeRtpEncodingParameters {
  ssrc?: number;
  [key: string]: JsonValue | undefined;
}

export interface BridgeRtpParameters {
  codecs: BridgeRtpCodecParameters[];
  encodings: BridgeRtpEncodingParameters[];
  rtcp?: {
    cname?: string;
    reducedSize?: boolean;
    mux?: boolean;
  };
}

export interface BridgeConsumerTransport {
  ip: string;
  port: number;
  protocol: string;
  rtcpMux: true;
  comedia: true;
}

export interface BridgeConsumer {
  id: string;
  producerId: string;
  kind: string;
  rtpParameters: BridgeRtpParameters;
  transport: BridgeConsumerTransport;
}

export interface BridgeActiveProducer {
  peerId: string;
  producerId: string;
  appData: JsonObject;
  retainOnly?: boolean;
  speakerUserId?: number | null;
  speakerName?: string | null;
  speakerKind?: string | null;
}

export interface BridgeActiveProducersResponse {
  producers: BridgeActiveProducer[];
}

export interface BridgeControlEvent<TPayload = JsonObject> {
  id: string;
  event: BridgeControlEventName;
  payload: TPayload;
  at: string;
}

export type BridgeControlEventName =
  | 'new-producer'
  | 'producer-closed'
  | 'consumer-closed'
  | 'incoming-talk-state'
  | 'api-talk-command'
  | 'api-target-audio-command'
  | 'panel-command'
  | 'panel-state-request'
  | 'session-kicked';

export interface BridgeProducerEventPayload {
  peerId: string;
  producerId: string;
  appData: JsonObject;
  retainOnly?: boolean;
  speakerUserId?: number | null;
  speakerName?: string | null;
  speakerKind?: string | null;
}

export interface BridgeConsumerClosedPayload {
  consumerId: string;
  producerId?: string;
}

export interface BridgeIncomingTalkEntry {
  targetType: 'user' | 'conference' | 'guest';
  targetId: number | string;
  /** Where Reply talks to: the caller, or the conference they used. */
  replyTargetType?: 'user' | 'conference' | 'guest';
  replyTargetId?: number | string;
  /** False when the bridge may not talk into that conference. */
  canReply?: boolean;
  at: number;
}

export interface BridgeIncomingTalkStatePayload {
  reason?: string;
  at?: string;
  state?: {
    userId?: number | null;
    guestId?: string | null;
    addressedNow?: BridgeIncomingTalkEntry[];
    replyTarget?: BridgeIncomingTalkEntry | null;
  };
}

export type BridgeTalkCommandAction = 'press' | 'release' | 'lock-toggle';

export interface BridgeTalkCommandPayload {
  commandId?: string;
  sentAt?: string;
  action: BridgeTalkCommandAction;
  targetType?: 'conference' | 'user' | 'reply';
  targetId?: number;
  inputKey?: string;
  /** On release: the press was a tap and talktome asks to latch it. */
  tapToLock?: boolean;
}

export type BridgeTargetAudioAction = 'volume-up' | 'volume-down' | 'mute-toggle';

export interface BridgeTargetAudioCommandPayload {
  commandId?: string;
  sentAt?: string;
  action: BridgeTargetAudioAction;
  targetType: 'conference' | 'user' | 'feed';
  targetId: number;
  step?: number;
}

export interface BridgeTalkStateRequest {
  talking: boolean;
  targets: TalktomeTarget[];
  lockActive: boolean;
}

export interface BridgeTalkStateResponse {
  ok: boolean;
  talking: boolean;
  targets: TalktomeTarget[];
}

export interface BridgeCommandResultRequest {
  /** Omitted when only refreshing the remote panel report. */
  commandId?: string;
  ok: boolean;
  action?: string;
  targetType?: string;
  targetId?: number;
  reason?: string;
  message?: string;
  volume?: number;
  muted?: boolean;
  report?: BridgePanelReport;
}

export type BridgePanelCommandKind =
  | 'talk'
  | 'target-audio'
  | 'audio-settings'
  | 'preferences'
  | 'production'
  | 'order';

/** Remote panel change forwarded to the bridge session (talktome v1.5.12+). */
export interface BridgePanelCommandPayload {
  commandId?: string;
  kind: BridgePanelCommandKind;
  action?: 'press' | 'release' | 'lock' | 'unlock' | 'stop';
  targetType?: 'conference' | 'user' | 'feed' | 'reply';
  targetId?: number;
  inputKey?: string;
  audio?: JsonObject;
  patch?: JsonObject;
  panelSettings?: JsonObject;
}

/** What the remote panel shows for this bridge user. */
export interface BridgePanelReport {
  revision: number;
  storage: Record<string, string>;
  audioStates: Array<{ targetType: string; targetId: number; volume: number; muted: boolean }>;
  runtime: {
    devices: [];
    outputSupported: false;
    talking: boolean;
    targets: Array<{ type: string; id: number }>;
    lockedTargets: Array<{ type: string; id: number }>;
  };
}

export interface BridgeMediaDiagnostics {
  input?: BridgePortMeter & { capturedFrames?: number };
  outputs?: Array<BridgePortMeter & { streamId?: string; decodedFrames?: number }>;
  errors?: string[];
  module?: JsonValue;
}

export interface BridgeLifecycleEvent {
  event: string;
  detail?: string;
}

export interface BridgeHeartbeatRequest {
  mediaDiagnostics?: BridgeMediaDiagnostics | null;
  lifecycleEvents?: BridgeLifecycleEvent[];
}

export interface BridgePollEventsResponse {
  events: BridgeControlEvent[];
}

export interface BridgeOkResponse {
  ok: boolean;
}

export interface BridgeApi {
  announce(request: BridgeAnnounceRequest): Promise<BridgeAnnounceResponse>;
  getHealth?(): Promise<BridgeHealthResponse>;
  getConfig(bridgeId: string): Promise<BridgeRuntimeConfig>;
  /** Port states and meters for talktome Admin; also keeps the bridge fresh. */
  postStatus(bridgeId: string, request: BridgeStatusRequest): Promise<BridgeOkResponse>;
  disconnect?(bridgeId: string): Promise<BridgeOkResponse>;
  createSession(
    bridgeId: string,
    endpoint: BridgeSessionEndpoint,
  ): Promise<BridgeSessionResponse>;
  deleteSession(sessionId: string, reason?: string): Promise<BridgeOkResponse>;
  heartbeat(
    sessionId: string,
    request: BridgeHeartbeatRequest,
  ): Promise<BridgeOkResponse>;
  pollEvents(sessionId: string, signal?: AbortSignal): Promise<BridgeControlEvent[]>;
  openEventStream(sessionId: string, signal: AbortSignal): Promise<Response>;
  getActiveProducers(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<BridgeActiveProducer[]>;
  createPlainSendTransport(sessionId: string): Promise<BridgePlainSendTransport>;
  createProducer(
    sessionId: string,
    payloadType?: number,
    ssrc?: number,
  ): Promise<BridgeProducer>;
  pauseProducer(sessionId: string, producerId: string): Promise<BridgeProducerState>;
  resumeProducer(sessionId: string, producerId: string): Promise<BridgeProducerState>;
  setTalkState(
    sessionId: string,
    request: BridgeTalkStateRequest,
  ): Promise<BridgeTalkStateResponse>;
  createConsumer(sessionId: string, producerId: string): Promise<BridgeConsumer>;
  resumeConsumer(sessionId: string, consumerId: string): Promise<BridgeOkResponse>;
  deleteConsumer(sessionId: string, consumerId: string): Promise<BridgeOkResponse>;
  sendCommandResult(
    sessionId: string,
    result: BridgeCommandResultRequest,
  ): Promise<BridgeOkResponse>;
}

export interface AccountMappingProvider {
  getAccount(accountUri: string): TalktomeAccountMapping | undefined;
  getEnabledAccounts(): Array<[string, TalktomeAccountMapping]>;
}
