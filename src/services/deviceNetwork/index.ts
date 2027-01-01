import {
  CLOUD_ACCESS_TOKEN_SECRET_REF,
  CLOUD_DEVICE_FRESHNESS_MS,
  CLOUD_HEARTBEAT_INTERVAL_MS,
  DEVICE_IDENTITY_SECRET_REF,
  DEVICE_SYNC_INTERVAL_MS,
  RELAY_RENEWAL_WINDOW_MS,
} from '@/constants/deviceNetwork';
import { app } from 'electron';
import { inject, injectable } from 'inversify';
import { type PendingSettings, SettingsInbox, type SettingsOffer, settingsOfferMethod } from 'memeloop';
import { randomUUID } from 'node:crypto';
import { BehaviorSubject } from 'rxjs';
import { publishLanDevice } from './lanDiscovery';
import { listSshTargets, pairViaSsh, wakeViaSsh } from './sshPairing';
import { SshWake } from './sshWake';

import {
  CloudDeviceAuthorizer,
  createDeviceIdentity,
  createSignedDevicePairingInvite,
  Libp2pDeviceNetworkService,
  pairedBootstrapAddresses,
  parseVerifiedDevicePairingInvite,
  type RawSeedDeviceIdentity,
  signDeviceBinding,
  signDeviceIdentityPayload,
} from '@memeloop/libp2p';
import {
  AGENT_DEVICE_RPC_METHODS,
  ARTIFACT_STREAM_PROTOCOL,
  assertDeviceRpcRequest,
  buildDeviceHeartbeatMessage,
  type CloudDeviceClient,
  CloudDeviceFetchClient,
  type CloudDeviceRecord,
  cloudRecordToDevice,
  CONVERSATION_TOOLS_RPC_REGISTRATIONS,
  createConversationArtifactProvider,
  createDeviceModelStreamHandler,
  type Device,
  DEVICE_MODEL_PROTOCOL,
  type DeviceCapabilities,
  type DeviceCloudCommitFence,
  DeviceCloudConnectionCoordinator,
  type DeviceCloudConnectionSnapshot,
  type DeviceConnectionGrant,
  type DeviceConnectionGrantStringScope,
  type DeviceModelStreamHandler,
  type DeviceRpcHandler,
  type DeviceTrustStore,
  encodeDevicePairingInvite,
  listSharedModelAccounts,
  type LocalDeviceIdentity,
  type LocalPairingRequestOptions,
  LocalTrustDeviceAuthorizer,
  type MemeLoopDuplexStream,
  type MemeLoopProtocol,
  MutableDeviceAuthorizer,
  type PairingSession,
  type PublicDeviceIdentity,
  SCRIPT_TOOLS_RPC_REGISTRATIONS,
  type SharedModelAccount,
  StandardDeviceCloudConnectionAdapter,
  type SyncResult,
  type TrustedDeviceRecord,
  WORKSPACE_IMPORT_RPC_REGISTRATIONS,
} from 'memeloop/device-network';

import type { IAuthenticationService } from '@services/auth/interface';
import type { IDatabaseService } from '@services/database/interface';
import { getLocalAuthStore } from '@services/libs/authFileStore';
import { logger } from '@services/libs/log';
import serviceIdentifier from '@services/serviceIdentifier';

import { DeviceDirectory, deviceNamesMethod, profileMethod } from './deviceDirectory';
import { DeviceSync } from './deviceSync';
import type {
  DesktopDeviceConnectionOptions,
  DesktopDeviceSyncOptions,
  DeviceCloudConnectionStatus,
  DeviceNetworkPersistedSettings,
  HostDeviceNetworkPersistedCloudConfiguration,
  HostDeviceNetworkRuntimeOptions,
  IDeviceNetworkService,
} from './interface';
import { createInitialDeviceCloudConnectionStatus } from './interface';
import type { DeviceName, MobileProfile } from './interface';
import { boundListenPorts, listenAddresses, readListenPorts } from './listenPorts';
import { TrustedPeerRequests } from './trustedPeerRequests';
import { DesktopWikiGitHost, wikiGitWorkspaceId } from './wikiGit';

import { packWikiResponse, type WikiWebRequest, wikiWebRpc } from '@memeloop/tiddlywiki/node';
const desktopMethods = [
  wikiWebRpc,
  ...WORKSPACE_IMPORT_RPC_REGISTRATIONS,
  ...CONVERSATION_TOOLS_RPC_REGISTRATIONS,
  ...SCRIPT_TOOLS_RPC_REGISTRATIONS,
  deviceNamesMethod,
  profileMethod,
  settingsOfferMethod,
];
const attachmentMethods = new Set<string>([
  AGENT_DEVICE_RPC_METHODS.getAttachmentChunk,
  AGENT_DEVICE_RPC_METHODS.beginAttachmentUpload,
  AGENT_DEVICE_RPC_METHODS.uploadAttachmentChunk,
  AGENT_DEVICE_RPC_METHODS.commitAttachmentUpload,
]);

interface DesktopCloudConfiguration {
  cloudUrl: string;
  accessToken: string;
  client: CloudDeviceFetchClient;
}

/** Keeps the endpoint and bearer token inseparable across separate durable stores. */
interface StoredDesktopCloudCredential {
  version: 1;
  cloudUrl: string;
  accessToken: string;
}

/** Serialized as one auth-file value so no identity material reaches settings. */
interface StoredDesktopDeviceIdentity {
  peerId: string;
  publicKeyMultibase: string;
  privateKeyRawSeedBase64Url: string;
  deviceName: string;
  platform: 'desktop';
  createdAt: number;
}

function isStoredDesktopCloudCredential(value: unknown): value is StoredDesktopCloudCredential {
  const credential = value as Record<string, unknown> | undefined;
  return Boolean(
    credential &&
      credential.version === 1 &&
      typeof credential.cloudUrl === 'string' &&
      typeof credential.accessToken === 'string',
  );
}

function isStoredDesktopDeviceIdentity(value: unknown): value is StoredDesktopDeviceIdentity {
  const identity = value as Record<string, unknown> | undefined;
  return Boolean(
    identity &&
      typeof identity.peerId === 'string' && identity.peerId.length > 0 &&
      typeof identity.publicKeyMultibase === 'string' && identity.publicKeyMultibase.length > 0 &&
      typeof identity.privateKeyRawSeedBase64Url === 'string' && identity.privateKeyRawSeedBase64Url.length > 0 &&
      typeof identity.deviceName === 'string' &&
      identity.platform === 'desktop' &&
      typeof identity.createdAt === 'number' && Number.isFinite(identity.createdAt),
  );
}

function loadStoredCloudCredential(): StoredDesktopCloudCredential | undefined {
  const serialized = getLocalAuthStore().get(CLOUD_ACCESS_TOKEN_SECRET_REF);
  if (serialized === undefined) return undefined;
  try {
    const credential: unknown = JSON.parse(serialized);
    return isStoredDesktopCloudCredential(credential) ? credential : undefined;
  } catch {
    return undefined;
  }
}

function saveCloudCredential(config: Pick<DesktopCloudConfiguration, 'cloudUrl' | 'accessToken'>): void {
  const credential: StoredDesktopCloudCredential = {
    version: 1,
    cloudUrl: config.cloudUrl,
    accessToken: config.accessToken,
  };
  getLocalAuthStore().set(CLOUD_ACCESS_TOKEN_SECRET_REF, JSON.stringify(credential));
}

function isTrustedDeviceRecord(value: unknown): value is TrustedDeviceRecord {
  const record = value as Record<string, unknown> | undefined;
  return Boolean(
    record &&
      typeof record.peerId === 'string' &&
      typeof record.publicKeyMultibase === 'string' &&
      typeof record.deviceName === 'string' &&
      typeof record.platform === 'string' &&
      typeof record.trustMode === 'string' &&
      typeof record.createdAt === 'number',
  );
}

function clonePersistedSettings(settings: DeviceNetworkPersistedSettings | undefined): DeviceNetworkPersistedSettings {
  const cloudUrl = settings?.cloudConfigurationV1?.cloudUrl;
  const sharing = settings?.modelSharingV1;
  return {
    // Deliberately reconstruct the known settings shape. This drops legacy
    // credential and identity records rather than carrying secrets
    // through a later unrelated settings write.
    cloudConfigurationV1: typeof cloudUrl === 'string' ? { cloudUrl } : undefined,
    listenPortsV1: settings?.listenPortsV1 && { ...settings.listenPortsV1 },
    deviceNames: settings?.deviceNames && { ...settings.deviceNames },
    mobileProfiles: settings?.mobileProfiles && { ...settings.mobileProfiles },
    syncReports: settings?.syncReports && { ...settings.syncReports },
    sshTargets: settings?.sshTargets && { ...settings.sshTargets },
    cloudTrustSnapshotV1: settings?.cloudTrustSnapshotV1 && { ...settings.cloudTrustSnapshotV1 },
    trustedDevicesV1: settings?.trustedDevicesV1?.map(record => ({ ...record })),
    ...(sharing && Array.isArray(sharing.peers) && {
      modelSharingV1: { ownerPeerId: sharing.ownerPeerId, peers: sharing.peers.filter(peer => typeof peer === 'string') },
    }),
  };
}

function clearLocalPairingSettings(settings: DeviceNetworkPersistedSettings, peerId: string): void {
  if (settings.sshTargets) delete settings.sshTargets[peerId];
  clearModelGrant(settings, peerId);
}

function clearModelGrant(settings: DeviceNetworkPersistedSettings, peerId: string): void {
  const sharing = settings.modelSharingV1;
  if (sharing) sharing.peers = sharing.peers.filter(peer => peer !== peerId);
}

/** Serializes changes to the shared settings snapshot so independent sync/trust/cloud writes cannot clobber each other. */
export class DeviceNetworkSettingsStore {
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly databaseService: IDatabaseService) {}

  public async read(): Promise<DeviceNetworkPersistedSettings> {
    await this.pending;
    return clonePersistedSettings(this.databaseService.getSetting('deviceNetwork'));
  }

  public async update(
    mutate: (settings: DeviceNetworkPersistedSettings) => void,
    flushImmediately = false,
    onFlushFailure?: (settings: DeviceNetworkPersistedSettings) => void,
  ): Promise<void> {
    const operation = this.pending.then(async () => {
      const next = clonePersistedSettings(this.databaseService.getSetting('deviceNetwork'));
      mutate(next);
      this.databaseService.setSetting('deviceNetwork', next);
      if (flushImmediately) {
        try {
          await this.databaseService.immediatelyStoreSettingsToFile();
        } catch (error) {
          if (onFlushFailure) {
            const failed = clonePersistedSettings(next);
            onFlushFailure(failed);
            this.databaseService.setSetting('deviceNetwork', failed);
          }
          throw error;
        }
      }
    });
    this.pending = operation.catch(() => undefined);
    await operation;
  }
}

class DatabaseSettingsDeviceTrustStore implements DeviceTrustStore {
  private readonly epoch = randomUUID();

  constructor(private readonly settingsStore: DeviceNetworkSettingsStore) {}

  public async loadTrustedDevices(): Promise<TrustedDeviceRecord[]> {
    const stored: unknown = (await this.settingsStore.read()).trustedDevicesV1;
    return Array.isArray(stored) ? stored.filter(isTrustedDeviceRecord) : [];
  }

  public async saveTrustedDevice(record: TrustedDeviceRecord): Promise<void> {
    await this.settingsStore.update(settings => {
      const records = (settings.trustedDevicesV1 ?? []).filter(isTrustedDeviceRecord);
      const previous = records.find(current => current.peerId === record.peerId);
      if (
        record.trustMode !== 'local-pairing' || record.revokedAt !== undefined || record.locallyUnpaired ||
        previous?.trustMode !== 'local-pairing' || previous.revokedAt !== undefined || previous.createdAt !== record.createdAt
      ) clearLocalPairingSettings(settings, record.peerId);
      const next = records.filter((current) => current.peerId !== record.peerId);
      next.push(record);
      settings.trustedDevicesV1 = next;
    });
  }

  public async removeTrustedDevice(peerId: string): Promise<void> {
    await this.settingsStore.update(settings => {
      clearLocalPairingSettings(settings, peerId);
      settings.trustedDevicesV1 = (settings.trustedDevicesV1 ?? [])
        .filter(isTrustedDeviceRecord)
        .filter(record => record.peerId !== peerId);
    });
  }

  /** Replace every Cloud-account trust row in one serialized durable write. */
  public async commitCloudAccountSnapshot(
    records: readonly TrustedDeviceRecord[],
    fence: DeviceCloudCommitFence,
  ): Promise<readonly TrustedDeviceRecord[] | undefined> {
    const peerIds = new Set<string>();
    for (const record of records) {
      if (record.trustMode !== 'cloud-account' || peerIds.has(record.peerId)) {
        throw new TypeError('invalid_cloud_account_trust_snapshot');
      }
      peerIds.add(record.peerId);
    }
    let committed: TrustedDeviceRecord[] | undefined;
    await this.settingsStore.update(settings => {
      fence.throwIfStale();
      const metadata = settings.cloudTrustSnapshotV1;
      if (metadata?.epoch === this.epoch && metadata.generation > fence.generation) return;
      const nextByPeerId = new Map(
        (settings.trustedDevicesV1 ?? [])
          .filter(isTrustedDeviceRecord)
          .filter(record => record.trustMode !== 'cloud-account')
          .map(record => [record.peerId, { ...record }]),
      );
      for (const record of records) {
        if (nextByPeerId.get(record.peerId)?.trustMode === 'local-pairing') continue;
        nextByPeerId.set(record.peerId, { ...record });
      }
      committed = [...nextByPeerId.values()].sort((left, right) => left.peerId.localeCompare(right.peerId));
      settings.trustedDevicesV1 = committed;
      settings.cloudTrustSnapshotV1 = { epoch: this.epoch, generation: fence.generation };
    }, true);
    fence.throwIfStale();
    return committed?.map(record => ({ ...record }));
  }

  /** Coordinator disposal is serialized after the old generation has drained. */
  public async clearCloudAccountSnapshot(signal: AbortSignal): Promise<void> {
    await this.settingsStore.update(settings => {
      signal.throwIfAborted();
      settings.trustedDevicesV1 = (settings.trustedDevicesV1 ?? [])
        .filter(isTrustedDeviceRecord)
        .filter(record => record.trustMode !== 'cloud-account');
      delete settings.cloudTrustSnapshotV1;
    }, true);
    signal.throwIfAborted();
  }
}

const emptyCapabilities: DeviceCapabilities = {
  tools: [],
  mcpServers: [],
  hasWiki: false,
  agentLoop: false,
  imChannels: [],
  wikis: [],
};

function createDesktopCloudClient(
  config: Pick<DesktopCloudConfiguration, 'cloudUrl' | 'accessToken'>,
): CloudDeviceFetchClient {
  return new CloudDeviceFetchClient({
    baseUrl: config.cloudUrl,
    accessToken: config.accessToken,
  });
}

function stringScope(value: unknown): DeviceConnectionGrantStringScope {
  return typeof value === 'string' && value.length > 0
    ? { mode: 'ids', ids: [value] }
    : { mode: 'none' };
}

@injectable()
export class DeviceNetworkService implements IDeviceNetworkService {
  private core?: Libp2pDeviceNetworkService;
  private identity?: RawSeedDeviceIdentity;
  private loadingIdentity?: Promise<void>;
  private started = false;
  private readonly settingsStore: DeviceNetworkSettingsStore;
  private readonly trustStore: DatabaseSettingsDeviceTrustStore;
  private cloudConfig?: DesktopCloudConfiguration;
  private cloudClient?: CloudDeviceFetchClient;
  private cloudCoordinator?: DeviceCloudConnectionCoordinator<CloudDeviceClient>;
  private standardCloudAdapter?: StandardDeviceCloudConnectionAdapter;
  private mutableAuthorizer?: MutableDeviceAuthorizer;
  private lastCloudDevices: CloudDeviceRecord[] = [];
  private cloudConfigurationRequest = 0;
  private cloudConfigurationCommit: Promise<void> = Promise.resolve();
  private cloudValidationController = new AbortController();
  private readonly activeOperations = new Map<string, AbortController>();
  private cloudStatus: DeviceCloudConnectionStatus = createInitialDeviceCloudConnectionStatus();
  public cloudStatus$ = new BehaviorSubject<DeviceCloudConnectionStatus>(this.cloudStatus);
  private runtimeOptions: HostDeviceNetworkRuntimeOptions = {};
  private modelHandler?: DeviceModelStreamHandler;
  private wikiGit?: DesktopWikiGitHost;
  public devices$ = new BehaviorSubject<Device[]>([]);
  private readonly settingsInbox = new SettingsInbox();
  public pendingSettings$ = new BehaviorSubject<PendingSettings[]>([]);

  public async dismissSettings(peerId: string, kind?: SettingsOffer['kind']): Promise<void> {
    this.settingsInbox.replace(peerId, kind);
    this.pendingSettings$.next(this.settingsInbox.snapshot());
  }
  public pairingSessions$ = new BehaviorSubject<PairingSession[]>([]);
  private deviceNetworkUnsubscribers: Array<() => void> = [];
  private readonly trustedPeerRequests = new TrustedPeerRequests();
  private readonly directory: DeviceDirectory;
  private readonly sync: DeviceSync;
  private readonly pendingSshTargets = new Map<string, string>();
  private readonly sshWake = new SshWake(
    peerId => this.rawDevices.some(device => device.peerId === peerId && device.reachability.state === 'online'),
    async (peerId, multiaddrs, signal) => {
      await this.core!.connectLocalPairedDevice(peerId, { multiaddrs, retainedMultiaddrs: multiaddrs, signal });
    },
  );
  private maintenance?: ReturnType<typeof setInterval>;
  private rawDevices: Device[] = [];

  public get syncReports$() {
    return this.sync.reports;
  }

  constructor(
    @inject(serviceIdentifier.Authentication) private readonly authService: IAuthenticationService,
    @inject(serviceIdentifier.Database) databaseService: IDatabaseService,
  ) {
    this.settingsStore = new DeviceNetworkSettingsStore(databaseService);
    this.trustStore = new DatabaseSettingsDeviceTrustStore(this.settingsStore);
    this.directory = new DeviceDirectory(this.settingsStore, () => {
      this.publishDevices();
    });
    this.sync = new DeviceSync(this.settingsStore);
  }

  public configureRuntime(options: HostDeviceNetworkRuntimeOptions): void {
    this.runtimeOptions = options;
  }

  public async getLocalIdentity(): Promise<PublicDeviceIdentity> {
    await this.ensureIdentity();
    const { peerId, publicKeyMultibase, createdAt, deviceName, platform } = this.identity!;
    return { peerId, publicKeyMultibase, createdAt, deviceName, platform };
  }

  public async authorizeAgentRpc(request: Pick<Parameters<DeviceRpcHandler>[0], 'remotePeerId' | 'presentedGrant'>): Promise<boolean> {
    return this.mutableAuthorizer?.canOpenProtocol({
      ...request,
      protocol: '/memeloop/rpc/2.0.0',
      direction: 'inbound',
    }) ?? false;
  }

  private stopLanDiscovery?: () => void;

  public async start(): Promise<void> {
    if (this.started) return;
    await this.loadPersistedCloudConfiguration();
    await this.ensureIdentity();

    this.mutableAuthorizer = new MutableDeviceAuthorizer(this.createLocalPairingAuthorizer());

    const capabilities = await this.buildCapabilities();
    const settings = await this.settingsStore.read();
    this.directory.load(settings.deviceNames, settings.mobileProfiles);
    this.syncReports$.next(settings.syncReports ?? {});
    const listenPorts = readListenPorts(settings.listenPortsV1);
    const source = this.runtimeOptions.modelSource;
    this.modelHandler = source && createDeviceModelStreamHandler({
      ...source,
      isSharedWith: async peerId => (await this.listModelSharingPeers()).includes(peerId),
    });
    const getWorkspace = this.runtimeOptions.getWikiGitWorkspace;
    this.wikiGit = getWorkspace && new DesktopWikiGitHost(getWorkspace, peerId => peerId === this.identity?.peerId ? undefined : this.getTrustedDevice(peerId));
    this.core = new Libp2pDeviceNetworkService({
      ...(this.wikiGit && { wikiGit: this.wikiGit }),
      identity: this.identity!,
      capabilities,
      trustStore: this.trustStore,
      bootstrapMultiaddrs: pairedBootstrapAddresses((settings.trustedDevicesV1 ?? []).filter(isTrustedDeviceRecord)),
      rpcMethods: desktopMethods,
      authorizer: this.mutableAuthorizer,
      enableMdns: true,
      listen: { addresses: listenAddresses(listenPorts) },
      syncStorage: this.runtimeOptions.syncStorage,
      artifactStream: this.runtimeOptions.syncStorage && createConversationArtifactProvider(
        this.runtimeOptions.syncStorage,
        async remotePeerId => this.isLocallyPaired(remotePeerId) && await this.authorizeAgentRpc({ remotePeerId }),
      ),
      rpcHandler: async request => {
        if (request.method === wikiWebRpc.method) {
          if (request.presentedGrant || !this.isLocallyPaired(request.remotePeerId) || !await this.authorizeAgentRpc(request)) throw new Error('device_not_trusted');
          const { serveLocalWiki } = await import('../agentInstance/runtime/conversationWiki');
          return packWikiResponse(await serveLocalWiki(request.parameters as WikiWebRequest));
        }
        if (request.method === settingsOfferMethod.method) {
          if (request.presentedGrant || !this.isLocallyPaired(request.remotePeerId) || !await this.authorizeAgentRpc(request)) throw new Error('device_not_trusted');
          const result = this.settingsInbox.receive(request.remotePeerId, request.parameters);
          this.pendingSettings$.next(this.settingsInbox.snapshot());
          return result;
        }
        if (request.method !== deviceNamesMethod.method) {
          if (attachmentMethods.has(request.method)) this.requireAttachmentPeer(request.remotePeerId, request.presentedGrant);
          if (!this.runtimeOptions.rpcHandler) throw new Error('rpc_method_not_found');
          return this.runtimeOptions.rpcHandler(request);
        }
        if (request.presentedGrant || !await this.authorizeAgentRpc(request)) throw new Error('device_not_trusted');
        const ids = new Set(request.parameters as string[]);
        return this.directory.select(this.localPeers().filter(id => ids.has(id)));
      },
      modelHandler: this.modelHandler,
    });
    try {
      await this.core.start();
      const ports = boundListenPorts(this.core.getMultiaddrs());
      await this.settingsStore.update(settings => {
        settings.listenPortsV1 = ports;
      }, true);
    } catch (error) {
      await this.core.stop().catch(() => undefined);
      this.core = undefined;
      this.mutableAuthorizer = undefined;
      if (listenPorts) {
        throw new Error(
          `Device network could not start on saved ports (TCP ${listenPorts.tcpPort}, WebSocket ${listenPorts.webSocketPort}): ${
            error instanceof Error ? error.message : String(error)
          }`,
          { cause: error },
        );
      }
      throw error;
    }
    try {
      const ports = boundListenPorts(this.core.getMultiaddrs());
      this.stopLanDiscovery = publishLanDevice(this.identity!.peerId, ports.webSocketPort, error => {
        logger.warn('DeviceNetworkService LAN discovery unavailable', { error });
      }, this.identity!.deviceName);
    } catch (error) {
      logger.warn('DeviceNetworkService LAN discovery unavailable', { error });
    }
    this.standardCloudAdapter = this.createStandardCloudAdapter();

    this.started = true;
    const initialDevices = await this.core.listDevices();
    this.trustedPeerRequests.updateDevices(initialDevices);
    this.rawDevices = initialDevices;
    this.publishDevices();
    // Wire core observables to IPC-serializable BehaviorSubjects.
    // The core's observe methods return unsubscribe functions that cannot cross IPC,
    // so we mirror their values into Value$ observables exposed to the renderer.
    this.deviceNetworkUnsubscribers.push(
      this.core.observeDevices((devices) => {
        this.trustedPeerRequests.updateDevices(devices);
        const previous = this.rawDevices;
        this.rawDevices = devices;
        this.publishDevices();
        for (const device of devices) {
          if (!previous.some(d => d.peerId === device.peerId && d.trusted && d.reachability.state === 'online')) this.maintain(device, true);
        }
      }),
      this.core.observePairingSessions((sessions) => {
        this.pairingSessions$.next(sessions);
      }),
    );
    const tick = () => {
      this.rawDevices.forEach(device => {
        this.maintain(device);
      });
    };
    this.maintenance = setInterval(tick, DEVICE_SYNC_INTERVAL_MS);
    initialDevices.forEach(device => {
      this.maintain(device, device.reachability.state === 'online');
    });
    this.ensureCloudCoordinator();
    await this.cloudCoordinator!.setConfiguration(this.cloudClient).catch((error: unknown) => {
      logger.warn('DeviceNetworkService initial Cloud connection failed; recovery remains scheduled', { error });
    });
    await this.cloudCoordinator!.start().catch((error: unknown) => {
      logger.warn('DeviceNetworkService initial Cloud maintenance failed; recovery remains scheduled', { error });
    });
    logger.info('DeviceNetworkService started', { peerId: this.identity!.peerId, cloud: !!this.cloudClient });
  }

  public async stop(): Promise<void> {
    if (!this.started) return;
    this.wikiGit?.revoke();
    this.wikiGit = undefined;
    clearInterval(this.maintenance);
    this.sshWake.stop();
    this.pendingSshTargets.clear();
    this.rawDevices = [];
    this.stopLanDiscovery?.();
    this.stopLanDiscovery = undefined;
    await this.cloudCoordinator?.stop();
    for (const unsubscribe of this.deviceNetworkUnsubscribers) {
      unsubscribe();
    }
    this.deviceNetworkUnsubscribers = [];
    await this.core?.stop();
    this.trustedPeerRequests.updateDevices([]);
    this.devices$.next([]);
    this.core = undefined;
    this.started = false;
    this.lastCloudDevices = [];
    this.standardCloudAdapter = undefined;
    this.cloudCoordinator = undefined;
    this.mutableAuthorizer = undefined;
    logger.info('DeviceNetworkService stopped');
  }

  public async configureCloud(config: { cloudUrl: string; accessToken: string }): Promise<void> {
    const normalized = validateCloudConfiguration(config);
    const request = ++this.cloudConfigurationRequest;
    this.cloudValidationController.abort(new Error('device cloud validation superseded'));
    this.cloudValidationController = new AbortController();
    const validationSignal = this.cloudValidationController.signal;
    const client = createDesktopCloudClient(normalized);
    await Promise.all([
      client.getConnectionGrantPublicKey(validationSignal),
      // The key endpoint may be public. Listing proves the supplied account
      // token before the currently working generation is disturbed.
      client.listDevices(validationSignal),
    ]);
    if (request !== this.cloudConfigurationRequest) throw new Error('stale device cloud configuration');
    await this.enqueueCloudConfigurationCommit(async () => {
      if (request !== this.cloudConfigurationRequest) throw new Error('stale device cloud configuration');
      const shouldResumeCoordinator = this.started && this.cloudCoordinator !== undefined;
      if (shouldResumeCoordinator) await this.cloudCoordinator!.stop();
      saveCloudCredential(normalized);
      const record: HostDeviceNetworkPersistedCloudConfiguration = { cloudUrl: normalized.cloudUrl };
      await this.settingsStore.update(settings => {
        settings.cloudConfigurationV1 = record;
      }, true);
      await this.applyCloudConfiguration({ ...normalized, client }, shouldResumeCoordinator);
    });
  }

  public async clearCloudConfiguration(): Promise<void> {
    ++this.cloudConfigurationRequest;
    this.cloudValidationController.abort(new Error('device cloud configuration cleared'));
    await this.enqueueCloudConfigurationCommit(async () => {
      const shouldResumeCoordinator = this.started && this.cloudCoordinator !== undefined;
      if (shouldResumeCoordinator) await this.cloudCoordinator!.stop();
      await this.settingsStore.update(settings => {
        delete settings.cloudConfigurationV1;
      }, true);
      getLocalAuthStore().delete(CLOUD_ACCESS_TOKEN_SECRET_REF);
      this.cloudConfig = undefined;
      this.cloudClient = undefined;
      this.lastCloudDevices = [];
      const cleanupController = new AbortController();
      await this.trustStore.clearCloudAccountSnapshot(cleanupController.signal);
      await this.cloudCoordinator?.setConfiguration(undefined);
      if (shouldResumeCoordinator) await this.cloudCoordinator!.start();
      this.updateCloudStatus(createInitialDeviceCloudConnectionStatus());
    });
  }

  public async getCloudConnectionStatus(): Promise<DeviceCloudConnectionStatus> {
    await this.loadPersistedCloudConfiguration();
    return { ...this.cloudStatus };
  }

  public async syncCloudDevices(): Promise<CloudDeviceRecord[]> {
    if (!this.cloudClient || !this.cloudCoordinator) throw new Error('cloud_not_configured');
    await this.cloudCoordinator.runNow();
    return this.lastCloudDevices.map(device => ({ ...device }));
  }

  private async applyCloudDirectory(
    devices: readonly CloudDeviceRecord[],
    fence: DeviceCloudCommitFence,
  ): Promise<void> {
    fence.throwIfStale();
    if (!this.core || !this.identity) throw new Error('device_network_not_started');
    const remoteDevices = devices.filter(device => device.peerId !== this.identity!.peerId);
    const records = await this.trustStore.loadTrustedDevices();
    fence.throwIfStale();
    const existingByPeerId = new Map(records.map(record => [record.peerId, record]));
    const seenPeerIds = new Set<string>();
    const cloudSnapshot: TrustedDeviceRecord[] = [];
    const now = Date.now();
    for (const device of remoteDevices) {
      if (seenPeerIds.has(device.peerId)) throw new Error('cloud_directory_duplicate_peer');
      seenPeerIds.add(device.peerId);
      if (device.revokedAt || existingByPeerId.get(device.peerId)?.trustMode === 'local-pairing') continue;
      cloudSnapshot.push({
        peerId: device.peerId,
        publicKeyMultibase: device.publicKeyMultibase,
        deviceName: device.deviceName,
        platform: device.platform,
        trustMode: 'cloud-account',
        accountId: device.accountId,
        createdAt: existingByPeerId.get(device.peerId)?.createdAt ?? now,
        lastSeen: device.lastSeen,
      });
    }
    const committed = await this.trustStore.commitCloudAccountSnapshot(cloudSnapshot, fence);
    if (!committed) {
      fence.throwIfStale();
      throw new Error('cloud_directory_commit_rejected');
    }
    fence.throwIfStale();
    const committedByPeerId = new Map(committed.map(record => [record.peerId, record]));
    const activePeerIds = new Set(remoteDevices.filter(device => !device.revokedAt).map(device => device.peerId));
    const previousCloudPeerIds = new Set([
      ...records.filter(record => record.trustMode === 'cloud-account').map(record => record.peerId),
      ...this.core.listCloudDeviceAddressPeerIds(),
    ]);
    for (const peerId of previousCloudPeerIds) {
      if (activePeerIds.has(peerId)) continue;
      fence.throwIfStale();
      await this.core.removeCloudTrustedDevice(peerId);
      fence.throwIfStale();
      if (
        !fence.commitSynchronous(() => {
          this.core?.removeCloudDeviceAddresses(peerId);
          this.core?.removeCloudDiscoveredDevice(peerId);
        })
      ) fence.throwIfStale();
    }
    for (const device of remoteDevices) {
      fence.throwIfStale();
      const existing = this.core.getTrustedDevice(device.peerId);
      if (device.revokedAt) {
        if (
          !fence.commitSynchronous(() => {
            this.core?.removeCloudDeviceAddresses(device.peerId);
            this.core?.removeCloudDiscoveredDevice(device.peerId);
          })
        ) fence.throwIfStale();
        continue;
      }
      const trustMode = existing?.trustMode === 'local-pairing' ? 'local-pairing' as const : 'cloud-account' as const;
      const trustedDevice = trustMode === 'cloud-account' ? committedByPeerId.get(device.peerId) : existing;
      if (!trustedDevice) throw new Error('cloud_directory_trust_snapshot_missing');
      const discovered = cloudRecordToDevice(device, trustMode, now, CLOUD_DEVICE_FRESHNESS_MS);
      if (
        !fence.commitSynchronous(() => {
          if (trustMode === 'cloud-account') this.core?.upsertCloudTrustedDevice(trustedDevice);
          this.core?.setCloudDeviceAddresses(device.peerId, discovered.multiaddrs ?? []);
          this.core?.upsertCloudDiscoveredDevice(discovered);
        })
      ) fence.throwIfStale();
    }
    fence.throwIfStale();
    if (
      !fence.commitSynchronous(() => {
        this.lastCloudDevices = remoteDevices.filter(device => !device.revokedAt).map(device => ({ ...device }));
      })
    ) fence.throwIfStale();
  }

  public async getLocalDevice(): Promise<Device> {
    return this.directory.display(await this.core!.getLocalDevice());
  }

  public async listDevices(): Promise<Device[]> {
    return (await this.core!.listDevices()).map(device => this.directory.display(device));
  }

  private publishDevices() {
    this.devices$.next(this.rawDevices.map(device => this.directory.display(device)));
  }

  private localPeers() {
    return [this.identity!.peerId, ...this.rawDevices.filter(d => d.trusted && d.trustMode === 'local-pairing').map(d => d.peerId)];
  }

  private maintain(device: Device, connected = false) {
    if (!device.trusted || device.trustMode !== 'local-pairing') return;
    const { peerId } = device;
    if (device.reachability.state !== 'online') {
      if (!connected && this.syncReports$.value[peerId]?.automatic !== false) {
        void this.maintainRemote(peerId).catch((error: unknown) => logger.debug('SSH wake', { error }));
      }
      return;
    }
    if (device.platform === 'mobile' && (connected || !this.directory.hasProfile(peerId))) {
      void this.sendRpc<MobileProfile>(peerId, profileMethod.method, null)
        .then(profile => this.directory.remember(device, profile))
        .catch((error: unknown) => logger.debug('Mobile device profile', { error }));
    }
    if (device.platform === 'desktop') {
      const ids = this.localPeers();
      void this.sendRpc<Record<string, DeviceName>>(peerId, deviceNamesMethod.method, ids)
        .then(names => this.directory.merge(names, this.localPeers()))
        .catch((error: unknown) => logger.debug('Device name exchange', { error }));
    }
    if (this.runtimeOptions.syncStorage && this.syncReports$.value[peerId]?.automatic !== false) {
      void this.sync.run(peerId, true, () => this.exchange(peerId, {})).catch((error: unknown) => logger.debug('Conversation sync', { error }));
    }
  }

  private async maintainRemote(peerId: string) {
    if (!await this.getSshTarget(peerId) || !this.started || !this.getTrustedDevice(peerId)) return;
    if (this.runtimeOptions.syncStorage) {
      await this.sync.run(peerId, true, () => this.exchange(peerId, {}));
    } else {
      await this.ensureSshConnection(peerId);
    }
  }

  public async setAutomaticSync(peerId: string, automatic: boolean) {
    const device = this.rawDevices.find(d => d.peerId === peerId && d.trusted && d.trustMode === 'local-pairing');
    if (!device) throw new Error('device_not_trusted');
    await this.sync.update(peerId, { automatic });
    if (automatic) this.maintain(device);
  }

  public async renameDevice(peerId: string, name: string) {
    if (peerId !== this.identity?.peerId && !this.rawDevices.some(d => d.peerId === peerId && d.trusted)) throw new Error('device_not_trusted');
    await this.directory.rename(peerId, name);
  }

  public async groupDevice(peerId: string, targetPeerId: string | null) {
    const peers = this.rawDevices.filter(d => d.trusted && d.trustMode === 'local-pairing');
    const device = peers.find(d => d.peerId === peerId);
    const target = peers.find(d => d.peerId === targetPeerId);
    if (!device || (targetPeerId !== null && !target)) throw new Error('device_not_trusted');
    await this.directory.group(device, target, peers);
  }

  public async listSharedModelAccounts(): Promise<SharedModelAccount[]> {
    return this.started ? await listSharedModelAccounts(this) : [];
  }

  public getTrustedDevice(peerId: string): TrustedDeviceRecord | undefined {
    return locallyPairedRecord(this.core?.getTrustedDevice(peerId));
  }

  private isLocallyPaired(peerId: string): boolean {
    const record = this.getTrustedDevice(peerId);
    return !!record && !record.locallyUnpaired && record.revokedAt === undefined && peerId !== this.identity?.peerId;
  }

  public async listModelSharingPeers(): Promise<string[]> {
    const sharing = (await this.settingsStore.read()).modelSharingV1;
    return sharing && sharing.ownerPeerId === this.identity?.peerId ? sharing.peers.filter(peer => this.isLocallyPaired(peer)) : [];
  }

  public async listWikiGitSharing(peerId: string): Promise<string[]> {
    return this.wikiGit?.list(peerId) ?? [];
  }

  public async listWikiGitCandidates() {
    if (!this.started || !this.wikiGit || !this.runtimeOptions.listWikiGitCandidates) throw new Error('wiki_git_transport_unavailable');
    return this.runtimeOptions.listWikiGitCandidates();
  }

  public async setWikiGitSharing(peerId: string, workspaceId: string, enabled: boolean): Promise<void> {
    if (typeof peerId !== 'string' || !peerId || typeof workspaceId !== 'string' || !wikiGitWorkspaceId.test(workspaceId) || typeof enabled !== 'boolean') {
      throw new TypeError('invalid_wiki_git_grant');
    }
    const core = this.core;
    // Older libp2p builds silently ignore unknown constructor options.
    if (!this.started || !this.wikiGit || !core || !('revokeWikiGit' in core) || typeof core.revokeWikiGit !== 'function') {
      throw new Error('wiki_git_transport_unavailable');
    }
    if (enabled) return this.wikiGit.share(peerId, workspaceId);
    this.wikiGit.revoke(peerId, workspaceId);
    core.revokeWikiGit(peerId, workspaceId);
  }

  public async setModelSharing(peerId: string, enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean' || typeof peerId !== 'string' || !peerId) throw new TypeError('invalid_model_grant');
    if (!enabled) this.modelHandler?.revoke(peerId);
    await this.settingsStore.update(
      settings => {
        if (!enabled) {
          clearModelGrant(settings, peerId);
          return;
        }
        const ownerPeerId = this.identity?.peerId;
        if (!ownerPeerId || !this.isLocallyPaired(peerId)) throw new Error('model_sharing_requires_local_pairing');
        const previous = settings.modelSharingV1;
        const peers = previous?.ownerPeerId === ownerPeerId ? previous.peers : [];
        settings.modelSharingV1 = { ownerPeerId, peers: [...new Set([...peers, peerId])] };
      },
      true,
      settings => {
        // Authorization reads wait for this entire operation, including rollback.
        clearModelGrant(settings, peerId);
        this.modelHandler?.revoke(peerId);
      },
    );
  }

  public observeDevices(listener: (devices: Device[]) => void): () => void {
    const subscription = this.devices$.subscribe(listener);
    return () => {
      subscription.unsubscribe();
    };
  }

  public async listPairingSessions(): Promise<PairingSession[]> {
    return this.core!.listPairingSessions();
  }

  public observePairingSessions(listener: (sessions: PairingSession[]) => void): () => void {
    return this.core!.observePairingSessions(listener);
  }

  public async requestLocalPairing(peerId: string, options?: LocalPairingRequestOptions): Promise<PairingSession> {
    return this.core!.requestLocalPairing(peerId, options);
  }

  public async listSshTargets(): Promise<string[]> {
    return listSshTargets();
  }

  public async pairViaSsh(target: string): Promise<string> {
    const { code, peerId } = await pairViaSsh(target, await this.createPairingInvite());
    const session = (await this.listPairingSessions()).find(s => s.status === 'pending' && s.remotePeerId === peerId && s.confirmCode === code);
    if (!session) throw new Error('ssh_pairing_session_missing');
    this.pendingSshTargets.set(session.sessionId, target);
    return code;
  }

  public async getSshTarget(peerId: string): Promise<string | undefined> {
    return (await this.settingsStore.read()).sshTargets?.[peerId];
  }

  private async saveSshTarget(peerId: string, target: string | undefined) {
    await this.settingsStore.update(settings => {
      if (!this.getTrustedDevice(peerId)) throw new Error('device_not_trusted');
      this.sshWake.cancel(peerId);
      if (target) settings.sshTargets = { ...settings.sshTargets, [peerId]: target };
      else if (settings.sshTargets) delete settings.sshTargets[peerId];
    }, true);
  }

  public async setSshTarget(peerId: string, target: string | undefined): Promise<void> {
    if (!this.getTrustedDevice(peerId)) throw new Error('device_not_trusted');
    if (target) await wakeViaSsh(target, peerId, AbortSignal.timeout(120_000));
    await this.saveSshTarget(peerId, target);
  }

  private async ensureSshConnection(peerId: string, signal?: AbortSignal) {
    if (this.rawDevices.some(device => device.peerId === peerId && device.reachability.state === 'online')) return;
    const target = await this.getSshTarget(peerId);
    const record = target && this.started && this.getTrustedDevice(peerId);
    if (record) await this.sshWake.ensure(peerId, target, pairedBootstrapAddresses([record]), signal);
  }

  public async createPairingInvite(): Promise<string> {
    await this.ensureIdentity();
    if (!this.core) throw new Error('device_network_not_started');
    return createDesktopSignedPairingInvitePayload(this.identity!, this.core.getMultiaddrs());
  }

  public async requestPairingFromInvite(serialized: string): Promise<PairingSession> {
    if (!this.core) throw new Error('device_network_not_started');
    const invite = await parseVerifiedDevicePairingInvite(serialized);
    return this.core.requestLocalPairing(invite.peerId, { multiaddrs: invite.multiaddrs });
  }

  public async acceptPairing(sessionId: string): Promise<void> {
    const target = this.pendingSshTargets.get(sessionId);
    const session = target && (await this.listPairingSessions()).find(s => s.sessionId === sessionId);
    await this.core!.acceptPairing(sessionId);
    this.pendingSshTargets.delete(sessionId);
    if (session && target) {
      await this.saveSshTarget(session.remotePeerId, target);
      if (!this.directory.select([session.remotePeerId])[session.remotePeerId]) await this.directory.rename(session.remotePeerId, target.split('@').pop()!);
    }
  }

  public async rejectPairing(sessionId: string): Promise<void> {
    this.pendingSshTargets.delete(sessionId);
    return this.core!.rejectPairing(sessionId);
  }

  public async removeTrustedDevice(peerId: string): Promise<void> {
    this.sshWake.cancel(peerId);
    this.wikiGit?.revoke(peerId);
    const core = this.core;
    if (core && 'revokeWikiGit' in core && typeof core.revokeWikiGit === 'function') core.revokeWikiGit(peerId);
    await this.sync.update(peerId, { automatic: false });
    await this.setModelSharing(peerId, false);
    await this.dismissSettings(peerId);
    return this.core!.removeTrustedDevice(peerId);
  }

  private requireAttachmentPeer(peerId: string, grant?: DeviceConnectionGrant): void {
    if (grant || !this.isLocallyPaired(peerId)) throw new Error('device_not_locally_paired');
  }

  public async openStream(
    peerId: string,
    protocol: MemeLoopProtocol,
    options: DesktopDeviceConnectionOptions = {},
  ): Promise<MemeLoopDuplexStream> {
    if (protocol === ARTIFACT_STREAM_PROTOCOL) {
      this.requireAttachmentPeer(peerId, options.presentedGrant);
      await this.ensureSshConnection(peerId, options.signal);
      this.requireAttachmentPeer(peerId);
      return this.core!.openStream(peerId, protocol, { signal: options.signal });
    }
    if (protocol === DEVICE_MODEL_PROTOCOL && (options.presentedGrant || !this.isLocallyPaired(peerId))) {
      throw new Error('model_sharing_requires_local_pairing');
    }
    const grant = options.presentedGrant ?? await this.resolveOutboundGrant(peerId, {
      conversationScope: { mode: 'none' },
      definitionScope: { mode: 'none' },
      protocols: [protocol],
      rpcMethodScope: { mode: 'none' },
    });
    await this.ensureSshConnection(peerId, options.signal);
    return this.core!.openStream(peerId, protocol, { presentedGrant: grant, signal: options.signal });
  }

  public async sendRpc<T>(
    peerId: string,
    method: string,
    parameters: unknown,
    options: DesktopDeviceConnectionOptions = {},
  ): Promise<T> {
    const core = this.core;
    if (!core || !this.started) throw new Error('device_network_not_started');
    assertDeviceRpcRequest(method, parameters, desktopMethods);
    const operationController = options.operationId ? this.getOperationController(options.operationId) : undefined;
    const signal = options.signal && operationController
      ? AbortSignal.any([options.signal, operationController.signal])
      : options.signal ?? operationController?.signal;
    const attachment = attachmentMethods.has(method);
    if (attachment) this.requireAttachmentPeer(peerId, options.presentedGrant);
    const isTrusted = () => {
      if (attachment) return this.isLocallyPaired(peerId);
      const record = core.getTrustedDevice(peerId);
      return record !== undefined && record.revokedAt === undefined;
    };
    return await this.trustedPeerRequests.run(peerId, isTrusted, async () => {
      signal?.throwIfAborted();
      if (method === AGENT_DEVICE_RPC_METHODS.listExecutionModels && (options.presentedGrant || !this.isLocallyPaired(peerId))) {
        throw new Error('model_sharing_requires_local_pairing');
      }
      const parameterRecord = parameters !== null && typeof parameters === 'object' && !Array.isArray(parameters)
        ? parameters as Record<string, unknown>
        : undefined;
      // File access is never authorized by account membership, including legacy RPC fallback.
      const grant = attachment ? undefined : options.presentedGrant ?? await this.resolveOutboundGrant(peerId, {
        conversationScope: stringScope(parameterRecord?.conversationId),
        definitionScope: stringScope(parameterRecord?.definitionId),
        protocols: ['/memeloop/rpc/2.0.0'],
        rpcMethodScope: { mode: 'ids', ids: [method] },
      });
      signal?.throwIfAborted();
      await this.ensureSshConnection(peerId, signal);
      if (!isTrusted()) throw new Error(`device_rpc_trust_changed:${peerId}`);
      return core.sendRpc<T>(peerId, method, parameters, { presentedGrant: grant, signal });
    });
  }

  public async syncWithDevice(peerId: string, options: DesktopDeviceSyncOptions = {}): Promise<SyncResult> {
    if (options.conversationIds || options.operationId || options.presentedGrant || options.signal) return this.exchange(peerId, options);
    return this.sync.run(peerId, false, () => this.exchange(peerId, options));
  }

  private async exchange(peerId: string, options: DesktopDeviceSyncOptions): Promise<SyncResult> {
    const operationController = options.operationId ? this.getOperationController(options.operationId) : undefined;
    const signal = options.signal && operationController
      ? AbortSignal.any([options.signal, operationController.signal])
      : options.signal ?? operationController?.signal;
    signal?.throwIfAborted();
    const grant = options.presentedGrant ?? await this.resolveOutboundGrant(peerId, {
      conversationScope: options.conversationIds === undefined
        ? { mode: 'all' }
        : { mode: 'ids', ids: [...new Set(options.conversationIds)].sort() },
      definitionScope: { mode: 'none' },
      protocols: ['/memeloop/sync/2.0.0'],
      rpcMethodScope: { mode: 'none' },
    });
    signal?.throwIfAborted();
    const { operationId: _operationId, ...syncOptions } = options;
    await this.ensureSshConnection(peerId, signal);
    return this.core!.syncWithDevice(peerId, { ...syncOptions, presentedGrant: grant, signal });
  }

  public async abortOperation(operationId: string): Promise<void> {
    this.activeOperations.get(operationId)?.abort(new Error('device_operation_cancelled'));
  }

  public async finishOperation(operationId: string): Promise<void> {
    this.activeOperations.delete(operationId);
  }

  private getOperationController(operationId: string): AbortController {
    const existing = this.activeOperations.get(operationId);
    if (existing) return existing;
    const controller = new AbortController();
    this.activeOperations.set(operationId, controller);
    return controller;
  }

  private ensureCloudCoordinator(): void {
    if (this.cloudCoordinator) return;
    if (!this.standardCloudAdapter) this.standardCloudAdapter = this.createStandardCloudAdapter();
    this.cloudCoordinator = new DeviceCloudConnectionCoordinator<CloudDeviceClient>({
      adapter: this.standardCloudAdapter,
      heartbeatIntervalMs: CLOUD_HEARTBEAT_INTERVAL_MS,
      logWarning: (message, error) => {
        logger.warn(`DeviceNetworkService ${message}`, { error });
      },
      onStatus: (snapshot, fence) => {
        fence.commitSynchronous(() => {
          this.applyCloudConnectionSnapshot(snapshot);
        });
      },
    });
  }

  private createStandardCloudAdapter(): StandardDeviceCloudConnectionAdapter {
    if (!this.identity || !this.core) throw new Error('device_network_not_started');
    return new StandardDeviceCloudConnectionAdapter({
      capabilities: () => this.buildCapabilities(),
      configureConnectionGrantPublicKey: (publicKey, signal, fence) => {
        signal.throwIfAborted();
        fence.throwIfStale();
        const authorizer = new CloudDeviceAuthorizer({
          localPeerId: this.identity!.peerId,
          grantVerificationPublicKeyMultibase: publicKey.publicKeyMultibase,
          getTrustedDevice: peerId => locallyPairedRecord(this.core?.getTrustedDevice(peerId)),
        });
        if (!this.mutableAuthorizer?.setDelegate(authorizer, fence)) fence.throwIfStale();
        return Promise.resolve();
      },
      clearConnectionGrantPublicKey: (signal) => {
        this.mutableAuthorizer?.resetDelegate(signal);
        return Promise.resolve();
      },
      clearTokenCache: async (client, signal) => {
        signal.throwIfAborted();
        if (client instanceof CloudDeviceFetchClient) await client.clearCachedTokens(signal);
        signal.throwIfAborted();
        this.lastCloudDevices = [];
      },
      commitCloudDirectorySnapshot: async (input, fence) => {
        await this.applyCloudDirectory(input.cloudDevices, fence);
      },
      identity: this.identity,
      liveDirectory: this.core,
      network: {
        getMultiaddrs: () => this.core?.getMultiaddrs() ?? [],
        configureRelayReservation: async (token, signal, fence) => {
          if (signal !== fence.signal) throw new TypeError('relay_generation_signal_mismatch');
          await this.core?.configureRelayReservation(token, signal, fence);
          fence.throwIfStale();
        },
        clearRelayReservation: async (signal) => {
          signal.throwIfAborted();
          await this.core?.clearRelayReservation(signal);
          signal.throwIfAborted();
        },
      },
      relayRequiredForOnline: addresses => !hasValidDirectDeviceAddress(addresses),
      relayTokenSafetyMarginMs: RELAY_RENEWAL_WINDOW_MS,
      signDeviceBinding: async ({ accountId, identity, nonce, signal }) => {
        signal.throwIfAborted();
        const signature = await signDeviceBinding({
          accountId,
          identity: identity,
          nonce,
        });
        signal.throwIfAborted();
        return signature;
      },
      signHeartbeat: async ({ signal, ...unsigned }) => {
        signal.throwIfAborted();
        const nonce = randomUUID();
        const signature = await signDeviceIdentityPayload({
          identity: this.identity!,
          payload: buildDeviceHeartbeatMessage({ ...unsigned, nonce }),
        });
        signal.throwIfAborted();
        return { nonce, signature };
      },
      syncDevice: async (_client, peerId, signal) => this.sync.run(peerId, true, () => this.exchange(peerId, { signal })),
      trustStore: this.trustStore,
    });
  }

  private applyCloudConnectionSnapshot(snapshot: DeviceCloudConnectionSnapshot): void {
    const connected = snapshot.status === 'online' || snapshot.status === 'degraded';
    this.updateCloudStatus({
      ...snapshot,
      cloudUrl: this.cloudConfig?.cloudUrl,
      lastConnectedAt: connected ? Date.now() : this.cloudStatus.lastConnectedAt,
    });
  }

  private async resolveOutboundGrant(
    peerId: string,
    scopes: {
      conversationScope: DeviceConnectionGrantStringScope;
      definitionScope: DeviceConnectionGrantStringScope;
      protocols: MemeLoopProtocol[];
      rpcMethodScope: DeviceConnectionGrantStringScope;
    },
  ): Promise<DeviceConnectionGrant | undefined> {
    const trustedDevice = this.core?.getTrustedDevice(peerId);
    // A local pairing is its own explicit authorization boundary and must keep
    // working while Cloud is unavailable. Cloud-account trust, on the other
    // hand, is valid only together with a current signed connection grant.
    if (trustedDevice?.trustMode !== 'cloud-account') return undefined;
    if (!this.cloudClient || !this.identity) {
      throw new Error(`device_cloud_grant_unavailable:${peerId}`);
    }
    try {
      return await this.cloudClient.createConnectionGrant({
        subjectPeerId: this.identity.peerId,
        allowedPeerIds: [peerId],
        ...scopes,
      });
    } catch (error) {
      logger.warn('Failed to obtain outbound Cloud connection grant', { error, peerId });
      throw new Error(`device_cloud_grant_unavailable:${peerId}`, { cause: error });
    }
  }

  private async ensureIdentity(): Promise<void> {
    if (this.identity) return;
    this.loadingIdentity ??= this.loadIdentity().finally(() => {
      this.loadingIdentity = undefined;
    });
    await this.loadingIdentity;
  }

  private async loadIdentity(): Promise<void> {
    const identity = this.tryLoadStoredIdentity();
    if (identity) {
      await signDeviceIdentityPayload({ identity, payload: new Uint8Array(0) });
      this.identity = identity;
      return;
    }
    const createdIdentity = await this.createIdentity();
    this.saveIdentity(createdIdentity);
    this.identity = createdIdentity;
  }

  private async loadPersistedCloudConfiguration(): Promise<void> {
    if (this.cloudClient || this.cloudConfig) return;
    const stored = (await this.settingsStore.read()).cloudConfigurationV1;
    const credential = loadStoredCloudCredential();
    if (
      !stored ||
      typeof stored.cloudUrl !== 'string' ||
      credential === undefined ||
      credential.cloudUrl !== stored.cloudUrl
    ) return;
    try {
      const normalized = validateCloudConfiguration({
        cloudUrl: stored.cloudUrl,
        accessToken: credential.accessToken,
      });
      if (normalized.cloudUrl !== credential.cloudUrl) return;
      const client = createDesktopCloudClient(normalized);
      this.cloudConfig = { ...normalized, client };
      this.cloudClient = client;
      this.updateCloudStatus({
        ...createInitialDeviceCloudConnectionStatus(),
        status: 'offline',
        cloudUrl: normalized.cloudUrl,
      });
    } catch (error) {
      logger.warn('DeviceNetworkService ignored invalid persisted Cloud configuration', { error });
    }
  }

  private async applyCloudConfiguration(
    config: DesktopCloudConfiguration,
    shouldResumeCoordinator: boolean,
  ): Promise<void> {
    this.cloudConfig = config;
    this.cloudClient = config.client;
    this.lastCloudDevices = [];
    this.updateCloudStatus({
      ...createInitialDeviceCloudConnectionStatus(),
      status: 'offline',
      cloudUrl: config.cloudUrl,
    });
    if (!this.started) return;
    this.ensureCloudCoordinator();
    await this.cloudCoordinator!.setConfiguration(config.client);
    if (shouldResumeCoordinator) {
      await this.cloudCoordinator!.start().catch((error: unknown) => {
        logger.warn('DeviceNetworkService Cloud reconfiguration failed; recovery remains scheduled', { error });
      });
    }
  }

  private async enqueueCloudConfigurationCommit(operation: () => Promise<void>): Promise<void> {
    const commit = this.cloudConfigurationCommit.then(operation);
    this.cloudConfigurationCommit = commit.catch(() => undefined);
    await commit;
  }

  private updateCloudStatus(status: DeviceCloudConnectionStatus): void {
    this.cloudStatus = status;
    this.cloudStatus$.next({ ...status });
  }

  private createLocalPairingAuthorizer(): LocalTrustDeviceAuthorizer {
    return new LocalTrustDeviceAuthorizer({
      getTrustedDevice: peerId => locallyPairedRecord(this.core?.getTrustedDevice(peerId)),
    });
  }

  private tryLoadStoredIdentity(): RawSeedDeviceIdentity | undefined {
    const serialized = getLocalAuthStore().get(DEVICE_IDENTITY_SECRET_REF);
    if (serialized === undefined) return undefined;
    const stored: unknown = JSON.parse(serialized);
    if (!isStoredDesktopDeviceIdentity(stored)) throw new TypeError('invalid_device_identity');
    return {
      peerId: stored.peerId,
      publicKeyMultibase: stored.publicKeyMultibase,
      privateKeyRef: 'libp2p-raw-seed',
      privateKeyRawSeedBase64Url: stored.privateKeyRawSeedBase64Url,
      createdAt: stored.createdAt,
      deviceName: this.desktopName(stored.deviceName),
      platform: 'desktop',
    };
  }

  private desktopName(storedName?: string): string {
    const appName = app.getName?.() ?? app.name;
    if (storedName && storedName !== appName) return storedName;
    const platform = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'Mac' : 'Linux';
    return `${appName} · ${platform}`;
  }

  private async createIdentity(): Promise<RawSeedDeviceIdentity> {
    return createDeviceIdentity('desktop', this.desktopName());
  }

  private saveIdentity(identity: RawSeedDeviceIdentity): void {
    const record: StoredDesktopDeviceIdentity = {
      peerId: identity.peerId,
      publicKeyMultibase: identity.publicKeyMultibase,
      privateKeyRawSeedBase64Url: identity.privateKeyRawSeedBase64Url,
      deviceName: identity.deviceName,
      platform: 'desktop',
      createdAt: identity.createdAt,
    };
    getLocalAuthStore().set(DEVICE_IDENTITY_SECRET_REF, JSON.stringify(record));
  }

  private async buildCapabilities(): Promise<DeviceCapabilities> {
    try {
      return await this.runtimeOptions.buildCapabilities?.() ?? emptyCapabilities;
    } catch (error) {
      logger.warn('DeviceNetworkService failed to collect wiki capabilities', { error });
    }
    return emptyCapabilities;
  }
}

export function validateCloudConfiguration(config: { cloudUrl: string; accessToken: string }): { cloudUrl: string; accessToken: string } {
  const cloudUrlInput = config.cloudUrl.trim();
  const accessToken = config.accessToken.trim();
  if (cloudUrlInput.length === 0 || cloudUrlInput.length > 2048) throw new Error('invalid_cloud_url');
  if (accessToken.length === 0 || accessToken.length > 16_384) throw new Error('invalid_cloud_access_token');
  let parsed: URL;
  try {
    parsed = new URL(cloudUrlInput);
  } catch {
    throw new Error('invalid_cloud_url');
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('cloud_url_requires_https');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== '' && parsed.pathname !== '/')) {
    throw new Error('invalid_cloud_url');
  }
  return { cloudUrl: parsed.origin, accessToken };
}

export function locallyPairedRecord(record: TrustedDeviceRecord | undefined): TrustedDeviceRecord | undefined {
  return record?.trustMode === 'local-pairing' ? record : undefined;
}

export function cloudDeviceReachability(
  device: Pick<CloudDeviceRecord, 'lastSeen' | 'multiaddrs' | 'relayReservations'>,
  now: number,
): Device['reachability'] {
  const fresh = device.lastSeen >= now - CLOUD_DEVICE_FRESHNESS_MS;
  if (!fresh) return { state: 'offline', paths: [] };
  const hasDirectAddress = device.multiaddrs.some(address => !address.includes('/p2p-circuit'));
  const hasRelayAddress = device.relayReservations.length > 0 ||
    device.multiaddrs.some(address => address.includes('/p2p-circuit'));
  const paths: Device['reachability']['paths'] = [
    ...(hasDirectAddress ? ['direct' as const] : []),
    ...(hasRelayAddress ? ['relay' as const] : []),
  ];
  return paths.length > 0 ? { state: 'online', paths } : { state: 'offline', paths: [] };
}

function isUnspecifiedOrLoopback(host: string): boolean {
  const normalized = host.toLowerCase();
  return normalized === '0.0.0.0' || normalized === '::' || normalized === '::1' ||
    normalized === 'localhost' || normalized.startsWith('127.');
}

/** True only for an address another device can actually dial directly. */
export function hasValidDirectDeviceAddress(addresses: readonly string[]): boolean {
  return addresses.some((address) => {
    if (address.includes('/p2p-circuit')) return false;
    const parts = address.split('/');
    const protocolIndex = parts.findIndex(part => part === 'ip4' || part === 'ip6' || part === 'dns' || part === 'dns4' || part === 'dns6');
    if (protocolIndex < 0) return false;
    const host = parts[protocolIndex + 1];
    return typeof host === 'string' && host.length > 0 && !isUnspecifiedOrLoopback(host);
  });
}

/** Pairing QR codes contain only dialable WebSocket addresses bound to this identity. */
export function pairingInviteMultiaddrs(addresses: readonly string[], peerId: string): string[] {
  const suffix = `/p2p/${peerId}`;
  const result = addresses
    .filter(address => (address.includes('/ws') || address.includes('/wss')) && hasValidDirectDeviceAddress([address]))
    .map(address => address.includes('/p2p/') ? address : `${address}${suffix}`)
    .filter(address => address.endsWith(suffix));
  const unique = [...new Set(result)];
  if (unique.length === 0) throw new Error('no_dialable_websocket_address');
  return unique;
}

/**
 * Builds the exact identity-bound payload displayed by the Desktop QR producer.
 * Keeping address selection and signing in one seam prevents UI callers and tests
 * from accidentally constructing a weaker, unsigned pairing payload.
 */
export async function createDesktopSignedPairingInvitePayload(
  identity: LocalDeviceIdentity,
  addresses: readonly string[],
  options: { now?: number; ttlMs?: number } = {},
): Promise<string> {
  const multiaddrs = pairingInviteMultiaddrs(addresses, identity.peerId);
  const invite = await createSignedDevicePairingInvite({
    identity,
    multiaddrs,
    ...options,
  });
  return encodeDevicePairingInvite(invite);
}

export function classifyCloudConnectionError(error: unknown): 'offline' | 'error' {
  if (error instanceof Error && /^(4\d\d)\b/.test(error.message)) return 'error';
  return 'offline';
}
