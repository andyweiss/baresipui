import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TalktomeBridgeOrchestrator,
  type TalktomeBridgeOrchestratorCallbacks,
} from '~/server/services/talktome/orchestrator';
import { buildBridgeInventory } from '~/server/services/talktome/virtual-inventory';
import type { TalktomeAccountMapping } from '~/server/services/talktome-bridge-config';
import type { BridgePort } from '~/server/services/talktome/types';
import {
  ACCOUNT_KEY,
  ACCOUNT_URI,
  asBridgeApi,
  asModule,
  makeActiveProducer,
  makeBridgeHarness,
  makeFeedPort,
  makeMapping,
  makeUserPort,
  settleAsync,
} from './helpers/talktome';

const orchestrators: TalktomeBridgeOrchestrator[] = [];

afterEach(async () => {
  await Promise.all(orchestrators.splice(0).map((orchestrator) => orchestrator.stop()));
  vi.useRealTimers();
});

function setup(
  ports: BridgePort[],
  mapping: TalktomeAccountMapping = makeMapping(),
  callbacks: TalktomeBridgeOrchestratorCallbacks = {},
  active: Parameters<typeof makeBridgeHarness>[2] = {},
) {
  const accounts = { [ACCOUNT_URI]: mapping };
  const harness = makeBridgeHarness(accounts, ports, active);
  const orchestrator = new TalktomeBridgeOrchestrator({
    bridgeId: 'bridge-main',
    api: asBridgeApi(harness.api),
    module: asModule(harness.module),
    accounts: harness.accounts,
    buildAnnouncement: () => ({
      bridgeId: 'bridge-main',
      name: 'Test',
      platform: 'test',
      inventory: buildBridgeInventory('192.0.2.10', harness.accounts.getEnabledAccounts()),
    }),
    configPollIntervalMs: 60_000,
    statusIntervalMs: 10_000,
    heartbeatIntervalMs: 60_000,
    vadHoldMs: 0,
    callbacks,
  });
  orchestrators.push(orchestrator);
  return { harness, orchestrator, accounts };
}

describe('TalktomeBridgeOrchestrator (port-based)', () => {
  it('announces one input and one output device per exposed SIP account and never writes talktome config', async () => {
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41 })]);
    await orchestrator.initialize();

    const request = (harness.api.announce.mock.calls as unknown as Array<[import("~/server/services/talktome/types").BridgeAnnounceRequest]>)[0][0];
    expect(request.inventory.devices).toEqual([
      expect.objectContaining({ id: 'baresip:studio:in', direction: 'input', max_channels: 2 }),
      expect.objectContaining({ id: 'baresip:studio:out', direction: 'output', max_channels: 2 }),
    ]);
    expect(request.inventory.devices[0].channel_pairs).toEqual([
      { label: 'Ch 1', left_channel: 1, right_channel: 1 },
      { label: 'Ch 2', left_channel: 2, right_channel: 2 },
      { label: 'Ch 1/2 (stereo)', left_channel: 1, right_channel: 2 },
    ]);
    // The API surface has no endpoint writes at all.
    expect(Object.keys(harness.api)).not.toContain('putUserEndpoint');
    expect(harness.module.openContext).not.toHaveBeenCalled();
  });

  it('maps ch1 and ch2 of one SIP account to two talktome ports with their own lanes, sessions and producers', async () => {
    const { harness, orchestrator } = setup([
      makeUserPort({ userId: 41, channel: [1, 1], targets: [{ type: 'conference', id: 9 }] }),
      makeUserPort({ userId: 42, channel: [2, 2], targets: [{ type: 'conference', id: 10 }] }),
    ]);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');

    expect(harness.module.openContext).toHaveBeenCalledWith(ACCOUNT_KEY);
    expect(harness.module.openLane).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41', {
      input: [1, 1], output: [1, 1], bitrateBps: 64_000,
    });
    expect(harness.module.openLane).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-42', {
      input: [2, 2], output: [2, 2], bitrateBps: 64_000,
    });
    expect(harness.api.createSession).toHaveBeenCalledWith('bridge-main', { portId: 'user-41' });
    expect(harness.api.createSession).toHaveBeenCalledWith('bridge-main', { portId: 'user-42' });
    expect(harness.module.bindTransmit).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41', expect.any(Object));
    expect(harness.module.bindTransmit).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-42', expect.any(Object));
    // User producers start muted until a trigger opens them.
    expect(harness.module.setTransmitMuted).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41', true);

    const status = orchestrator.getStatus(ACCOUNT_URI)!;
    expect(status.phase).toBe('connected');
    expect(status.ports.map((port) => [port.portId, port.input])).toEqual([
      ['user-41', [1, 1]],
      ['user-42', [2, 2]],
    ]);
  });

  it('consumes remote producers per lane in reserve-first order and never plays its own sibling channel', async () => {
    const { harness, orchestrator } = setup(
      [
        makeUserPort({ userId: 41, channel: [1, 1] }),
        makeUserPort({ userId: 42, channel: [2, 2] }),
      ],
      makeMapping(),
      {},
      {
        // Both ports sit in conference 9: each sees the other's producer.
        'session-user-41': [makeActiveProducer('remote-a'), makeActiveProducer('local-session-user-42')],
        'session-user-42': [makeActiveProducer('local-session-user-41')],
      },
    );
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');

    expect(harness.order).toEqual(expect.arrayContaining([
      'reserve:user-41/remote-a', 'consumer:remote-a', 'add:user-41/remote-a', 'resume:remote-a',
    ]));
    const reserveIndex = harness.order.indexOf('reserve:user-41/remote-a');
    expect(harness.order.indexOf('consumer:remote-a')).toBeGreaterThan(reserveIndex);
    expect(harness.order.indexOf('resume:remote-a')).toBeGreaterThan(harness.order.indexOf('add:user-41/remote-a'));
    // ch2's own caller audio is not fed back on ch1, and vice versa: ch1
    // started before ch2's producer existed, so that stream is dropped again.
    expect(harness.module.removeSource).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41/local-session-user-42');
    expect(harness.module.reserveSource).not.toHaveBeenCalledWith(ACCOUNT_KEY, 'user-42', 'user-42/local-session-user-41');
    const ports = orchestrator.getStatus(ACCOUNT_URI)!.ports;
    expect(ports.find((port) => port.portId === 'user-41')!.consumerCount).toBe(1);
    expect(ports.find((port) => port.portId === 'user-42')!.consumerCount).toBe(0);
  });

  it('audio-level ports run the module trigger with the Admin threshold and talk while it fires', async () => {
    const { harness, orchestrator } = setup([
      makeUserPort({ userId: 41, mode: 'audio-level', thresholdDb: -40, targets: [{ type: 'conference', id: 9 }, { type: 'user', id: 77 }] }),
    ]);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    expect(harness.module.setVad).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41', -40);

    // Level telemetry no longer decides once the module triggers itself.
    await orchestrator.updateTxLevel(ACCOUNT_KEY, 'user-41', -20);
    expect(harness.api.resumeProducer).not.toHaveBeenCalled();

    await orchestrator.updateVad(ACCOUNT_KEY, 'user-41', true);
    expect(harness.module.setTransmitMuted).toHaveBeenLastCalledWith(ACCOUNT_KEY, 'user-41', false);
    expect(harness.api.setTalkState).toHaveBeenLastCalledWith('session-user-41', {
      talking: true,
      targets: [{ type: 'conference', id: 9 }, { type: 'user', id: 77 }],
      lockActive: false,
    });

    await orchestrator.updateVad(ACCOUNT_KEY, 'user-41', false);
    await settleAsync();
    expect(harness.api.setTalkState).toHaveBeenLastCalledWith('session-user-41', {
      talking: false, targets: [], lockActive: false,
    });
    expect(harness.api.pauseProducer).toHaveBeenCalled();
  });

  it('falls back to level telemetry when the module has no audio-level trigger', async () => {
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41, mode: 'audio-level', thresholdDb: -40 })]);
    harness.module.setVad.mockRejectedValue(new Error('Module command failed: unknown command'));
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');

    await orchestrator.updateTxLevel(ACCOUNT_KEY, 'user-41', -50);
    expect(harness.api.resumeProducer).not.toHaveBeenCalled();
    await orchestrator.updateTxLevel(ACCOUNT_KEY, 'user-41', -20);
    expect(harness.api.resumeProducer).toHaveBeenCalled();
  });

  it('turns the module trigger off when Admin switches the port to External', async () => {
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41, mode: 'audio-level', thresholdDb: -40 })]);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    harness.setPorts([makeUserPort({ userId: 41, mode: 'external', targets: [] })]);
    await orchestrator.refreshAccounts();
    expect(harness.module.setVad).toHaveBeenLastCalledWith(ACCOUNT_KEY, 'user-41', null);
  });

  it('always-on ports talk as soon as the session is up', async () => {
    const { harness, orchestrator } = setup([
      makeUserPort({ userId: 41, mode: 'always-on', targets: [{ type: 'conference', id: 9 }] }),
    ]);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');

    expect(harness.api.resumeProducer).toHaveBeenCalledWith('session-user-41', 'local-session-user-41');
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0].pttLive).toBe(true);
  });

  it('a GPIO rule keys an external port toward the targets it names', async () => {
    const mapping = makeMapping({
      gpio: {
        inputs: [{ gpi: 2, port: 'user-41', action: 'ptt', talkTo: { kind: 'targets', targets: [{ type: 'conference', id: 10 }] } }],
        outputs: [],
      },
    });
    const { harness, orchestrator } = setup(
      [makeUserPort({ userId: 41, mode: 'external', targets: [] })],
      mapping,
    );
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');

    // GPI 1 has no rule.
    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 1, true);
    expect(harness.api.resumeProducer).not.toHaveBeenCalled();

    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 2, true);
    expect(harness.api.setTalkState).toHaveBeenLastCalledWith('session-user-41', {
      talking: true, targets: [{ type: 'conference', id: 10 }], lockActive: false,
    });

    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 2, false);
    expect(harness.api.setTalkState).toHaveBeenLastCalledWith('session-user-41', {
      talking: false, targets: [], lockActive: false,
    });
  });

  it('switches a GPO on while someone talks to the port, and sends it at once for a new rule', async () => {
    const accounts: Record<string, TalktomeAccountMapping> = {
      [ACCOUNT_URI]: makeMapping({ gpio: { inputs: [], outputs: [{ gpo: 3, port: 'user-41' }] } }),
    };
    const tally = vi.fn();
    const harness = makeBridgeHarness(accounts, [makeUserPort({ userId: 41 })]);
    const orchestrator = new TalktomeBridgeOrchestrator({
      bridgeId: 'bridge-main',
      api: asBridgeApi(harness.api),
      module: asModule(harness.module),
      accounts: harness.accounts,
      buildAnnouncement: () => ({ bridgeId: 'bridge-main', platform: 'test', inventory: { host: 'x', devices: [] } }),
      configPollIntervalMs: 60_000,
      statusIntervalMs: 10_000,
      callbacks: { onTally: tally },
    });
    orchestrators.push(orchestrator);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    await harness.waitForStream('session-user-41');
    expect(tally).not.toHaveBeenCalled();

    harness.emitEvent('session-user-41', {
      id: 't1', event: 'incoming-talk-state', at: 'now',
      payload: { state: { addressedNow: [{ targetType: 'conference', targetId: 9, at: 1 }] } },
    });
    await settleAsync();
    expect(tally).toHaveBeenLastCalledWith(expect.objectContaining({ gpo: 3, active: true, portId: 'user-41', callIds: ['call-1'] }));

    accounts[ACCOUNT_URI] = makeMapping({ gpio: { inputs: [], outputs: [{ gpo: 5, port: 'user-41' }] } });
    await orchestrator.refreshAccounts();
    expect(tally).toHaveBeenLastCalledWith(expect.objectContaining({ gpo: 5, active: true }));

    harness.emitEvent('session-user-41', {
      id: 't2', event: 'incoming-talk-state', at: 'now', payload: { state: { addressedNow: [] } },
    });
    await settleAsync();
    expect(tally).toHaveBeenLastCalledWith(expect.objectContaining({ gpo: 5, active: false }));
  });

  it('a GPIO tap latches talk, the next press releases it (tap to lock)', async () => {
    const mapping = makeMapping({
      gpio: {
        inputs: [{ gpi: 1, port: 'user-41', action: 'ptt-tap-lock', talkTo: { kind: 'targets', targets: [{ type: 'conference', id: 9 }] } }],
        outputs: [],
      },
    });
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41, mode: 'external', targets: [] })], mapping);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');

    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 1, true);
    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 1, false);
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0]).toMatchObject({ pttLive: true, pttLocked: true });
    expect(harness.api.setTalkState).toHaveBeenLastCalledWith('session-user-41', {
      talking: true, targets: [{ type: 'conference', id: 9 }], lockActive: true,
    });

    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 1, true);
    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 1, false);
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0]).toMatchObject({ pttLive: false, pttLocked: false });
  });

  it('ignores GPIO rules for ports in Audio level or Always on mode', async () => {
    const mapping = makeMapping({
      gpio: { inputs: [{ gpi: 1, port: 'user-41', action: 'ptt', talkTo: { kind: 'targets', targets: [{ type: 'user', id: 77 }] } }], outputs: [] },
    });
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41, mode: 'audio-level' })], mapping);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 1, true);
    expect(harness.api.resumeProducer).not.toHaveBeenCalled();
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0].pttLive).toBe(false);
  });

  it('a GPIO Reply rule talks to the last caller and does nothing without one', async () => {
    const mapping = makeMapping({
      gpio: { inputs: [{ gpi: 1, port: 'user-41', action: 'ptt', talkTo: { kind: 'reply' } }], outputs: [] },
    });
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41, mode: 'external', targets: [] })], mapping);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    await harness.waitForStream('session-user-41');

    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 1, true);
    expect(harness.api.resumeProducer).not.toHaveBeenCalled();
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0].lastError).toMatch(/No talk target/);
    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 1, false);

    harness.emitEvent('session-user-41', {
      id: 'r1', event: 'incoming-talk-state', at: 'now',
      payload: { state: { addressedNow: [], replyTarget: { targetType: 'user', targetId: 77, replyTargetType: 'user', replyTargetId: 77, at: 1 } } },
    });
    await settleAsync();
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0].replyTarget).toEqual({ type: 'user', id: 77 });
    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 1, true);
    expect(harness.api.setTalkState).toHaveBeenLastCalledWith('session-user-41', {
      talking: true, targets: [{ type: 'user', id: 77 }], lockActive: false,
    });
  });

  it('a held GPIO ends with the call that pressed it', async () => {
    const mapping = makeMapping({
      gpio: { inputs: [{ gpi: 1, port: 'user-41', action: 'ptt', talkTo: { kind: 'targets', targets: [{ type: 'conference', id: 9 }] } }], outputs: [] },
    });
    const { orchestrator } = setup([makeUserPort({ userId: 41, mode: 'external', targets: [] })], mapping);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-2');
    await orchestrator.gpioInput(ACCOUNT_URI, 'call-1', 1, true);
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0].pttLive).toBe(true);

    await orchestrator.callEnded(ACCOUNT_URI, 'call-1');
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0].pttLive).toBe(false);
  });

  it('Companion talk commands reach the named target and a tapToLock release latches it', async () => {
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41, mode: 'external', targets: [] })]);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    await harness.waitForStream('session-user-41');

    harness.emitEvent('session-user-41', {
      id: 'e1', event: 'api-talk-command', at: 'now',
      payload: { commandId: 'c1', action: 'press', targetType: 'conference', targetId: 10, inputKey: 'k' },
    });
    await settleAsync();
    expect(harness.api.setTalkState).toHaveBeenLastCalledWith('session-user-41', {
      talking: true, targets: [{ type: 'conference', id: 10 }], lockActive: false,
    });

    harness.emitEvent('session-user-41', {
      id: 'e2', event: 'api-talk-command', at: 'now',
      payload: { commandId: 'c2', action: 'release', targetType: 'conference', targetId: 10, inputKey: 'k', tapToLock: true },
    });
    await settleAsync();
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0]).toMatchObject({ pttLive: true, pttLocked: true });
    expect(harness.api.sendCommandResult).toHaveBeenCalledWith('session-user-41', expect.objectContaining({ commandId: 'c2', ok: true }));

    harness.emitEvent('session-user-41', {
      id: 'e3', event: 'api-talk-command', at: 'now',
      payload: { commandId: 'c3', action: 'press', targetType: 'conference', targetId: 99 },
    });
    await settleAsync();
    expect(harness.api.sendCommandResult).toHaveBeenCalledWith(
      'session-user-41', expect.objectContaining({ commandId: 'c3', ok: false }));
  });

  it('follows talktome Admin changes: trigger live, channels with a new lane, removal with teardown', async () => {
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41, mode: 'external', targets: [] })]);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    expect(harness.api.createSession).toHaveBeenCalledTimes(1);

    // Mode change: applied to the running session.
    harness.setPorts([makeUserPort({ userId: 41, mode: 'always-on', targets: [{ type: 'conference', id: 9 }] })]);
    await orchestrator.refreshAccounts();
    expect(harness.api.createSession).toHaveBeenCalledTimes(1);
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0].pttLive).toBe(true);

    // Channel change: a new lane and session.
    harness.setPorts([makeUserPort({ userId: 41, channel: [2, 2], mode: 'always-on' })]);
    await orchestrator.refreshAccounts();
    expect(harness.module.closeLane).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41');
    expect(harness.module.openLane).toHaveBeenLastCalledWith(ACCOUNT_KEY, 'user-41', expect.objectContaining({ input: [2, 2] }));
    expect(harness.api.createSession).toHaveBeenCalledTimes(2);

    // Port moved to another bridge device: torn down, context closed.
    harness.setPorts([{ ...makeUserPort({ userId: 41 }), input: { deviceId: 'other', leftChannel: 1, rightChannel: 1 }, output: { deviceId: 'other', leftChannel: 1, rightChannel: 1 } }]);
    await orchestrator.refreshAccounts();
    expect(harness.api.deleteSession).toHaveBeenCalled();
    expect(harness.module.closeContext).toHaveBeenCalledWith(ACCOUNT_KEY);
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports).toEqual([]);
  });

  it('applies talktome port gain and test tone to the lane', async () => {
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41, inputGainDb: 6, testToneHz: 1000 })]);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    expect(harness.module.setTransmitGain).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41', expect.closeTo(1.995, 2));
    expect(harness.module.setTestTone).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41', 1000);

    harness.setPorts([makeUserPort({ userId: 41, inputGainDb: 6, testToneHz: 0 })]);
    await orchestrator.refreshAccounts();
    expect(harness.module.setTestTone).toHaveBeenLastCalledWith(ACCOUNT_KEY, 'user-41', 0);
  });

  it('streams feeds continuously and reports ports with mismatched devices as issues', async () => {
    const mixed: BridgePort = {
      ...makeUserPort({ userId: 43, channel: [1, 1] }),
      output: { deviceId: 'baresip:other:out', leftChannel: 1, rightChannel: 1 },
    };
    const accounts = {
      [ACCOUNT_URI]: makeMapping(),
      'sip:other@example.com': makeMapping({ key: 'other', label: 'Other' }),
    };
    const harness = makeBridgeHarness(accounts, [makeFeedPort(3), mixed]);
    const orchestrator = new TalktomeBridgeOrchestrator({
      bridgeId: 'bridge-main',
      api: asBridgeApi(harness.api),
      module: asModule(harness.module),
      accounts: harness.accounts,
      buildAnnouncement: () => ({ bridgeId: 'bridge-main', platform: 'test', inventory: { host: 'x', devices: [] } }),
      configPollIntervalMs: 60_000,
      statusIntervalMs: 10_000,
    });
    orchestrators.push(orchestrator);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');

    expect(harness.module.setTransmitMuted).toHaveBeenCalledWith(ACCOUNT_KEY, 'feed-3', false);
    expect(harness.api.getActiveProducers).not.toHaveBeenCalled();
    const status = orchestrator.getStatus(ACCOUNT_URI)!;
    expect(status.ports.find((port) => port.portId === 'feed-3')).toMatchObject({ pttLive: true, input: [1, 2], output: null });
    expect(status.ports.find((port) => port.portId === 'user-43')).toMatchObject({
      phase: 'failed', lastError: 'Input and output must use the same SIP account',
    });
  });

  it('reports every port on its devices to talktome, waiting ports included', async () => {
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41 }), makeUserPort({ userId: 42, key: 'unknown' })]);
    await orchestrator.initialize();
    await settleAsync();
    expect(harness.api.postStatus).toHaveBeenCalledWith('bridge-main', {
      ports: { 'user:41': { state: 'Waiting for SIP call' } },
    });
  });

  it('re-announces when talktome answers a status report with 410', async () => {
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41 })]);
    harness.api.postStatus.mockRejectedValueOnce(Object.assign(new Error('gone'), { status: 410 }));
    await orchestrator.initialize();
    await settleAsync();
    expect(harness.api.announce).toHaveBeenCalledTimes(2);
  });

  it('tears everything down when the last call ends', async () => {
    const { harness, orchestrator } = setup([
      makeUserPort({ userId: 41, channel: [1, 1] }),
      makeUserPort({ userId: 42, channel: [2, 2] }),
    ]);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    // Each start first clears a lane an earlier app process may have left.
    expect(harness.module.closeLane).toHaveBeenCalledTimes(2);
    harness.module.closeLane.mockClear();
    await orchestrator.callEnded(ACCOUNT_URI, 'call-1');

    expect(harness.api.deleteSession).toHaveBeenCalledTimes(2);
    expect(harness.module.closeLane).toHaveBeenCalledTimes(2);
    expect(harness.module.closeContext).toHaveBeenCalledWith(ACCOUNT_KEY);
    expect(orchestrator.getStatus(ACCOUNT_URI)).toMatchObject({ phase: 'idle', ports: [], activeCallIds: [] });
  });

  it('recreates a session talktome lost while the SIP call stays up', async () => {
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41 })]);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    await harness.waitForStream('session-user-41');

    harness.emitEvent('session-user-41', {
      id: 'k1', event: 'session-kicked', at: 'now', payload: { reason: 'server restart' },
    });
    await settleAsync();
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0]).toMatchObject({ phase: 'failed' });
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    await settleAsync();
    expect(harness.api.createSession).toHaveBeenCalledTimes(2);
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0].phase).toBe('connected');
  }, 10_000);

  it('applies remote panel target volume to the stream gain and confirms with a report', async () => {
    const { harness, orchestrator } = setup(
      [makeUserPort({ userId: 41 })],
      makeMapping(),
      {},
      { 'session-user-41': [{ ...makeActiveProducer('remote-a'), appData: { type: 'conference', id: 9 } }] },
    );
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    await harness.waitForStream('session-user-41');

    harness.emitEvent('session-user-41', {
      id: 'p1', event: 'panel-command', at: 'now',
      payload: { commandId: 'pc1', kind: 'target-audio', audio: { targetType: 'conference', targetId: 9, volume: 0.5, muted: false } },
    });
    await settleAsync();
    expect(harness.module.setSourceGain).toHaveBeenLastCalledWith(ACCOUNT_KEY, 'user-41/remote-a', 0.5);
    expect(harness.api.sendCommandResult).toHaveBeenLastCalledWith('session-user-41', expect.objectContaining({
      commandId: 'pc1', ok: true, report: expect.objectContaining({ audioStates: [expect.objectContaining({ volume: 0.5 })] }),
    }));
  });

  it('tears ports of a renamed key down on the old context before opening the new one', async () => {
    const accounts: Record<string, TalktomeAccountMapping> = { [ACCOUNT_URI]: makeMapping() };
    const harness = makeBridgeHarness(accounts, [makeUserPort({ userId: 41 })], {
      'session-user-41': [makeActiveProducer('remote-a')],
    });
    const orchestrator = new TalktomeBridgeOrchestrator({
      bridgeId: 'bridge-main',
      api: asBridgeApi(harness.api),
      module: asModule(harness.module),
      accounts: harness.accounts,
      buildAnnouncement: () => ({ bridgeId: 'bridge-main', platform: 'test', inventory: { host: 'x', devices: [] } }),
      configPollIntervalMs: 60_000,
      statusIntervalMs: 10_000,
    });
    orchestrators.push(orchestrator);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');

    accounts[ACCOUNT_URI] = makeMapping({ key: 'studio2' });
    harness.setPorts([makeUserPort({ userId: 41, key: 'studio2' })]);
    harness.module.setTransmitMuted.mockClear();
    await orchestrator.refreshAccounts();

    expect(harness.module.setTransmitMuted).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41', true);
    expect(harness.module.removeSource).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41/remote-a');
    expect(harness.module.closeContext).toHaveBeenCalledWith(ACCOUNT_KEY);
    expect(harness.module.openContext).toHaveBeenLastCalledWith('studio2');
    expect(harness.module.openLane).toHaveBeenLastCalledWith('studio2', 'user-41', expect.any(Object));
  });

  it('reports ports beyond the module lane limit as a problem instead of retrying them', async () => {
    const ports = Array.from({ length: 9 }, (_, index) => makeUserPort({ userId: 41 + index, channel: [1, 1] }));
    const { harness, orchestrator } = setup(ports);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');

    expect(harness.module.openLane).toHaveBeenCalledTimes(8);
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports.find((port) => port.portId === 'user-49')).toMatchObject({
      phase: 'failed', lastError: 'More than 8 TalkToMe ports use this SIP account',
    });
  });

  it('folds the Admin output gain into every stream gain', async () => {
    const { harness, orchestrator } = setup(
      [makeUserPort({ userId: 41, outputGainDb: -6 })],
      makeMapping(),
      {},
      { 'session-user-41': [makeActiveProducer('remote-a')] },
    );
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    // talktome's default target volume 0.9 times -6 dB.
    expect(harness.module.setSourceGain).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41/remote-a', expect.closeTo(0.9 * 10 ** (-6 / 20), 4));
  });

  it('answers Companion volume commands with the new state and applies it', async () => {
    const { harness, orchestrator } = setup(
      [makeUserPort({ userId: 41 })],
      makeMapping(),
      {},
      { 'session-user-41': [{ ...makeActiveProducer('remote-a'), appData: { type: 'conference', id: 9 } }] },
    );
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    await harness.waitForStream('session-user-41');

    harness.emitEvent('session-user-41', {
      id: 'v1', event: 'api-target-audio-command', at: 'now',
      payload: { commandId: 'vc1', action: 'mute-toggle', targetType: 'conference', targetId: 9 },
    });
    await settleAsync();
    expect(harness.module.setSourceGain).toHaveBeenLastCalledWith(ACCOUNT_KEY, 'user-41/remote-a', 0);
    expect(harness.api.sendCommandResult).toHaveBeenLastCalledWith('session-user-41', expect.objectContaining({
      commandId: 'vc1', ok: true, muted: true,
    }));
  });

  it('drives talk from remote panel press, lock and stop, and rejects routing changes', async () => {
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41, mode: 'external', targets: [] })]);
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    await harness.waitForStream('session-user-41');
    const panel = (id: string, payload: Record<string, unknown>) => harness.emitEvent('session-user-41', {
      id, event: 'panel-command', at: 'now', payload: { commandId: id, ...payload },
    });

    panel('p1', { kind: 'talk', action: 'lock', targetType: 'conference', targetId: 10 });
    await settleAsync();
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0]).toMatchObject({ pttLive: true, pttLocked: true });

    panel('p2', { kind: 'talk', action: 'stop' });
    await settleAsync();
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0]).toMatchObject({ pttLive: false, pttLocked: false });

    panel('p3', { kind: 'production', patch: {} });
    panel('p4', { kind: 'preferences', patch: { preferredAudioInput: 'x' } });
    await settleAsync();
    expect(harness.api.sendCommandResult).toHaveBeenCalledWith('session-user-41', expect.objectContaining({ commandId: 'p3', ok: false }));
    expect(harness.api.sendCommandResult).toHaveBeenCalledWith('session-user-41', expect.objectContaining({ commandId: 'p4', ok: false }));
  });

  it('delays audio-level ports by the account pre-roll and keeps talk open past it', async () => {
    const { harness, orchestrator } = setup(
      [
        makeUserPort({ userId: 41, mode: 'audio-level', thresholdDb: -40 }),
        makeUserPort({ userId: 42, channel: [2, 2], mode: 'external', targets: [] }),
      ],
      makeMapping({ prerollMs: 200 }),
    );
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    expect(harness.module.setPreroll).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-41', 200);
    expect(harness.module.setPreroll).toHaveBeenCalledWith(ACCOUNT_KEY, 'user-42', 0);

    await orchestrator.updateVad(ACCOUNT_KEY, 'user-41', true);
    await orchestrator.updateVad(ACCOUNT_KEY, 'user-41', false);
    // The delayed tail is still on its way: talk stays open beyond the pre-roll.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports.find((port) => port.portId === 'user-41')!.pttLive).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await settleAsync();
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports.find((port) => port.portId === 'user-41')!.pttLive).toBe(false);
  });

  it('opens talk with producer resume and talk-state sent together', async () => {
    const { harness, orchestrator } = setup([makeUserPort({ userId: 41, mode: 'audio-level' })]);
    let release!: () => void;
    harness.api.resumeProducer.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ ok: true, paused: false });
    }));
    await orchestrator.initialize();
    await orchestrator.callEstablished(ACCOUNT_URI, 'call-1');
    const opening = orchestrator.updateVad(ACCOUNT_KEY, 'user-41', true);
    await settleAsync();
    // talk-state went out while the resume is still pending.
    expect(harness.api.setTalkState).toHaveBeenCalledWith('session-user-41', expect.objectContaining({ talking: true }));
    release();
    await opening;
    expect(orchestrator.getStatus(ACCOUNT_URI)!.ports[0].pttLive).toBe(true);
  });
});
