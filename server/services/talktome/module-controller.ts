import type { JsonObject, JsonValue } from './types';

export interface ModuleCommandExecutor {
  /**
   * Executes a correlated ctrl_tcp command and resolves with its response.
   * The parent integration can implement this over BaresipConnection/parser.
   */
  execute(command: string, params?: string): Promise<unknown>;
}

export interface ReservedModuleSource {
  localRecvPort: number;
}

export interface ModuleSourceEndpoint {
  /** Module source id: unique per context, `<lane>/<producerId>`. */
  producerId: string;
  ip: string;
  port: number;
  payloadType: number;
  ssrc?: number;
}

export interface ModuleContextConfig {
  mixLocalCallers: boolean;
  bitrateBps: number;
}

/** Channels of the account's stereo frame: [1,1], [2,2] or [1,2]; null = none. */
export type ModuleChannelPair = [number, number] | null;

export interface ModuleLaneConfig {
  input: ModuleChannelPair;
  output: ModuleChannelPair;
  /** Opus bitrate per channel; a stereo lane gets twice this. */
  bitrateBps: number;
}

export interface TalktomeModuleController {
  openContext(key: string): Promise<void>;
  configureContext(key: string, config: ModuleContextConfig): Promise<void>;
  closeContext(key: string): Promise<void>;
  /** Opens or reconfigures the lane of one talktome port. */
  openLane(key: string, lane: string, config: ModuleLaneConfig): Promise<void>;
  closeLane(key: string, lane: string): Promise<void>;
  bindTransmit(
    key: string,
    lane: string,
    endpoint: { ip: string; port: number; payloadType: number; ssrc: number },
  ): Promise<void>;
  setTransmitMuted(key: string, lane: string, muted: boolean): Promise<void>;
  /** Linear port input gain toward talktome, 0 to 100 (+40 dB). */
  setTransmitGain(key: string, lane: string, gain: number): Promise<void>;
  /** talktome Admin test tone: 0 (off), 400 or 1000 Hz. */
  setTestTone(key: string, lane: string, hz: number): Promise<void>;
  /** Audio-level trigger checked in the module every 20 ms; null turns it off. */
  setVad(key: string, lane: string, thresholdDb: number | null): Promise<void>;
  /** Delays the lane's transmit audio by 0–500 ms (20 ms steps). */
  setPreroll(key: string, lane: string, ms: number): Promise<void>;
  reserveSource(key: string, lane: string, sourceId: string): Promise<ReservedModuleSource>;
  addSource(key: string, endpoint: ModuleSourceEndpoint): Promise<void>;
  removeSource(key: string, sourceId: string): Promise<void>;
  /** Linear playout gain from 0 (silent) through 1 (unchanged) to 100 (+40 dB). */
  setSourceGain(key: string, sourceId: string, gain: number): Promise<void>;
  getStats(key: string): Promise<JsonObject>;
}

/**
 * Exact adapter for the mediasoup_bridge custom ctrl_tcp command protocol.
 */
export class CtrlTcpTalktomeModuleController implements TalktomeModuleController {
  constructor(private readonly executor: ModuleCommandExecutor) {}

  async openContext(key: string): Promise<void> {
    await this.command('ms_ctx_open', [contextKey(key)]);
  }

  async configureContext(key: string, config: ModuleContextConfig): Promise<void> {
    if (!config || typeof config.mixLocalCallers !== 'boolean') {
      throw new Error('mixLocalCallers must be a boolean');
    }
    await this.command('ms_ctx_config', [
      contextKey(key),
      config.mixLocalCallers ? 'party-line' : 'isolated',
      bitrate(config.bitrateBps),
    ]);
  }

  async closeContext(key: string): Promise<void> {
    await this.command('ms_ctx_close', [contextKey(key)]);
  }

  async openLane(key: string, lane: string, config: ModuleLaneConfig): Promise<void> {
    const channels = (pair: ModuleChannelPair): string[] => {
      if (pair === null) return ['0', '0'];
      const [left, right] = pair;
      if (
        !Number.isInteger(left) || !Number.isInteger(right) ||
        left < 1 || left > 2 || right < 1 || right > 2 ||
        (left !== right && right !== left + 1)
      ) {
        throw new Error('Lane channels must be 1/1, 2/2 or 1/2');
      }
      return [String(left), String(right)];
    };
    const perChannel = Number(config.bitrateBps);
    const stereo = config.input !== null && config.input[0] !== config.input[1];
    await this.command('ms_lane_open', [
      contextKey(key),
      laneId(lane),
      ...channels(config.input),
      ...channels(config.output),
      bitrate(Math.min(510_000, stereo ? perChannel * 2 : perChannel)),
    ]);
  }

  async closeLane(key: string, lane: string): Promise<void> {
    await this.command('ms_lane_close', [contextKey(key), laneId(lane)]);
  }

  async bindTransmit(
    key: string,
    lane: string,
    endpoint: { ip: string; port: number; payloadType: number; ssrc: number },
  ): Promise<void> {
    await this.command('ms_bridge_tx', [
      contextKey(key),
      laneId(lane),
      token(endpoint.ip, 'IP address'),
      port(endpoint.port),
      payloadType(endpoint.payloadType),
      positiveInteger(endpoint.ssrc, 'SSRC'),
    ]);
  }

  async setTransmitMuted(key: string, lane: string, muted: boolean): Promise<void> {
    await this.command('ms_bridge_tx_mute', [
      contextKey(key),
      laneId(lane),
      muted ? 'on' : 'off',
    ]);
  }

  async setTransmitGain(key: string, lane: string, gain: number): Promise<void> {
    await this.command('ms_lane_gain', [
      contextKey(key),
      laneId(lane),
      gainPermille(gain, 'Transmit gain'),
    ]);
  }

  async setTestTone(key: string, lane: string, hz: number): Promise<void> {
    if (hz !== 0 && hz !== 400 && hz !== 1000) {
      throw new Error('Test tone must be 0, 400 or 1000 Hz');
    }
    await this.command('ms_lane_tone', [contextKey(key), laneId(lane), String(hz)]);
  }

  async setVad(key: string, lane: string, thresholdDb: number | null): Promise<void> {
    if (thresholdDb !== null && (!Number.isFinite(thresholdDb) || thresholdDb < -96 || thresholdDb > 0)) {
      throw new Error('VAD threshold must be from -96 to 0 dB');
    }
    await this.command('ms_lane_vad', [
      contextKey(key),
      laneId(lane),
      thresholdDb === null ? 'off' : thresholdDb.toFixed(1),
    ]);
  }

  async setPreroll(key: string, lane: string, ms: number): Promise<void> {
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > 500) {
      throw new Error('Pre-roll must be 0 to 500 ms');
    }
    await this.command('ms_lane_preroll', [contextKey(key), laneId(lane), String(ms)]);
  }

  async reserveSource(
    key: string,
    lane: string,
    sourceId: string,
  ): Promise<ReservedModuleSource> {
    const response = await this.command('ms_src_reserve', [
      contextKey(key),
      laneId(lane),
      token(sourceId, 'source ID'),
    ]);
    const decoded = decodeCommandPayload(response);
    if (!isRecord(decoded)) {
      throw new Error('ms_src_reserve returned no structured response');
    }
    const localRecvPort = Number(
      decoded.localRecvPort ?? decoded.local_recv_port ?? decoded.port,
    );
    if (!Number.isSafeInteger(localRecvPort) || localRecvPort < 1 || localRecvPort > 65_535) {
      throw new Error('ms_src_reserve returned an invalid localRecvPort');
    }
    return { localRecvPort };
  }

  async addSource(key: string, endpoint: ModuleSourceEndpoint): Promise<void> {
    await this.command('ms_bridge_addsrc', [
      contextKey(key),
      token(endpoint.producerId, 'source ID'),
      token(endpoint.ip, 'IP address'),
      port(endpoint.port),
      payloadType(endpoint.payloadType),
      ...(endpoint.ssrc === undefined
        ? []
        : [positiveInteger(endpoint.ssrc, 'SSRC')]),
    ]);
  }

  async removeSource(key: string, sourceId: string): Promise<void> {
    await this.command('ms_bridge_delsrc', [
      contextKey(key),
      token(sourceId, 'source ID'),
    ]);
  }

  async setSourceGain(key: string, sourceId: string, gain: number): Promise<void> {
    await this.command('ms_src_gain', [
      contextKey(key),
      token(sourceId, 'source ID'),
      gainPermille(gain, 'Source gain'),
    ]);
  }

  async getStats(key: string): Promise<JsonObject> {
    const response = await this.command('ms_bridge_stat', [contextKey(key)]);
    const decoded = decodeCommandPayload(response);
    if (!isRecord(decoded)) {
      throw new Error('ms_bridge_stat returned no structured response');
    }
    return toJsonObject(decoded);
  }

  private async command(command: string, parameters: string[]): Promise<unknown> {
    const response = await this.executor.execute(command, parameters.join(' '));
    // Validate every acknowledgement, including void commands such as mute.
    // ctrl_tcp can return a nominal response envelope with a textual failure.
    decodeCommandPayload(response);
    return response;
  }
}

function decodeCommandPayload(value: unknown): unknown {
  let candidate = value;
  if (isRecord(candidate)) {
    if (candidate.ok === false) {
      throw new Error('Module command was not acknowledged');
    }
    if (candidate.error) {
      throw new Error(
        typeof candidate.error === 'string'
          ? candidate.error
          : `Module command failed: ${JSON.stringify(candidate.error)}`,
      );
    }
    if ('data' in candidate) candidate = candidate.data;
    else if ('response' in candidate && candidate.response !== true) {
      candidate = candidate.response;
    }
  }
  if (typeof candidate !== 'string') return candidate;

  const trimmed = candidate.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const objectStart = trimmed.indexOf('{');
    const objectEnd = trimmed.lastIndexOf('}');
    if (objectStart >= 0 && objectEnd > objectStart) {
      try {
        return JSON.parse(trimmed.slice(objectStart, objectEnd + 1)) as unknown;
      } catch {
        // The original text below is more useful than the nested parse error.
      }
    }
    if (/\b(error|failed|invalid)\b/i.test(trimmed)) {
      throw new Error(`Module command failed: ${trimmed.slice(0, 500)}`);
    }
    return { message: trimmed };
  }
}

function contextKey(value: string): string {
  const result = token(value, 'context key');
  if (result.length > 120 || !/^[A-Za-z0-9_.:@-]+$/.test(result)) {
    throw new Error('Module context key is not command-safe');
  }
  return result;
}

function laneId(value: string): string {
  const result = token(value, 'lane id');
  if (result.length > 60 || !/^[A-Za-z0-9_.:-]+$/.test(result)) {
    throw new Error('Module lane id is not command-safe');
  }
  return result;
}

function bitrate(value: number): string {
  if (!Number.isSafeInteger(value) || value < 6_000 || value > 510_000) {
    throw new Error('bitrateBps must be an integer from 6000 to 510000');
  }
  return String(value);
}

function token(value: string, label: string): string {
  if (typeof value !== 'string' || !value || /[\s\0\r\n]/.test(value)) {
    throw new Error(`${label} is missing or contains command separators`);
  }
  return value;
}

function port(value: number): string {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new Error('Port must be an integer from 1 to 65535');
  }
  return String(value);
}

function payloadType(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0 || value > 127) {
    throw new Error('RTP payload type must be an integer from 0 to 127');
  }
  return String(value);
}

/** The module takes integer permille so it never parses decimals. */
function gainPermille(gain: number, label: string): string {
  if (typeof gain !== 'number' || !Number.isFinite(gain) || gain < 0 || gain > 100) {
    throw new Error(`${label} must be a number from 0 to 100`);
  }
  return String(Math.round(gain * 1000));
}

function positiveInteger(value: number, label: string): string {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return String(value);
}

function toJsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Keep JsonValue referenced in declaration output for consumers implementing
// richer command response adapters.
export type ModuleCommandJsonValue = JsonValue;
