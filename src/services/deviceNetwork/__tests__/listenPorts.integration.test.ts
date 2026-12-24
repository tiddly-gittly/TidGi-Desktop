// @vitest-environment node
import { createDeviceIdentity, Libp2pDeviceNetworkService, pairedBootstrapAddresses, parseVerifiedDevicePairingInvite } from '@memeloop/libp2p';
import { Libp2pDeviceNetworkService as BrowserNetwork } from '@memeloop/libp2p/browser';
import type { IAuthenticationService } from '@services/auth/interface';
import type { IDatabaseService } from '@services/database/interface';
import { createAgentRuntimeDeviceRpcHandler, type PortableLlmStreamPart } from 'memeloop';
import { AGENT_DEVICE_RPC_METHODS, createDeviceModelProvider, listDeviceModelAccounts, listExecutionModelAccounts, type TrustedDeviceRecord } from 'memeloop/device-network';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceDirectory, profileMethod } from '../deviceDirectory';
import { DeviceNetworkService, DeviceNetworkSettingsStore } from '../index';
import type { Device, DeviceNetworkPersistedSettings, HostDeviceNetworkRuntimeOptions } from '../interface';
import { boundListenPorts, listenAddresses, readListenPorts } from '../listenPorts';
import * as ssh from '../sshPairing';

const storage = vi.hoisted((): {
  settings: Map<string, unknown>;
  auth: Map<string, string>;
  failPortWrites: number;
  persistedPorts: unknown;
} => ({
  settings: new Map<string, unknown>(),
  auth: new Map<string, string>(),
  failPortWrites: 0,
  persistedPorts: undefined,
}));
vi.mock('electron', () => ({ app: { getName: () => 'Isolated network test' } }));
vi.mock('@services/libs/authFileStore', () => ({
  getLocalAuthStore: () => ({
    get: (key: string) => storage.auth.get(key),
    set: (key: string, value: string) => storage.auth.set(key, value),
    delete: (key: string) => storage.auth.delete(key),
  }),
}));

const hosts: DeviceNetworkService[] = [];
const hostsIPv4 = Object.values(networkInterfaces()).flat().filter(entry => entry?.family === 'IPv4' && !entry.internal);
const directHost = hostsIPv4.find(entry => /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(entry!.address)) ?? hostsIPv4[0];
const clients: BrowserNetwork[] = [];
function host() {
  const database = {
    getSetting: (key: string) => storage.settings.get(key),
    setSetting: (key: string, value: unknown) => storage.settings.set(key, value),
    immediatelyStoreSettingsToFile: async () => {
      if (storage.failPortWrites > 0) {
        storage.failPortWrites--;
        throw new Error('settings flush failed');
      }
      storage.persistedPorts = storedPorts();
    },
  } as unknown as IDatabaseService;
  const service = new DeviceNetworkService({} as IAuthenticationService, database);
  const modelSource: NonNullable<HostDeviceNetworkRuntimeOptions['modelSource']> = {
    listAccounts: async () => [{
      providerId: 'configured',
      providerType: 'openai-compatible',
      secretRef: 'ai-provider/configured',
      baseUrl: 'https://private.example.test',
      catalogProvider: {
        id: 'configured',
        name: 'Configured preset',
        env: ['PRIVATE_PRESET_KEY'],
        models: [{ id: 'logical', name: 'Logical', attachment: false, reasoning: false, toolCall: true }],
      },
      models: [{ modelId: 'logical', wireModelId: 'wire', apiMode: 'chat-completions' }],
    }],
    resolveLocal: async selection => ({
      ...selection,
      parameters: selection.parameters ?? {},
      wireModelId: 'wire',
      apiMode: 'chat-completions',
      provider: {
        name: 'configured',
        async *chat(request) {
          expect(request.conversationId).toBeUndefined();
          expect(request.conversationCacheKey).toMatch(/^[a-f0-9]{64}$/u);
          yield { type: 'text-delta', id: 'text', text: 'response' } as const;
          yield { type: 'finish', finishReason: 'stop' } as const;
        },
      },
    }),
  };
  const agentRpc = createAgentRuntimeDeviceRpcHandler({
    runtime: {} as never,
    scheduledTaskHandler: async () => undefined,
    storage: { getConversationMeta: async () => undefined } as never,
    authorize: request => service.authorizeAgentRpc(request),
    listExecutionModels: (peerId, signal) =>
      listExecutionModelAccounts(service, peerId, {
        listAccounts: modelSource.listAccounts,
        isSharedWith: async id => (await service.listModelSharingPeers()).includes(id),
      }, signal),
  });
  service.configureRuntime({
    rpcHandler: async request => request.method === AGENT_DEVICE_RPC_METHODS.listExecutionModels ? agentRpc(request) : { echo: request.parameters },
    modelSource,
  });
  hosts.push(service);
  return service;
}
function storedPorts() {
  return (storage.settings.get('deviceNetwork') as DeviceNetworkPersistedSettings | undefined)?.listenPortsV1;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(clients.splice(0).map(client => client.stop()));
  await Promise.all(hosts.splice(0).map(service => service.stop()));
  storage.settings.clear();
  storage.auth.clear();
  storage.failPortWrites = 0;
  storage.persistedPorts = undefined;
});

describe('persistent local device-network endpoints', () => {
  it.runIf(directHost)('binds SSH to the confirmed peer, preserves the login and clears it on revocation', async () => {
    const desktop = host();
    const identity = await createDeviceIdentity('cli', 'SSH CLI');
    const remote = new Libp2pDeviceNetworkService({
      identity,
      enableMdns: false,
      enableCircuitRelay: false,
      listen: { addresses: [`/ip4/${directHost!.address}/tcp/0/ws`] },
    });
    try {
      await desktop.start();
      await remote.start();
      vi.spyOn(ssh, 'pairViaSsh').mockImplementation(async (_target, serialized) => {
        const invite = await parseVerifiedDevicePairingInvite(serialized);
        const session = await remote.requestLocalPairing(invite.peerId, { multiaddrs: invite.multiaddrs });
        await remote.acceptPairing(session.sessionId);
        return { peerId: identity.peerId, code: session.confirmCode };
      });
      const code = await desktop.pairViaSsh('alice@build');
      expect(await desktop.getSshTarget(identity.peerId)).toBeUndefined();
      const session = (await desktop.listPairingSessions()).find(item => item.confirmCode === code)!;
      await desktop.acceptPairing(session.sessionId);
      expect(await desktop.getSshTarget(identity.peerId)).toBe('alice@build');
      vi.spyOn(ssh, 'wakeViaSsh').mockRejectedValue(new Error('ssh_device_identity_mismatch'));
      await expect(desktop.setSshTarget(identity.peerId, 'other')).rejects.toThrow('ssh_device_identity_mismatch');
      expect(await desktop.getSshTarget(identity.peerId)).toBe('alice@build');
      await desktop.removeTrustedDevice(identity.peerId);
      expect(await desktop.getSshTarget(identity.peerId)).toBeUndefined();
    } finally {
      await remote.stop();
    }
  }, 20_000);

  it('groups app installations independently of trust, names and transport routes', async () => {
    let settings: DeviceNetworkPersistedSettings = { modelSharingV1: { ownerPeerId: 'owner', peers: ['first'] } };
    const store = new DeviceNetworkSettingsStore({
      getSetting: () => settings,
      setSetting: (_key: string, value: DeviceNetworkPersistedSettings) => {
        settings = value;
      },
      immediatelyStoreSettingsToFile: async () => undefined,
    } as unknown as IDatabaseService);
    const directory = new DeviceDirectory(store, () => {});
    const peers = ['first', 'reinstall', 'other-app', 'another-phone'].map(peerId => ({
      peerId,
      displayName: 'TidGi Mobile',
      platform: 'mobile',
      trusted: true,
      trustMode: 'local-pairing',
      reachability: { state: 'online', paths: [] },
    } as unknown as Device));
    const [first, reinstall, other, another] = peers;
    const profile = { app: 'TidGi', fingerprint: 'a'.repeat(64) };
    await directory.remember(first, profile);
    await directory.remember(reinstall, profile);
    await directory.remember(another, { ...profile, fingerprint: 'b'.repeat(64) });
    await directory.rename(first.peerId, 'My phone');
    expect(directory.display(reinstall)).toMatchObject({ displayName: 'My phone', peerId: 'reinstall' });
    expect(directory.display(another).displayName).toBe('TidGi Mobile');
    await directory.group(other, first, peers);
    const restored = new DeviceDirectory(store, () => {});
    restored.load(settings.deviceNames, settings.mobileProfiles);
    expect(new Set(peers.map(d => restored.display(d).groupId)).size).toBe(2);
    expect(JSON.stringify(restored.select(peers.map(d => d.peerId)))).not.toContain(profile.fingerprint);
    await restored.group(other, undefined, peers);
    expect(restored.display(other).groupId).not.toBe(restored.display(first).groupId);
    expect(settings.modelSharingV1?.peers).toEqual(['first']);
  });
  it('restores only peer-bound direct routes, including Tailnet TCP and WebSockets', async () => {
    const { peerId, publicKeyMultibase, deviceName, platform, createdAt } = await createDeviceIdentity('cli', 'Remote CLI');
    const tcp = `/ip4/100.64.1.2/tcp/3210/p2p/${peerId}`;
    const ws = `/ip4/100.127.255.254/tcp/3211/ws/p2p/${peerId}`;
    const record = {
      peerId,
      publicKeyMultibase,
      deviceName,
      platform,
      createdAt,
      trustMode: 'local-pairing' as const,
      multiaddrs: [tcp, ws, tcp, `${tcp}/p2p-circuit/p2p/${peerId}`, `${ws}x`, tcp.replace('3210', '0'), tcp.replace('100.64.1.2', '0.0.0.0')],
    };
    expect(pairedBootstrapAddresses([record])).toEqual([tcp, ws]);
    expect(pairedBootstrapAddresses([{ ...record, revokedAt: 2 }, { ...record, trustMode: 'cloud-account' }])).toEqual([]);
  });

  it.skipIf(!directHost)('actively reconnects a saved direct route without mDNS and retains it across settings writes', async () => {
    const initial = host();
    await initial.start();
    const identity = await createDeviceIdentity('cli', 'Saved CLI');
    const remote = new Libp2pDeviceNetworkService({
      identity,
      enableMdns: false,
      enableCircuitRelay: false,
      listen: { addresses: [`/ip4/${directHost!.address}/tcp/0/ws`] },
      rpcHandler: async () => ({ conversationId: 'restored' }),
    });
    try {
      await remote.start();
      const { peerId } = identity;
      const session = await initial.requestLocalPairing(peerId, { multiaddrs: remote.getMultiaddrs() });
      await remote.acceptPairing(session.sessionId);
      await initial.acceptPairing(session.sessionId);
      await initial.renameDevice(peerId, 'Build server');
      await initial.stop();
      const saved = (storage.settings.get('deviceNetwork') as DeviceNetworkPersistedSettings).trustedDevicesV1![0];
      expect(pairedBootstrapAddresses([saved]).length).toBeGreaterThan(0);
      const restarted = host();
      await restarted.start();
      await vi.waitFor(async () => {
        expect((await restarted.listDevices()).find(device => device.peerId === peerId)?.reachability.state).toBe('online');
      }, { timeout: 10_000 });
      await expect(restarted.sendRpc(peerId, AGENT_DEVICE_RPC_METHODS.getMainConversation, {})).resolves.toEqual({ conversationId: 'restored' });
      expect((await restarted.listDevices()).find(device => device.peerId === peerId)?.displayName).toBe('Build server');
      expect(storage.settings.get('deviceNetwork')).toMatchObject({ trustedDevicesV1: [saved] });
      await restarted.removeTrustedDevice(peerId);
      expect(storage.settings.get('deviceNetwork')).toMatchObject({ trustedDevicesV1: [{ peerId, revokedAt: expect.any(Number), multiaddrs: [] }] });
    } finally {
      await remote.stop();
    }
  }, 20_000);

  it('does not report startup success until ports are durable, even after repeated flush failures leave them in memory', async () => {
    storage.failPortWrites = 2;
    const service = host();
    await expect(service.start()).rejects.toThrow('settings flush failed');
    const ports = storedPorts();
    expect(ports).toBeDefined();
    expect(storage.persistedPorts).toBeUndefined();
    await expect(service.start()).rejects.toThrow('settings flush failed');
    expect(storage.persistedPorts).toBeUndefined();
    await service.start();
    expect(storage.persistedPorts).toEqual(ports);
    expect(boundListenPorts((await service.getLocalDevice()).multiaddrs!)).toEqual(ports);
  });
  it('reconnects a real browser WebSocket RPC after both peers restart with the original identity, trust, and invitation address', async () => {
    const first = host();
    await first.start();
    const identity = await first.getLocalIdentity();
    const ports = boundListenPorts((await first.getLocalDevice()).multiaddrs!);
    expect(storedPorts()).toEqual(ports);
    const address = `/ip4/127.0.0.1/tcp/${ports.webSocketPort}/ws/p2p/${identity.peerId}`;
    const browserIdentity = await createDeviceIdentity('mobile', 'restart browser');
    await expect(first.setModelSharing(browserIdentity.peerId, true)).rejects.toThrow('model_sharing_requires_local_pairing');
    const records = new Map<string, TrustedDeviceRecord>();
    const createBrowser = () => {
      const client = new BrowserNetwork({
        identity: browserIdentity,
        rpcMethods: [profileMethod],
        rpcHandler: async () => ({ app: 'TidGi', fingerprint: 'a'.repeat(64) }),
        bootstrapMultiaddrs: [address],
        enableCircuitRelay: false,
        trustStore: {
          loadTrustedDevices: async () => [...records.values()],
          saveTrustedDevice: async record => {
            records.set(record.peerId, record);
          },
          removeTrustedDevice: async peerId => {
            records.delete(peerId);
          },
        },
      });
      clients.push(client);
      return client;
    };
    const client = createBrowser();
    await client.start();
    const outbound = await client.requestLocalPairing(identity.peerId, { multiaddrs: [address] });
    const inbound = (await first.listPairingSessions()).find(session => session.remotePeerId === browserIdentity.peerId)!;
    expect(inbound.confirmCode).toBe(outbound.confirmCode);
    await first.acceptPairing(inbound.sessionId);
    await client.acceptPairing(outbound.sessionId);
    await vi.waitFor(async () => {
      expect((await first.listDevices()).find(d => d.peerId === browserIdentity.peerId)).toMatchObject({ app: 'TidGi', groupId: expect.any(String) });
    }, { timeout: 5000 });
    const directory = () =>
      client.sendRpc(identity.peerId, AGENT_DEVICE_RPC_METHODS.listExecutionModels, {
        conversationId: 'conversation',
        definitionId: 'definition',
      });
    await expect(directory()).resolves.toEqual({ accounts: [] });
    await expect(listDeviceModelAccounts(client, identity.peerId)).rejects.toThrow();
    storage.failPortWrites = 1;
    await expect(first.setModelSharing(browserIdentity.peerId, true)).rejects.toThrow('settings flush failed');
    expect(await first.listModelSharingPeers()).toEqual([]);
    await expect(listDeviceModelAccounts(client, identity.peerId)).rejects.toThrow();
    await first.setModelSharing(browserIdentity.peerId, true);
    await expect(directory()).resolves.toMatchObject({ accounts: [{ ownerPeerId: identity.peerId, providerId: 'configured' }] });
    const provider = createDeviceModelProvider(client, identity.peerId, 'configured');
    const response = await provider.chat({
      providerId: 'configured',
      logicalModelId: 'logical',
      wireModelId: 'wire',
      apiMode: 'chat-completions',
      conversationId: 'private-id',
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    });
    const parts = [];
    for await (const part of response as AsyncIterable<PortableLlmStreamPart>) parts.push(part);
    expect(parts).toEqual([{ type: 'text-delta', id: 'text', text: 'response' }, { type: 'finish', finishReason: 'stop' }]);
    const accounts = await listDeviceModelAccounts(client, identity.peerId);
    expect(accounts).toMatchObject([{
      providerId: 'configured',
      models: [{ modelId: 'logical' }],
      catalogProvider: { id: 'configured', name: 'Configured preset', env: [], models: [{ id: 'logical' }] },
    }]);
    expect(accounts[0]).not.toHaveProperty('secretRef');
    expect(accounts[0]).not.toHaveProperty('baseUrl');
    expect(await client.sendRpc(identity.peerId, AGENT_DEVICE_RPC_METHODS.getMainConversation, {})).toEqual({ echo: {} });
    await client.stop();
    await first.stop();

    const restarted = host();
    await restarted.start();
    expect((await restarted.getLocalIdentity()).peerId).toBe(identity.peerId);
    expect(boundListenPorts((await restarted.getLocalDevice()).multiaddrs!)).toEqual(ports);
    expect((await restarted.listDevices()).find(device => device.peerId === browserIdentity.peerId)?.trusted).toBe(true);
    const restoredBrowser = createBrowser();
    await restoredBrowser.start();
    expect(await restarted.listModelSharingPeers()).toEqual([browserIdentity.peerId]);
    await restarted.setModelSharing(browserIdentity.peerId, false);
    await expect(listDeviceModelAccounts(restoredBrowser, identity.peerId)).rejects.toThrow();
    expect(await restoredBrowser.sendRpc(identity.peerId, AGENT_DEVICE_RPC_METHODS.getMainConversation, {}, { signal: AbortSignal.timeout(5_000) })).toEqual({ echo: {} });
    await restarted.setModelSharing(browserIdentity.peerId, true);
    await restarted.removeTrustedDevice(browserIdentity.peerId);
    expect(await restarted.listModelSharingPeers()).toEqual([]);
    expect((storage.settings.get('deviceNetwork') as DeviceNetworkPersistedSettings).modelSharingV1?.peers).toEqual([]);
  }, 30_000);

  it('reports a saved-port collision without replacing the endpoint and can retry after the port is released', async () => {
    const first = host();
    await first.start();
    const ports = boundListenPorts((await first.getLocalDevice()).multiaddrs!);
    await first.stop();
    const blocker = createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(ports.webSocketPort, '0.0.0.0', resolve);
    });
    const restarted = host();
    try {
      await expect(restarted.start()).rejects.toThrow(`saved ports (TCP ${ports.tcpPort}, WebSocket ${ports.webSocketPort})`);
      expect(storedPorts()).toEqual(ports);
    } finally {
      await new Promise<void>((resolve, reject) =>
        blocker.close(error => {
          if (error) reject(error);
          else resolve();
        })
      );
    }
    await restarted.start();
    expect(boundListenPorts((await restarted.getLocalDevice()).multiaddrs!)).toEqual(ports);
  }, 30_000);

  it('uses ephemeral ports only for a new profile and rejects invalid saved ports', () => {
    expect(listenAddresses()).toEqual(['/ip4/0.0.0.0/tcp/0', '/ip4/0.0.0.0/tcp/0/ws']);
    expect(readListenPorts(undefined)).toBeUndefined();
    expect(() => readListenPorts({ tcpPort: 0, webSocketPort: 1234 })).toThrow('Invalid saved');
    expect(() => readListenPorts({ tcpPort: 1234, webSocketPort: 1234 })).toThrow('Invalid saved');
  });
});
