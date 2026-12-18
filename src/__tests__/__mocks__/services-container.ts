import type { IExternalAPIService } from '@/services/externalAPI/interface';
import { AgentBrowserService } from '@services/agentBrowser';
import { AgentDefinitionService } from '@services/agentDefinition';
import { AgentInstanceService } from '@services/agentInstance';
import { container } from '@services/container';
import type { IContextService } from '@services/context/interface';
import { DatabaseService } from '@services/database';
import type { DeviceCloudConnectionStatus, IDeviceNetworkService } from '@services/deviceNetwork/interface';
import { createInitialDeviceCloudConnectionStatus } from '@services/deviceNetwork/interface';
import { ExternalAPIService } from '@services/externalAPI';
import type { IGitService, IGitStateChange, IGitSyncProgressEvent } from '@services/git/interface';
import type { INativeService } from '@services/native/interface';
import { defaultPreferences } from '@services/preferences/defaultPreferences';
import type { IPreferenceService } from '@services/preferences/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import { SupportedStorageServices } from '@services/types';
import type { IWikiService } from '@services/wiki/interface';
import { WikiEmbeddingService } from '@services/wikiEmbedding';
import type { IWindowService } from '@services/windows/interface';
import type { IWorkspace, IWorkspaceService } from '@services/workspaces/interface';
import { wikiWorkspaceDefaultValues } from '@services/workspaces/interface';
import type { IWorkspaceViewService } from '@services/workspacesView/interface';
import type { Device, ModelAssignments, PairingSession, PendingSettings, PortableLlmStreamPart, ProviderAccountConfig } from 'memeloop';
import { BehaviorSubject } from 'rxjs';
import { vi } from 'vitest';

// Mock bindServiceAndProxy to be an empty function
// This allows us to control service bindings in tests instead of using production bindings (while currently it is not called because it is called in `main.ts` and it is not executed during test.)
vi.mock('@services/libs/bindServiceAndProxy', () => ({
  bindServiceAndProxy: vi.fn(),
}));

export const serviceInstances: {
  workspace: Partial<IWorkspaceService>;
  workspaceView: Partial<IWorkspaceViewService>;
  window: Partial<IWindowService>;
  native: Partial<INativeService>;
  wiki: Partial<IWikiService>;
  git: Partial<IGitService>;
  auth: Record<string, unknown>;
  context: Partial<IContextService>;
  preference: Partial<IPreferenceService>;
  externalAPI: Partial<IExternalAPIService>;
  deviceNetwork: Partial<IDeviceNetworkService>;
} = {
  workspace: {
    countWorkspaces: vi.fn().mockResolvedValue(5),
    openWorkspaceTiddler: vi.fn().mockResolvedValue(undefined),
    // typed mocks for common methods tests will override; default returns shared fixtures
    getWorkspacesAsList: vi.fn(async () => defaultWorkspaces),
    exists: vi.fn(async (_id: string) => true),
    get: vi.fn(async (id: string) => defaultWorkspaces.find(w => w.id === id) || defaultWorkspaces[0]),
    // agent-instance functionality is provided under `agentInstance` key
  },
  workspaceView: {
    // provide a properly-typed implementation wrapped by vi.fn
    setActiveWorkspaceView: vi.fn().mockResolvedValue(undefined),
  },
  window: {
    open: vi.fn().mockResolvedValue(undefined),
  },
  native: {
    log: vi.fn().mockResolvedValue(undefined),
    pickDirectory: vi.fn().mockResolvedValue(['/test/selected/path']),
  },
  wiki: {
    // generic wikiOperationInServer mock: keep simple, allow test-specific overrides
    wikiOperationInServer: vi.fn().mockResolvedValue([]) as IWikiService['wikiOperationInServer'],
  },
  git: {
    gitStateChange$: new BehaviorSubject<IGitStateChange | undefined>(undefined),
    gitSyncProgress$: new BehaviorSubject<IGitSyncProgressEvent | undefined>(undefined),
    initialize: vi.fn().mockResolvedValue(undefined),
    clone: vi.fn().mockResolvedValue(undefined),
    commitAndSync: vi.fn().mockResolvedValue(false),
    forcePull: vi.fn().mockResolvedValue(false),
    getModifiedFileList: vi.fn().mockResolvedValue([]),
    getWorkspacesRemote: vi.fn().mockResolvedValue(undefined),
    initWikiGit: vi.fn().mockResolvedValue(undefined),
    initScopedWikiGit: vi.fn().mockResolvedValue(undefined),
    syncOrForcePull: vi.fn().mockResolvedValue(false),
    callGitOp: vi.fn().mockResolvedValue(undefined),
    getGitLog: vi.fn().mockResolvedValue({ entries: [], currentBranch: 'main', totalCount: 0 }),
    getCommitFiles: vi.fn().mockResolvedValue([]),
    getUnpushedCommitHashes: vi.fn().mockResolvedValue(new Set()),
    checkoutCommit: vi.fn().mockResolvedValue(undefined),
    revertCommit: vi.fn().mockResolvedValue(undefined),
    amendCommitMessage: vi.fn().mockResolvedValue(undefined),
    undoCommit: vi.fn().mockResolvedValue(undefined),
    undoCommits: vi.fn().mockResolvedValue(undefined),
    discardFileChanges: vi.fn().mockResolvedValue(undefined),
    addToGitignore: vi.fn().mockResolvedValue(undefined),
    isAIGenerateBackupTitleEnabled: vi.fn().mockResolvedValue(false),
    notifyFileChange: vi.fn(),
  },
  auth: {
    get: vi.fn().mockResolvedValue(undefined),
    set: vi.fn().mockResolvedValue(undefined),
    getStorageServiceUserInfo: vi.fn().mockResolvedValue(undefined),
    getUserInfos: vi.fn().mockResolvedValue({ userName: '' }),
    setUserInfos: vi.fn(),
  },
  context: {
    get: vi.fn().mockResolvedValue(undefined),
  },
  preference: (() => {
    const store: Record<string, unknown> = {};
    return {
      get: vi.fn(async (key: string) => store[key]),
      getPreferences: vi.fn(() => ({ ...defaultPreferences, ...store })),
      set: vi.fn(async (key: string, value: unknown) => {
        store[key] = value;
      }),
      resetWithConfirm: vi.fn(async () => undefined),
    } as Partial<IPreferenceService>;
  })(),
  deviceNetwork: {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    getLocalDevice: vi.fn().mockResolvedValue(undefined),
    getLocalIdentity: vi.fn().mockResolvedValue({
      peerId: 'test-peer-id',
      publicKeyMultibase: 'test-public-key',
      deviceName: 'Test Device',
      platform: 'desktop',
      createdAt: Date.now(),
    }),
    listDevices: vi.fn().mockResolvedValue([]),
    listPairingSessions: vi.fn().mockResolvedValue([]),
    listSharedModelAccounts: vi.fn().mockResolvedValue([]),
    listModelSharingPeers: vi.fn().mockResolvedValue([]),
    setModelSharing: vi.fn().mockResolvedValue(undefined),
    createPairingInvite: vi.fn().mockResolvedValue('{}'),
    listSshTargets: vi.fn().mockResolvedValue([]),
    pairViaSsh: vi.fn().mockResolvedValue('123456'),
    requestPairingFromInvite: vi.fn().mockResolvedValue(undefined),
    requestLocalPairing: vi.fn().mockResolvedValue(undefined),
    acceptPairing: vi.fn().mockResolvedValue(undefined),
    rejectPairing: vi.fn().mockResolvedValue(undefined),
    removeTrustedDevice: vi.fn().mockResolvedValue(undefined),
    configureCloud: vi.fn().mockResolvedValue(undefined),
    clearCloudConfiguration: vi.fn().mockResolvedValue(undefined),
    getCloudConnectionStatus: vi.fn().mockResolvedValue(createInitialDeviceCloudConnectionStatus()),
    syncCloudDevices: vi.fn().mockResolvedValue([]),
    sendRpc: vi.fn().mockResolvedValue(undefined),
    abortOperation: vi.fn().mockResolvedValue(undefined),
    finishOperation: vi.fn().mockResolvedValue(undefined),
    syncWithDevice: vi.fn().mockResolvedValue(undefined),
    cloudStatus$: new BehaviorSubject<DeviceCloudConnectionStatus>(createInitialDeviceCloudConnectionStatus()),
    devices$: new BehaviorSubject<Device[]>([]),
    syncReports$: new BehaviorSubject<Record<string, import('@services/deviceNetwork/interface').DeviceSyncReport>>({}),
    pendingSettings$: new BehaviorSubject<PendingSettings[]>([]),
    dismissSettings: vi.fn().mockResolvedValue(undefined),
    pairingSessions$: new BehaviorSubject<PairingSession[]>([]),
  },
  externalAPI: {
    getAIConfig: vi.fn(async () => ({ default: { modelId: 'test-model', providerId: 'test-provider' } })),
    getProviderAccounts: vi.fn(async () => []),
    getProviderApiKey: vi.fn(async () => ''),
    setProviderApiKey: vi.fn(async () => undefined),
    generatePortableLlm: vi.fn(async function*(): AsyncGenerator<PortableLlmStreamPart, void, unknown> {
      yield { type: 'text-delta', id: 'test-text', text: 'ok' };
      yield { type: 'finish', finishReason: 'stop' };
    }),
    cancelAIRequest: vi.fn(async () => undefined),
    setProviderAccount: vi.fn(async () => undefined),
    deleteProviderAccount: vi.fn(async () => undefined),
    updateDefaultAIConfig: vi.fn(async () => undefined),
    deleteFieldFromDefaultAIConfig: vi.fn(async () => undefined),
    isAIAvailable: vi.fn(async () => false),
    getAPILogs: vi.fn(async () => []),
    defaultConfig$: new BehaviorSubject<ModelAssignments>({}),
    providerAccounts$: new BehaviorSubject<ProviderAccountConfig[]>([]),
  },
};

// Bind the shared mocks into container so real services resolved from container.get()
// will receive these mocks during tests.
container.bind(serviceIdentifier.Workspace).toConstantValue(serviceInstances.workspace);
container.bind(serviceIdentifier.WorkspaceView).toConstantValue(serviceInstances.workspaceView);
container.bind(serviceIdentifier.Window).toConstantValue(serviceInstances.window);
container.bind(serviceIdentifier.NativeService).toConstantValue(serviceInstances.native);
container.bind(serviceIdentifier.Wiki).toConstantValue(serviceInstances.wiki);
container.bind(serviceIdentifier.Git).toConstantValue(serviceInstances.git);
container.bind(serviceIdentifier.ExternalAPI).to(ExternalAPIService).inSingletonScope();
container.bind(serviceIdentifier.Preference).toConstantValue(serviceInstances.preference);
container.bind(serviceIdentifier.Context).toConstantValue(serviceInstances.context);
container.bind(serviceIdentifier.Authentication).toConstantValue(serviceInstances.auth);
container.bind(serviceIdentifier.AgentDefinition).to(AgentDefinitionService).inSingletonScope();
container.bind(serviceIdentifier.AgentBrowser).to(AgentBrowserService).inSingletonScope();
// Bind real DatabaseService instead of mock
container.bind(serviceIdentifier.Database).to(DatabaseService).inSingletonScope();
container.bind(serviceIdentifier.DeviceNetwork).toConstantValue(serviceInstances.deviceNetwork);
container.bind(serviceIdentifier.AgentInstance).to(AgentInstanceService).inSingletonScope();
container.bind(serviceIdentifier.WikiEmbedding).to(WikiEmbeddingService).inSingletonScope();

// Shared workspace fixtures used by many tests
const defaultWorkspaces: IWorkspace[] = [
  {
    id: 'test-wiki-1',
    name: 'Test Wiki 1',
    wikiFolderLocation: '/path/to/test-wiki-1',
    homeUrl: 'http://localhost:5212/',
    port: 5212,
    isSubWiki: false,
    tagNames: [],
    lastUrl: null,
    active: true,
    hibernated: false,
    order: 0,
    enableHTTPAPI: false,
    gitUrl: null,
    readOnlyMode: false,
    storageService: SupportedStorageServices.local,
    syncOnInterval: false,
    syncOnStartup: false,
    tokenAuth: false,
    transparentBackground: false,
    userName: '',
    picturePath: null,
    disableNotifications: wikiWorkspaceDefaultValues.disableNotifications,
    backupOnInterval: wikiWorkspaceDefaultValues.backupOnInterval,
    disableAudio: wikiWorkspaceDefaultValues.disableAudio,
    excludedPlugins: wikiWorkspaceDefaultValues.excludedPlugins,
    enableFileSystemWatch: wikiWorkspaceDefaultValues.enableFileSystemWatch,
    hibernateWhenUnused: wikiWorkspaceDefaultValues.hibernateWhenUnused,
    useTidgiConfigSync: true,
  },
  {
    id: 'test-wiki-2',
    name: 'Test Wiki 2',
    wikiFolderLocation: '/path/to/test-wiki-2',
    homeUrl: 'http://localhost:5213/',
    port: 5213,
    isSubWiki: false,
    tagNames: [],
    lastUrl: null,
    active: true,
    hibernated: false,
    order: 1,
    enableHTTPAPI: false,
    gitUrl: null,
    readOnlyMode: false,
    storageService: SupportedStorageServices.local,
    syncOnInterval: false,
    syncOnStartup: false,
    tokenAuth: false,
    transparentBackground: false,
    userName: '',
    picturePath: null,
    disableNotifications: wikiWorkspaceDefaultValues.disableNotifications,
    backupOnInterval: wikiWorkspaceDefaultValues.backupOnInterval,
    disableAudio: wikiWorkspaceDefaultValues.disableAudio,
    excludedPlugins: wikiWorkspaceDefaultValues.excludedPlugins,
    enableFileSystemWatch: wikiWorkspaceDefaultValues.enableFileSystemWatch,
    hibernateWhenUnused: wikiWorkspaceDefaultValues.hibernateWhenUnused,
    useTidgiConfigSync: true,
  },
];
