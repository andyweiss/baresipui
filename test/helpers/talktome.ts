import { vi } from 'vitest';
import type { TalktomeAccountMapping } from '~/server/services/talktome-bridge-config';
import type { TalktomePttMode, TalktomeTarget } from '~/types';
import type {
  BridgeActiveProducer,
  BridgeAnnounceResponse,
  BridgeApi,
  BridgeConsumer,
  BridgeControlEvent,
  BridgeFeedPort,
  BridgePort,
  BridgeRuntimeConfig,
  BridgeSessionEndpoint,
  BridgeUserPort,
} from '~/server/services/talktome/types';
import type { TalktomeModuleController } from '~/server/services/talktome/module-controller';
import { inputDeviceId, outputDeviceId } from '~/server/services/talktome/virtual-inventory';

export const ACCOUNT_URI = 'sip:studio@example.com';
export const ACCOUNT_KEY = 'studio';

export function makeMapping(
  overrides: Partial<TalktomeAccountMapping> = {},
): TalktomeAccountMapping {
  return {
    enabled: true,
    key: ACCOUNT_KEY,
    label: 'Studio',
    mixLocalCallers: true,
    bitrateBps: 64_000,
    prerollMs: 0,
    previousAudioSource: '',
    previousAudioPlayer: '',
    ...overrides,
    gpio: {
      inputs: overrides.gpio?.inputs ?? [],
      outputs: overrides.gpio?.outputs ?? [],
    },
  };
}

export interface UserPortOptions {
  userId: number;
  key?: string;
  channel?: [number, number];
  outputChannel?: [number, number] | null;
  mode?: TalktomePttMode;
  targets?: TalktomeTarget[];
  thresholdDb?: number;
  catalog?: TalktomeTarget[];
  inputGainDb?: number;
  outputGainDb?: number;
  testToneHz?: number;
}

/** A talktome user port as Admin assigns it to one SIP account device. */
export function makeUserPort(options: UserPortOptions): BridgeUserPort {
  const key = options.key ?? ACCOUNT_KEY;
  const channel = options.channel ?? [1, 2];
  const output = options.outputChannel === undefined ? channel : options.outputChannel;
  const targets = options.targets ?? [{ type: 'conference', id: 9 }];
  const catalog = options.catalog ?? [
    ...targets,
    { type: 'conference', id: 9 },
    { type: 'conference', id: 10 },
    { type: 'user', id: 77 },
  ];
  return {
    id: `user-${options.userId}`,
    kind: 'user',
    userId: options.userId,
    feedId: null,
    label: `User ${options.userId}`,
    enabled: true,
    input: { deviceId: inputDeviceId(key), leftChannel: channel[0], rightChannel: channel[1] },
    output: output
      ? { deviceId: outputDeviceId(key), leftChannel: output[0], rightChannel: output[1] }
      : { deviceId: 'bridge:none', leftChannel: 1, rightChannel: 1 },
    trigger: {
      mode: options.mode ?? 'audio-level',
      target: targets[0] ?? null,
      targets,
      thresholdDb: options.thresholdDb ?? -45,
    },
    triggerTargets: dedupe(catalog).map((target) => ({ ...target, name: `${target.type} ${target.id}` })),
    ...(options.inputGainDb === undefined && options.outputGainDb === undefined
      ? {}
      : {
          audioLevels: {
            input: { gainDb: options.inputGainDb ?? 0, muted: false },
            output: { gainDb: options.outputGainDb ?? 0, muted: false },
          },
        }),
    testToneHz: options.testToneHz ?? 0,
    updatedAt: null,
  };
}

export function makeFeedPort(feedId: number, key = ACCOUNT_KEY, channel: [number, number] = [1, 2]): BridgeFeedPort {
  return {
    id: `feed-${feedId}`,
    kind: 'feed',
    userId: null,
    feedId,
    label: `Feed ${feedId}`,
    enabled: true,
    input: { deviceId: inputDeviceId(key), leftChannel: channel[0], rightChannel: channel[1] },
    output: null,
    testToneHz: 0,
    updatedAt: null,
  };
}

function dedupe(targets: TalktomeTarget[]): TalktomeTarget[] {
  const seen = new Map<string, TalktomeTarget>();
  for (const target of targets) seen.set(`${target.type}:${target.id}`, target);
  return [...seen.values()];
}

export function makeActiveProducer(producerId: string, speakerUserId = 77): BridgeActiveProducer {
  return {
    peerId: `peer-${producerId}`,
    producerId,
    appData: { source: 'test' },
    speakerUserId,
    speakerName: 'Remote',
    speakerKind: 'user',
  };
}

export function makeConsumer(producerId: string): BridgeConsumer {
  return {
    id: `consumer-${producerId}`,
    producerId,
    kind: 'audio',
    rtpParameters: {
      codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48_000, channels: 2 }],
      encodings: [{ ssrc: 123_456 }],
    },
    transport: { ip: '127.0.0.1', port: 50_004, protocol: 'udp', rtcpMux: true, comedia: true },
  };
}

interface ControlledStream {
  response: Response;
  controller: ReadableStreamDefaultController<Uint8Array>;
}

function controlledEventStream(): ControlledStream {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  return {
    response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    controller,
  };
}

/**
 * Fake talktome server plus fake module. `ports` is what talktome Admin
 * assigned; `setPorts` publishes a new config revision for the next poll.
 */
export function makeBridgeHarness(
  accountsByUri: Record<string, TalktomeAccountMapping>,
  initialPorts: BridgePort[],
  initialActiveProducers: Record<string, BridgeActiveProducer[]> = {},
) {
  let ports = initialPorts.map((port) => structuredClone(port));
  let revision = 1;
  const streams = new Map<string, ControlledStream>();
  const order: string[] = [];
  const activeProducers = new Map(Object.entries(initialActiveProducers));
  const config = (): BridgeRuntimeConfig => ({
    bridgeId: 'bridge-main',
    revision: `revision-${revision}`,
    ports: ports.map((port) => structuredClone(port)),
  });

  const announcement = (): BridgeAnnounceResponse => ({
    bridge: {
      id: 'bridge-main',
      name: 'Test bridge',
      platform: 'test',
      host: '127.0.0.1',
      inventory: { host: '127.0.0.1', devices: [] },
      connectedAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
      remoteAddress: null,
      stale: false,
    },
    bridgeToken: 'announced-token',
    config: config(),
  });

  const api = {
    announce: vi.fn(async () => announcement()),
    getConfig: vi.fn(async () => config()),
    postStatus: vi.fn(async () => ({ ok: true })),
    disconnect: vi.fn(async () => ({ ok: true })),
    createSession: vi.fn(async (_bridgeId: string, endpoint: BridgeSessionEndpoint) => {
      const port = ports.find((candidate) => candidate.id === endpoint.portId);
      if (!port) throw new Error(`Unknown test port ${endpoint.portId}`);
      order.push(`session:${endpoint.portId}`);
      return { sessionId: `session-${endpoint.portId}`, port: structuredClone(port) };
    }),
    deleteSession: vi.fn(async (sessionId: string) => {
      streams.delete(sessionId);
      return { ok: true };
    }),
    heartbeat: vi.fn(async () => ({ ok: true })),
    pollEvents: vi.fn(async () => []),
    openEventStream: vi.fn(async (sessionId: string) => {
      const stream = controlledEventStream();
      streams.set(sessionId, stream);
      return stream.response;
    }),
    getActiveProducers: vi.fn(async (sessionId: string) => [
      ...(activeProducers.get(sessionId) ?? []),
    ]),
    createPlainSendTransport: vi.fn(async (sessionId: string) => ({
      id: `transport-${sessionId}`,
      ip: '127.0.0.1',
      port: 40_000,
      protocol: 'udp',
      payloadType: 111,
      ssrc: 987_654,
    })),
    createProducer: vi.fn(async (sessionId: string) => ({ id: `local-${sessionId}` })),
    pauseProducer: vi.fn(async () => ({ ok: true, paused: true })),
    resumeProducer: vi.fn(async () => ({ ok: true, paused: false })),
    setTalkState: vi.fn(async (_sessionId: string, request: { talking: boolean; targets: TalktomeTarget[] }) => ({
      ok: true,
      talking: request.talking,
      targets: request.targets,
    })),
    createConsumer: vi.fn(async (_sessionId: string, producerId: string) => {
      order.push(`consumer:${producerId}`);
      return makeConsumer(producerId);
    }),
    resumeConsumer: vi.fn(async (_sessionId: string, consumerId: string) => {
      order.push(`resume:${consumerId.replace(/^consumer-/, '')}`);
      return { ok: true };
    }),
    deleteConsumer: vi.fn(async () => ({ ok: true })),
    sendCommandResult: vi.fn(async () => ({ ok: true })),
  };

  const module = {
    openContext: vi.fn(async () => undefined),
    configureContext: vi.fn(async () => undefined),
    closeContext: vi.fn(async () => undefined),
    openLane: vi.fn(async (_key: string, lane: string) => {
      order.push(`lane:${lane}`);
    }),
    closeLane: vi.fn(async () => undefined),
    bindTransmit: vi.fn(async () => undefined),
    setTransmitMuted: vi.fn(async () => undefined),
    setTransmitGain: vi.fn(async () => undefined),
    setTestTone: vi.fn(async () => undefined),
    setVad: vi.fn(async () => undefined),
    setPreroll: vi.fn(async () => undefined),
    reserveSource: vi.fn(async (_key: string, _lane: string, sourceId: string) => {
      order.push(`reserve:${sourceId}`);
      return { localRecvPort: 51_000 };
    }),
    addSource: vi.fn(async (_key: string, endpoint: { producerId: string }) => {
      order.push(`add:${endpoint.producerId}`);
    }),
    removeSource: vi.fn(async () => undefined),
    setSourceGain: vi.fn(async () => undefined),
    getStats: vi.fn(async () => ({ lanes: [], sources: [] })),
  };

  const accounts = {
    getAccount: vi.fn((uri: string) => accountsByUri[uri]),
    getEnabledAccounts: vi.fn(
      () => Object.entries(accountsByUri).filter(([, mapping]) => mapping.enabled) as Array<
        [string, TalktomeAccountMapping]
      >,
    ),
  };

  return {
    api,
    module,
    accounts,
    order,
    setPorts(next: BridgePort[]) {
      ports = next.map((port) => structuredClone(port));
      revision += 1;
    },
    setActiveProducers(sessionId: string, producers: BridgeActiveProducer[]) {
      activeProducers.set(sessionId, [...producers]);
    },
    hasStream(sessionId: string): boolean {
      return streams.has(sessionId);
    },
    async waitForStream(sessionId: string): Promise<void> {
      for (let attempt = 0; attempt < 100 && !streams.has(sessionId); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (!streams.has(sessionId)) throw new Error(`Event stream ${sessionId} was not opened`);
    },
    emitEvent(sessionId: string, event: BridgeControlEvent): void {
      const stream = streams.get(sessionId);
      if (!stream) throw new Error(`Event stream ${sessionId} is not open`);
      stream.controller.enqueue(
        new TextEncoder().encode(`event: bridge-event\nid: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`),
      );
    },
  };
}

export async function flushMicrotasks(turns = 30): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

/** Lets queued promise chains and zero-delay timers run. */
export async function settleAsync(rounds = 5): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export function asBridgeApi(value: object): BridgeApi {
  return value as BridgeApi;
}

export function asModule(value: object): TalktomeModuleController {
  return value as TalktomeModuleController;
}
