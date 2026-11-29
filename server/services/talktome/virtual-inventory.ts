import type { TalktomeAccountMapping } from '../talktome-bridge-config';
import type {
  BridgeAudioChannelPair,
  BridgeAudioDevice,
  BridgeInventory,
  BridgePortDeviceSelection,
} from './types';

/**
 * Every exposed SIP account appears in talktome Admin as two devices with
 * two channels each: an input (SIP caller toward talktome) and an output
 * (talktome toward the SIP caller). Admin picks per talktome user or feed
 * which device and which channel(s) it uses; ch1 and ch2 of a stereo codec
 * can therefore serve two users and two conferences at once.
 */
const DEVICE_PREFIX = 'baresip:';

/** Device names from older baresipui releases, kept only for diagnostics. */
export const LEGACY_VIRTUAL_DEVICE_IDS = new Set(['baresip-sip-tx', 'baresip-sip-rx']);

/** talktome's virtual "no device" selection. */
export const BRIDGE_NONE_DEVICE = 'bridge:none';

const CHANNEL_PAIRS: readonly BridgeAudioChannelPair[] = Object.freeze([
  { label: 'Ch 1', left_channel: 1, right_channel: 1 },
  { label: 'Ch 2', left_channel: 2, right_channel: 2 },
  { label: 'Ch 1/2 (stereo)', left_channel: 1, right_channel: 2 },
]);

export function inputDeviceId(key: string): string {
  return `${DEVICE_PREFIX}${key}:in`;
}

export function outputDeviceId(key: string): string {
  return `${DEVICE_PREFIX}${key}:out`;
}

/** Account key and direction of one of our device ids. */
export function parseDeviceId(
  deviceId: string | undefined | null,
): { key: string; direction: 'input' | 'output' } | undefined {
  if (typeof deviceId !== 'string' || !deviceId.startsWith(DEVICE_PREFIX)) return undefined;
  const match = /^baresip:([A-Za-z0-9_.-]+):(in|out)$/.exec(deviceId);
  if (!match) return undefined;
  return { key: match[1], direction: match[2] === 'in' ? 'input' : 'output' };
}

export function buildBridgeInventory(
  host: string,
  accounts: Array<[string, TalktomeAccountMapping]>,
): BridgeInventory {
  const devices: BridgeAudioDevice[] = [];
  for (const [, account] of accounts) {
    devices.push(
      {
        id: inputDeviceId(account.key),
        name: `${account.label} (SIP → Talktome)`,
        direction: 'input',
        is_default: false,
        max_channels: 2,
        supports_48k: true,
        channel_pairs: CHANNEL_PAIRS.map((pair) => ({ ...pair })),
      },
      {
        id: outputDeviceId(account.key),
        name: `${account.label} (Talktome → SIP)`,
        direction: 'output',
        is_default: false,
        max_channels: 2,
        supports_48k: true,
        channel_pairs: CHANNEL_PAIRS.map((pair) => ({ ...pair })),
      },
    );
  }
  return { host: host.trim() || 'baresip', devices };
}

/**
 * Channel pair of a selection on one of our devices, or null when the port
 * uses no device in that direction. Throws for a selection talktome would
 * not produce (out-of-range or non-adjacent channels).
 */
export function channelSelection(
  selection: BridgePortDeviceSelection | null | undefined,
): [number, number] | null {
  if (!selection || !selection.deviceId || selection.deviceId === BRIDGE_NONE_DEVICE) {
    return null;
  }
  const left = Number(selection.leftChannel);
  const right = Number(selection.rightChannel);
  if (
    !Number.isInteger(left) ||
    !Number.isInteger(right) ||
    left < 1 ||
    left > 2 ||
    right < 1 ||
    right > 2 ||
    (left !== right && right !== left + 1)
  ) {
    throw new Error(
      `Channels ${selection.leftChannel}/${selection.rightChannel} are not available on a SIP bridge device`,
    );
  }
  return [left, right];
}
