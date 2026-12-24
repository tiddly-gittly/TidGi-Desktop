import { DeviceNetworkChannel } from '@/constants/channels';
import type { IWorkspaceService } from '@services/workspaces/interface';
import { ProxyPropertyType } from 'electron-ipc-cat/common';
import type {
  CloudDeviceRecord,
  Device,
  DeviceCapabilities,
  DeviceConnectionGrant,
  DeviceNetworkService as CoreDeviceNetworkService,
  DeviceRpcHandler,
  FullAgentStorage,
  MemeLoopDuplexStream,
  MemeLoopProtocol,
  PairingSession,
  PublicDeviceIdentity,
  SyncResult,
  TrustedDeviceRecord,
} from 'memeloop';
import type { PendingSettings, SettingsOffer } from 'memeloop';
import type { createDeviceModelStreamHandler, DeviceCloudConnectionSnapshot, SharedModelAccount } from 'memeloop/device-network';
import type { BehaviorSubject } from 'rxjs';
import type { DeviceNetworkListenPorts } from './listenPorts';

/**
 * Non-secret Cloud display/configuration metadata. The token and device
 * identity live exclusively in the local auth file, never in settings.
 */
export interface HostDeviceNetworkPersistedCloudConfiguration {
  cloudUrl: string;
}

/**
 * Device-network state shares the application's authoritative settings snapshot.
 * Keeping it under one top-level key prevents electron-settings writes from being
 * overwritten when DatabaseService flushes its in-memory settings object.
 */
export interface DeviceNetworkPersistedSettings {
  deviceNames?: Record<string, DeviceName>;
  mobileProfiles?: Record<string, MobileProfile>;
  syncReports?: Record<string, DeviceSyncReport>;
  /** Local OpenSSH aliases, independent of synchronized device names. */
  sshTargets?: Record<string, string>;
  listenPortsV1?: DeviceNetworkListenPorts;
  /** Generation metadata for the durable, all-or-nothing Cloud trust snapshot. */
  cloudTrustSnapshotV1?: {
    epoch: string;
    generation: number;
  };
  cloudConfigurationV1?: HostDeviceNetworkPersistedCloudConfiguration;
  trustedDevicesV1?: TrustedDeviceRecord[];
  modelSharingV1?: { ownerPeerId: string; peers: string[] };
}

export interface DeviceName {
  name: string;
  updatedAt: number;
  groupId?: string;
}

export interface MobileProfile {
  app: string;
  fingerprint: string | null;
}

export interface DirectoryDevice extends Device {
  groupId?: string;
  app?: string;
}

export interface WikiGitCandidate {
  id: string;
  name: string;
}

export interface DeviceSyncReport {
  automatic?: boolean;
  lastAutomaticAt?: number;
  attemptedAt?: number;
  result?: SyncResult;
  error?: string;
  running?: boolean;
}

/** Host-only runtime injection points for Core's device-network service. */
export interface HostDeviceNetworkRuntimeOptions {
  getWikiGitWorkspace?: IWorkspaceService['get'];
  listWikiGitCandidates?: () => Promise<WikiGitCandidate[]>;
  buildCapabilities?: () => Promise<DeviceCapabilities>;
  rpcHandler?: DeviceRpcHandler;
  syncStorage?: FullAgentStorage;
  modelSource?: Pick<Parameters<typeof createDeviceModelStreamHandler>[0], 'listAccounts' | 'resolveLocal' | 'conversation'>;
}

/** Core Cloud snapshot plus Desktop-only display metadata. */
export type DeviceCloudConnectionStatus = DeviceCloudConnectionSnapshot & {
  readonly cloudUrl?: string;
  readonly lastConnectedAt?: number;
};

/** Initial Core-shaped snapshot used before the Cloud coordinator starts. */
export function createInitialDeviceCloudConnectionStatus(): DeviceCloudConnectionStatus {
  return {
    status: 'not-configured',
    generation: 0,
    components: {
      authorizer: 'not-run',
      registration: 'not-run',
      relay: 'not-run',
      heartbeat: 'not-run',
      directory: 'not-run',
    },
  };
}

export interface DesktopDeviceSyncOptions {
  presentedGrant?: DeviceConnectionGrant;
  conversationIds?: string[];
  signal?: AbortSignal;
  /** Serializable renderer-to-main cancellation handle. */
  operationId?: string;
}

export interface DesktopDeviceConnectionOptions {
  presentedGrant?: DeviceConnectionGrant;
  signal?: AbortSignal;
  /** Serializable renderer-to-main cancellation handle. */
  operationId?: string;
}

export interface IDeviceNetworkService extends Omit<CoreDeviceNetworkService, 'openStream' | 'sendRpc' | 'syncWithDevice'> {
  openStream(peerId: string, protocol: MemeLoopProtocol, options?: DesktopDeviceConnectionOptions): Promise<MemeLoopDuplexStream>;
  sendRpc<T>(peerId: string, method: string, parameters: unknown, options?: DesktopDeviceConnectionOptions): Promise<T>;
  syncWithDevice(peerId: string, options?: DesktopDeviceSyncOptions): Promise<SyncResult>;
  abortOperation(operationId: string): Promise<void>;
  finishOperation(operationId: string): Promise<void>;
  getLocalIdentity(): Promise<PublicDeviceIdentity>;
  /** Main-process only: the executor must use an existing local pairing for tool callbacks. */
  getTrustedDevice(peerId: string): TrustedDeviceRecord | undefined;
  listSharedModelAccounts(): Promise<SharedModelAccount[]>;
  listModelSharingPeers(): Promise<string[]>;
  setModelSharing(peerId: string, enabled: boolean): Promise<void>;
  /** Explicit read access to committed history, scoped to this device-network session. */
  setWikiGitSharing(peerId: string, workspaceId: string, enabled: boolean): Promise<void>;
  listWikiGitSharing(peerId: string): Promise<string[]>;
  listWikiGitCandidates(): Promise<WikiGitCandidate[]>;
  authorizeAgentRpc(request: Pick<Parameters<DeviceRpcHandler>[0], 'remotePeerId' | 'presentedGrant'>): Promise<boolean>;
  getCloudConnectionStatus(): Promise<DeviceCloudConnectionStatus>;
  createPairingInvite(): Promise<string>;
  listSshTargets(): Promise<string[]>;
  pairViaSsh(target: string): Promise<string>;
  getSshTarget(peerId: string): Promise<string | undefined>;
  setSshTarget(peerId: string, target: string | undefined): Promise<void>;
  renameDevice(peerId: string, name: string): Promise<void>;
  groupDevice(peerId: string, targetPeerId: string | null): Promise<void>;
  setAutomaticSync(peerId: string, enabled: boolean): Promise<void>;
  syncReports$: BehaviorSubject<Record<string, DeviceSyncReport>>;
  pendingSettings$: BehaviorSubject<PendingSettings[]>;
  dismissSettings(peerId: string, kind: SettingsOffer['kind']): Promise<void>;
  requestPairingFromInvite(serialized: string): Promise<PairingSession>;
  clearCloudConfiguration(): Promise<void>;
  configureCloud(config: { cloudUrl: string; accessToken: string }): Promise<void>;
  configureRuntime(options: HostDeviceNetworkRuntimeOptions): void;
  cloudStatus$: BehaviorSubject<DeviceCloudConnectionStatus>;
  devices$: BehaviorSubject<Device[]>;
  pairingSessions$: BehaviorSubject<PairingSession[]>;
}

export const DeviceNetworkServiceIPCDescriptor = {
  channel: DeviceNetworkChannel.name,
  properties: {
    start: ProxyPropertyType.Function,
    stop: ProxyPropertyType.Function,
    getLocalDevice: ProxyPropertyType.Function,
    listSharedModelAccounts: ProxyPropertyType.Function,
    listModelSharingPeers: ProxyPropertyType.Function,
    setModelSharing: ProxyPropertyType.Function,
    setWikiGitSharing: ProxyPropertyType.Function,
    listWikiGitSharing: ProxyPropertyType.Function,
    listWikiGitCandidates: ProxyPropertyType.Function,
    getLocalIdentity: ProxyPropertyType.Function,
    getCloudConnectionStatus: ProxyPropertyType.Function,
    createPairingInvite: ProxyPropertyType.Function,
    listSshTargets: ProxyPropertyType.Function,
    pairViaSsh: ProxyPropertyType.Function,
    getSshTarget: ProxyPropertyType.Function,
    setSshTarget: ProxyPropertyType.Function,
    renameDevice: ProxyPropertyType.Function,
    groupDevice: ProxyPropertyType.Function,
    setAutomaticSync: ProxyPropertyType.Function,
    syncReports$: ProxyPropertyType.Value$,
    pendingSettings$: ProxyPropertyType.Value$,
    dismissSettings: ProxyPropertyType.Function,
    requestPairingFromInvite: ProxyPropertyType.Function,
    clearCloudConfiguration: ProxyPropertyType.Function,
    listDevices: ProxyPropertyType.Function,
    listPairingSessions: ProxyPropertyType.Function,
    requestLocalPairing: ProxyPropertyType.Function,
    acceptPairing: ProxyPropertyType.Function,
    rejectPairing: ProxyPropertyType.Function,
    removeTrustedDevice: ProxyPropertyType.Function,
    configureCloud: ProxyPropertyType.Function,
    syncCloudDevices: ProxyPropertyType.Function,
    sendRpc: ProxyPropertyType.Function,
    syncWithDevice: ProxyPropertyType.Function,
    abortOperation: ProxyPropertyType.Function,
    finishOperation: ProxyPropertyType.Function,
    cloudStatus$: ProxyPropertyType.Value$,
    devices$: ProxyPropertyType.Value$,
    pairingSessions$: ProxyPropertyType.Value$,
  },
};

export type { CloudDeviceRecord, Device, PairingSession, SyncResult };
