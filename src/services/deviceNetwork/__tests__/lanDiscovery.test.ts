import type { NetworkInterfaceInfo } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  interfaces: {},
  instances: [] as Array<{ options: unknown; publish: ReturnType<typeof vi.fn>; unpublishAll: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }>,
}));
vi.mock('node:os', () => ({ default: { networkInterfaces: () => state.interfaces }, networkInterfaces: () => state.interfaces }));
vi.mock('bonjour-service', () => ({
  Bonjour: class {
    publish = vi.fn((config: { host: string }) => ({
      on: vi.fn(),
      records: () => [
        { type: 'SRV', data: { target: config.host } },
        { type: 'A', data: '192.168.10.12' },
        { type: 'A', data: '172.23.176.1' },
      ],
    }));
    unpublishAll = vi.fn((callback: () => void) => {
      callback();
    });
    destroy = vi.fn();
    constructor(public options: unknown) {
      state.instances.push(this);
    }
  },
}));
import { lanDiscoveryInterfaces, publishLanDevice } from '../lanDiscovery';

function address(ip: string, internal = false): NetworkInterfaceInfo {
  return { address: ip, internal, family: 'IPv4', netmask: '255.255.255.0', mac: '00:11:22:33:44:55', cidr: ip + '/24' };
}

beforeEach(() => {
  vi.useFakeTimers();
  state.instances.length = 0;
  state.interfaces = {
    'vEthernet (external)': [address('192.168.10.12')],
    'vEthernet (Default Switch)': [address('172.23.176.1')],
    Tailscale: [address('100.64.0.2')],
    Loopback: [address('127.0.0.1', true)],
  };
});
afterEach(() => {
  vi.useRealTimers();
});

describe('per-interface LAN DNS-SD', () => {
  it('includes a real LAN hosted by Hyper-V, excludes Tailnet and loopback', () => {
    expect(lanDiscoveryInterfaces()).toEqual(['172.23.176.1', '192.168.10.12']);
  });
  it('uses an explicit outgoing NIC and a single matching A record with a .local host', () => {
    const stop = publishLanDevice('peer-fixture', 18443, vi.fn(), 'Desktop 名称');
    expect(state.instances).toHaveLength(2);
    for (const instance of state.instances) {
      const ip = (instance.options as { interface: string }).interface;
      expect(instance.options).toEqual({ interface: ip, bind: '0.0.0.0', port: 5353 });
      const config = instance.publish.mock.calls[0][0];
      expect(config).toMatchObject({ port: 18443, probe: true, txt: { peer: 'peer-fixture', name: 'Desktop 名称' } });
      expect(config.host).toMatch(/\.local$/u);
      const service = instance.publish.mock.results[0].value as { records(): Array<{ type: string; data: unknown }> };
      expect(service.records().filter(record => record.type === 'A')).toEqual([{ type: 'A', data: ip }]);
    }
    stop();
    for (const instance of state.instances) expect(instance.destroy).toHaveBeenCalledTimes(1);
  });
  it('withdraws removed interfaces and stops its refresh timer', () => {
    const stop = publishLanDevice('peer-fixture', 18443, vi.fn());
    state.interfaces = { LAN: [address('192.168.10.12')] };
    vi.advanceTimersByTime(30_000);
    expect(state.instances[0].destroy).toHaveBeenCalledTimes(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
