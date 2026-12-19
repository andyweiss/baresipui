import { describe, expect, it, vi } from 'vitest';
import {
  CtrlTcpTalktomeModuleController,
  type ModuleCommandExecutor,
} from '~/server/services/talktome/module-controller';

describe('CtrlTcpTalktomeModuleController', () => {
  it('emits the exact lane command protocol and decodes reserve/stat payloads', async () => {
    const execute = vi.fn(async (command: string) => {
      if (command === 'ms_src_reserve') return { data: 'ok: {"local_recv_port":51000}' };
      if (command === 'ms_bridge_stat') {
        return { response: JSON.stringify({ lanes: [{ lane: 'user-41' }], sources: [] }) };
      }
      return { response: true };
    });
    const controller = new CtrlTcpTalktomeModuleController({ execute } as ModuleCommandExecutor);

    await controller.openContext('studio');
    await controller.configureContext('studio', { mixLocalCallers: true, bitrateBps: 64_000 });
    await controller.openLane('studio', 'user-41', { input: [1, 1], output: [1, 1], bitrateBps: 64_000 });
    await controller.openLane('studio', 'user-42', { input: [1, 2], output: null, bitrateBps: 64_000 });
    await controller.bindTransmit('studio', 'user-41', {
      ip: '192.0.2.10', port: 40_000, payloadType: 111, ssrc: 987_654,
    });
    await controller.setTransmitMuted('studio', 'user-41', true);
    await controller.setTransmitGain('studio', 'user-41', 2);
    await controller.setTestTone('studio', 'user-41', 1000);
    await controller.setVad('studio', 'user-41', -45);
    await controller.setVad('studio', 'user-41', null);
    await controller.setPreroll('studio', 'user-41', 200);
    await expect(controller.reserveSource('studio', 'user-41', 'user-41/producer-1')).resolves.toEqual({
      localRecvPort: 51_000,
    });
    await controller.addSource('studio', {
      producerId: 'user-41/producer-1', ip: '127.0.0.1', port: 50_004, payloadType: 111, ssrc: 123_456,
    });
    await controller.setSourceGain('studio', 'user-41/producer-1', 0.5);
    await controller.removeSource('studio', 'user-41/producer-1');
    await expect(controller.getStats('studio')).resolves.toEqual({ lanes: [{ lane: 'user-41' }], sources: [] });
    await controller.closeLane('studio', 'user-41');
    await controller.closeContext('studio');

    expect(execute.mock.calls).toEqual([
      ['ms_ctx_open', 'studio'],
      ['ms_ctx_config', 'studio party-line 64000'],
      ['ms_lane_open', 'studio user-41 1 1 1 1 64000'],
      // A stereo lane gets twice the per-channel bitrate; no output is 0 0.
      ['ms_lane_open', 'studio user-42 1 2 0 0 128000'],
      ['ms_bridge_tx', 'studio user-41 192.0.2.10 40000 111 987654'],
      ['ms_bridge_tx_mute', 'studio user-41 on'],
      ['ms_lane_gain', 'studio user-41 2000'],
      ['ms_lane_tone', 'studio user-41 1000'],
      ['ms_lane_vad', 'studio user-41 -45.0'],
      ['ms_lane_vad', 'studio user-41 off'],
      ['ms_lane_preroll', 'studio user-41 200'],
      ['ms_src_reserve', 'studio user-41 user-41/producer-1'],
      ['ms_bridge_addsrc', 'studio user-41/producer-1 127.0.0.1 50004 111 123456'],
      ['ms_src_gain', 'studio user-41/producer-1 500'],
      ['ms_bridge_delsrc', 'studio user-41/producer-1'],
      ['ms_bridge_stat', 'studio'],
      ['ms_lane_close', 'studio user-41'],
      ['ms_ctx_close', 'studio'],
    ]);
  });

  it('supports isolated mode/optional SSRC and rejects unsafe values or failed responses', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ response: true })
      .mockResolvedValueOnce({ response: true })
      .mockResolvedValueOnce({ data: { port: 52_000 } })
      .mockResolvedValueOnce({ error: 'lane-not-found' });
    const controller = new CtrlTcpTalktomeModuleController({ execute } as ModuleCommandExecutor);

    await controller.configureContext('isolated', { mixLocalCallers: false, bitrateBps: 96_000 });
    await controller.addSource('isolated', {
      producerId: 'feed-3/producer-2', ip: '127.0.0.1', port: 50_006, payloadType: 109,
    });
    await expect(controller.reserveSource('isolated', 'user-1', 'user-1/producer-2')).resolves.toEqual({
      localRecvPort: 52_000,
    });
    await expect(controller.setTransmitMuted('isolated', 'user-9', false)).rejects.toThrow('lane-not-found');

    expect(execute.mock.calls.slice(0, 2)).toEqual([
      ['ms_ctx_config', 'isolated isolated 96000'],
      ['ms_bridge_addsrc', 'isolated feed-3/producer-2 127.0.0.1 50006 109'],
    ]);
    await expect(controller.openContext('bad key')).rejects.toThrow('command separators');
    await expect(controller.reserveSource('isolated', 'user-1', 'bad producer')).rejects.toThrow('command separators');
    await expect(controller.openLane('isolated', 'user-1', { input: [2, 1], output: null, bitrateBps: 64_000 }))
      .rejects.toThrow('Lane channels');
    await expect(controller.openLane('isolated', 'user 1', { input: [1, 1], output: null, bitrateBps: 64_000 }))
      .rejects.toThrow('command separators');
    await expect(controller.setTestTone('isolated', 'user-1', 440)).rejects.toThrow('Test tone');
  });
});
