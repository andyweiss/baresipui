import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TalktomeBridgeConfigManager,
  TalktomeConfigValidationError,
  normalizeAccountUri,
  validateTalktomeBridgeConfig,
} from '~/server/services/talktome-bridge-config';

const temporaryDirectories: string[] = [];

async function temporaryConfigPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'talktome-config-test-'));
  temporaryDirectories.push(directory);
  return join(directory, 'bridge.json');
}

function issuesOf(value: unknown): readonly string[] {
  try {
    validateTalktomeBridgeConfig(value);
  } catch (error) {
    expect(error).toBeInstanceOf(TalktomeConfigValidationError);
    return (error as TalktomeConfigValidationError).issues;
  }
  throw new Error('expected validation to fail');
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('talktome bridge configuration (version 2)', () => {
  it('canonicalizes SIP accounts and fills the defaults of an exposed account', () => {
    expect(normalizeAccountUri('Alice Example <SIP:Alice@Example.COM;Transport=UDP;lr>'))
      .toBe('sip:alice@example.com;lr;transport=udp');

    expect(validateTalktomeBridgeConfig({ version: 2, accounts: { 'Studio@Example.com': {} } })).toEqual({
      version: 2,
      accounts: {
        'sip:studio@example.com': {
          enabled: false,
          key: 'studio',
          label: 'studio',
          mixLocalCallers: true,
          bitrateBps: 64_000,
          prerollMs: 200,
          gpio: { inputs: [], outputs: [] },
          previousAudioSource: '',
          previousAudioPlayer: '',
        },
      },
    });
  });

  it('gives accounts with the same SIP user distinct generated keys, after the saved ones', () => {
    const config = validateTalktomeBridgeConfig({
      version: 2,
      accounts: {
        'sip:100@a.example': {},
        'sip:100@b.example': {},
        'sip:200@a.example': { key: '100-2' },
      },
    });
    expect(Object.fromEntries(Object.entries(config.accounts).map(([uri, mapping]) => [uri, mapping.key]))).toEqual({
      'sip:100@a.example': '100',
      'sip:100@b.example': '100-3',
      'sip:200@a.example': '100-2',
    });
  });

  it('accepts GPIO rules that key talktome ports and drive tally outputs', () => {
    const config = validateTalktomeBridgeConfig({
      version: 2,
      accounts: {
        'sip:studio@example.com': {
          enabled: true,
          label: 'Studio 1',
          gpio: {
            inputs: [
              { gpi: 1, port: 'user-41', action: 'ptt', talkTo: { kind: 'targets', targets: [{ type: 'user', id: 7 }] } },
              { gpi: 2, port: 'user-42', action: 'ptt-tap-lock', talkTo: { kind: 'reply' } },
              {
                gpi: 3,
                port: 'user-42',
                action: 'latch',
                talkTo: { kind: 'targets', targets: [{ type: 'conference', id: 9 }, { type: 'conference', id: 9 }] },
              },
            ],
            outputs: [
              { gpo: 1, port: 'user-41' },
              { gpo: 2, port: 'user-42', signal: 'active' },
              // A "port talks" tally of an earlier build is dropped.
              { gpo: 3, port: 'user-41', signal: 'live' },
            ],
          },
        },
      },
    });
    const gpio = config.accounts['sip:studio@example.com'].gpio;
    expect(gpio.inputs).toEqual([
      { gpi: 1, port: 'user-41', action: 'ptt', talkTo: { kind: 'targets', targets: [{ type: 'user', id: 7 }] } },
      { gpi: 2, port: 'user-42', action: 'ptt-tap-lock', talkTo: { kind: 'reply' } },
      { gpi: 3, port: 'user-42', action: 'latch', talkTo: { kind: 'targets', targets: [{ type: 'conference', id: 9 }] } },
    ]);
    expect(gpio.outputs).toHaveLength(2);
  });

  it('rejects malformed accounts, duplicate keys, GPIO conflicts and token fields', () => {
    expect(issuesOf({
      version: 2,
      accounts: {
        'sip:a@example.com': { key: 'same' },
        'sip:b@example.com': { key: 'same' },
        'sip:A@EXAMPLE.com': {},
        'sip:c@example.com': {
          key: 'bad key',
          label: '',
          bitrateBps: '64000',
          prerollMs: 30,
          enabled: 'true',
          token: 'secret',
          gpio: {
            inputs: [
              { gpi: 1, port: 'user-1', talkTo: { kind: 'reply' } },
              { gpi: 1, port: 'user-2', talkTo: { kind: 'reply' } },
              { gpi: 7, port: 'user-3', talkTo: { kind: 'reply' } },
              { gpi: 2, port: 'feed-3', talkTo: { kind: 'reply' } },
              { gpi: 3, port: 'user-4', action: 'toggle', talkTo: { kind: 'reply' } },
              { gpi: 4, port: 'user-5', talkTo: { kind: 'targets', targets: [] } },
              { gpi: 5, port: 'user-6' },
              { gpi: 6, port: 'user-7', talkTo: { kind: 'port' } },
            ],
            outputs: [{ gpo: 1, port: 'port-1' }, { gpo: 2, port: 'user-1', signal: 'talking' }],
          },
        },
      },
    })).toEqual(expect.arrayContaining([
      'accounts.sip:b@example.com.key duplicates context key same used by sip:a@example.com',
      'accounts contains duplicate normalized URI sip:a@example.com',
      'accounts.sip:c@example.com.token is not supported',
      'accounts.sip:c@example.com.enabled must be a boolean',
      expect.stringContaining('accounts.sip:c@example.com.key must be'),
      'accounts.sip:c@example.com.bitrateBps must be an integer from 6000 to 510000',
      'accounts.sip:c@example.com.prerollMs must be 0 to 500 ms in steps of 20',
      'accounts.sip:c@example.com.gpio.inputs[1].gpi 1 is already mapped',
      'accounts.sip:c@example.com.gpio.inputs[2].gpi must be an integer from 1 to 6',
      'accounts.sip:c@example.com.gpio.inputs[3].port must be a user port; feeds have no talk trigger',
      'accounts.sip:c@example.com.gpio.inputs[4].action must be ptt, latch or ptt-tap-lock',
      'accounts.sip:c@example.com.gpio.inputs[5].talkTo.targets must name at least one user or conference',
      'accounts.sip:c@example.com.gpio.inputs[6].talkTo must name targets or reply',
      'accounts.sip:c@example.com.gpio.inputs[7].talkTo.kind must be reply or targets',
      'accounts.sip:c@example.com.gpio.outputs[0].port must be a talktome port id such as user-12',
      'accounts.sip:c@example.com.gpio.outputs[1].signal is not supported',
    ]));
    expect(issuesOf({ version: 3, accounts: {} })).toEqual(['version must be 2']);
  });

  it('migrates version 1 mappings: GPIO PTT and tally carry over, talktome settings move to Admin', () => {
    const config = validateTalktomeBridgeConfig({
      accounts: {
        'sip:studio@example.com': {
          enabled: true,
          key: '41',
          endpointKind: 'user',
          talktomeUserId: 41,
          target: { type: 'conference', id: 9 },
          targets: [{ type: 'conference', id: 9 }, { type: 'user', id: 7 }],
          ptt: { mode: 'external', thresholdDb: -45, holdMs: 300, gpi: 4 },
          tally: { activeGpo: 1, liveGpo: 2 },
          mixLocalCallers: false,
          bitrateBps: 96_000,
          previousAudioSource: 'alsa,in_ch1',
          previousAudioPlayer: 'alsa,out_ch1',
        },
        'sip:feed@example.com': {
          enabled: false,
          endpointKind: 'feed',
          talktomeFeedId: 3,
          target: null,
          ptt: { mode: 'audio-level', thresholdDb: -45, holdMs: 300, gpi: 1 },
          tally: {},
          mixLocalCallers: true,
          bitrateBps: 64_000,
          previousAudioSource: '',
          previousAudioPlayer: '',
        },
      },
    });
    expect(config.version).toBe(2);
    expect(config.accounts['sip:studio@example.com']).toEqual({
      enabled: true,
      key: '41',
      label: 'studio',
      mixLocalCallers: false,
      bitrateBps: 96_000,
      prerollMs: 200,
      gpio: {
        inputs: [{
          gpi: 4,
          port: 'user-41',
          action: 'ptt',
          talkTo: { kind: 'targets', targets: [{ type: 'conference', id: 9 }, { type: 'user', id: 7 }] },
        }],
        outputs: [
          { gpo: 1, port: 'user-41' },
        ],
      },
      previousAudioSource: 'alsa,in_ch1',
      previousAudioPlayer: 'alsa,out_ch1',
    });
    expect(config.accounts['sip:feed@example.com'].gpio).toEqual({ inputs: [], outputs: [] });
  });

  it('persists a migrated version 1 file once and keeps atomic, token-free writes', async () => {
    const configPath = await temporaryConfigPath();
    await writeFile(configPath, JSON.stringify({
      accounts: {
        'sip:studio@example.com': {
          enabled: true, key: 'studio', talktomeUserId: 41, target: { type: 'conference', id: 9 },
          ptt: { mode: 'audio-level', thresholdDb: -45, holdMs: 300, gpi: 1 }, tally: {},
          mixLocalCallers: true, bitrateBps: 64_000, previousAudioSource: '', previousAudioPlayer: '',
        },
      },
    }), 'utf8');
    const manager = new TalktomeBridgeConfigManager(configPath);
    await expect(manager.setAccount('sip:early@example.com', {})).rejects.toThrow('must be loaded');
    await manager.load();
    expect(JSON.parse(await readFile(configPath, 'utf8')).version).toBe(2);

    await Promise.all([
      manager.setAccount('sip:backup@example.com', { enabled: true, key: 'backup', label: 'Backup' }),
      manager.setAccount('Studio@Example.com', {
        enabled: true,
        gpio: { inputs: [{ gpi: 6, port: 'user-41', action: 'latch', talkTo: { kind: 'reply' } }] },
      }),
    ]);
    expect(manager.getEnabledAccounts().map(([uri]) => uri).sort()).toEqual([
      'sip:backup@example.com',
      'sip:studio@example.com',
    ]);
    expect(manager.getAccount('STUDIO@example.com')?.gpio.inputs[0]).toMatchObject({ gpi: 6, action: 'latch' });

    const snapshot = manager.getConfig();
    snapshot.accounts['sip:studio@example.com'].key = 'mutated-copy';
    expect(manager.getAccount('sip:studio@example.com')?.key).toBe('studio');

    await expect(manager.setAccount('sip:token@example.com', { token: 'forbidden' } as never))
      .rejects.toThrow('.token is not supported');
    await expect(manager.removeAccount('backup@example.com')).resolves.toBe(true);
    await expect(manager.removeAccount('backup@example.com')).resolves.toBe(false);

    const persistedText = await readFile(configPath, 'utf8');
    expect(Object.keys(JSON.parse(persistedText).accounts)).toEqual(['sip:studio@example.com']);
    expect(persistedText.toLowerCase()).not.toContain('token');
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    expect((await readdir(join(configPath, '..'))).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('creates an empty version 2 file and never replaces invalid JSON', async () => {
    const fresh = await temporaryConfigPath();
    await expect(new TalktomeBridgeConfigManager(fresh).load()).resolves.toEqual({ version: 2, accounts: {} });
    expect(JSON.parse(await readFile(fresh, 'utf8'))).toEqual({ version: 2, accounts: {} });

    const broken = await temporaryConfigPath();
    await writeFile(broken, '{"accounts":', 'utf8');
    await expect(new TalktomeBridgeConfigManager(broken).load()).rejects.toThrow('file is not valid JSON');
    expect(await readFile(broken, 'utf8')).toBe('{"accounts":');
  });
});
