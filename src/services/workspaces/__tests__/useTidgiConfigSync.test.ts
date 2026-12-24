import { macFolderAccess } from '@services/libs/macFolderAccess';
import { SupportedStorageServices } from '@services/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Workspace } from '../index';
import { isWikiWorkspace, type IWikiWorkspace, type IWorkspace, wikiWorkspaceDefaultValues } from '../interface';
import { syncableConfigFields } from '../syncableConfig';
import { WorkspaceType } from '../workspaceType';

// Mock registerMenu to avoid side effects
vi.mock('../registerMenu', () => ({
  registerMenu: vi.fn(),
}));

// Mock tidgi config utilities
const mockWriteTidgiConfig = vi.fn();
const mockReadTidgiConfig = vi.fn();
const mockReadTidgiConfigSync = vi.fn();
const mockExtractSyncableConfig = vi.fn();
const mockMergeWithSyncedConfig = vi.fn();

vi.mock('../../database/configSetting', () => ({
  writeTidgiConfig: (...args: unknown[]) => mockWriteTidgiConfig(...args) as Promise<void>,
  readTidgiConfig: (...args: unknown[]) => mockReadTidgiConfig(...args) as Promise<Record<string, unknown> | undefined>,
  readTidgiConfigSync: (...args: unknown[]) => mockReadTidgiConfigSync(...args) as Record<string, unknown> | undefined,
  extractSyncableConfig: (...args: unknown[]) => mockExtractSyncableConfig(...args) as Record<string, unknown>,
  mergeWithSyncedConfig: (...args: unknown[]) => mockMergeWithSyncedConfig(...args) as Record<string, unknown>,
  getTidgiConfigPath: (wikiFolderLocation: string) => `${wikiFolderLocation}/tidgi.config.json`,
  hasTidgiConfig: vi.fn(),
  initTidgiConfigLogger: vi.fn(),
  TIDGI_CONFIG_FILE: 'tidgi.config.json',
  TIDGI_CONFIG_VERSION: 1,
}));

// Mock container to control database service and avoid missing bindings
const mockGetSetting = vi.fn();
const mockSetSetting = vi.fn();
const mockImmediatelyStoreSettingsToFile = vi.fn();

vi.mock('@services/container', async () => {
  const actual = await vi.importActual<typeof import('@services/container')>('@services/container');
  return Object.assign({}, actual, {
    container: Object.assign(Object.create(Object.getPrototypeOf(actual.container)), actual.container, {
      get: vi.fn((identifier: symbol) => {
        const description = identifier.toString();
        if (description.includes('Database')) {
          return {
            getSetting: mockGetSetting,
            setSetting: mockSetSetting,
            immediatelyStoreSettingsToFile: mockImmediatelyStoreSettingsToFile,
          };
        }
        if (description.includes('MenuService')) {
          return {
            buildMenu: vi.fn().mockResolvedValue(undefined),
            insertMenu: vi.fn().mockResolvedValue(undefined),
          };
        }
        if (description.includes('Authentication')) {
          return {
            generateOneTimeAdminAuthTokenForWorkspaceSync: vi.fn().mockReturnValue('mock-token'),
          };
        }
        if (description.includes('WorkspaceView')) {
          return {
            setActiveWorkspaceView: vi.fn().mockResolvedValue(undefined),
          };
        }
        if (description.includes('Analytics')) {
          return {
            track: vi.fn().mockResolvedValue(undefined),
            identify: vi.fn().mockResolvedValue(undefined),
          };
        }
        // eslint-disable-next-line @typescript-eslint/no-unsafe-return
        return actual.container.get(identifier);
      }),
    }),
  });
});

function createWorkspace(overrides: Partial<IWikiWorkspace>): IWikiWorkspace {
  const id = overrides.id ?? 'workspace-1';
  return {
    ...wikiWorkspaceDefaultValues,
    id,
    name: 'Workspace 1',
    wikiFolderLocation: '/tmp/workspace-1',
    isSubWiki: false,
    mainWikiID: null,
    pageType: null,
    picturePath: null,
    homeUrl: `tidgi://${id}`,
    gitUrl: null,
    storageService: SupportedStorageServices.local,
    tagNames: [],
    userName: 'tester',
    ...overrides,
  };
}

class TestableWorkspace extends Workspace {
  constructor(workspace?: IWikiWorkspace) {
    super();
    if (workspace !== undefined) {
      this.workspaces = { [workspace.id]: workspace };
    }
  }

  public sanitizeWorkspaceForTest(workspace: IWorkspace): IWorkspace {
    return this.sanitizeWorkspace(workspace);
  }
}

function createWorkspaceService(workspace: IWikiWorkspace): Workspace {
  return new TestableWorkspace(workspace);
}

describe('Workspace useTidgiConfigSync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSetting.mockReturnValue({});
    mockReadTidgiConfig.mockResolvedValue(undefined);
    mockReadTidgiConfigSync.mockReturnValue(undefined);
    mockWriteTidgiConfig.mockResolvedValue(undefined);
    mockExtractSyncableConfig.mockImplementation((workspace: IWikiWorkspace) => ({
      id: workspace.id,
      name: workspace.name,
      readOnlyMode: workspace.readOnlyMode,
      enableFileSystemWatch: workspace.enableFileSystemWatch,
    }));
    mockMergeWithSyncedConfig.mockImplementation((local: IWikiWorkspace, synced: Partial<IWikiWorkspace> | undefined) => {
      const merged = { ...local };
      if (synced !== undefined) {
        for (const field of syncableConfigFields) {
          if (field in synced) Object.assign(merged, { [field]: synced[field] });
        }
      }
      return merged;
    });
  });

  describe('create', () => {
    it('reuses a portable identity when importing on a second device', async () => {
      mockReadTidgiConfig.mockResolvedValue({ id: 'Shared-Wiki', name: 'Shared Wiki' });
      const service = new Workspace();
      const workspace = await service.create({
        ...createWorkspace({}),
        name: 'Local name',
        wikiFolderLocation: '/tmp/imported',
        workspaceType: WorkspaceType.folder,
      });
      expect(workspace).toMatchObject({ id: 'Shared-Wiki', homeUrl: 'tidgi://Shared-Wiki', name: 'Shared Wiki' });
      expect(mockWriteTidgiConfig).toHaveBeenCalledWith('/tmp/imported', expect.objectContaining({ id: 'Shared-Wiki' }));
    });
    it('generates unique lowercase host-safe IDs with the canonical length', async () => {
      const service = new Workspace();
      mockGetSetting.mockReturnValue({});

      const createConfig = (wikiFolderLocation: string) => ({
        name: 'Test Wiki',
        wikiFolderLocation,
        isSubWiki: false,
        mainWikiID: null,
        tagNames: [],
        port: 5212,
        storageService: SupportedStorageServices.local,
        workspaceType: WorkspaceType.folder,
        readOnlyMode: false,
        tokenAuth: false,
        enableFileSystemWatch: false,
        gitUrl: null,
      });

      const firstWorkspace = await service.create(createConfig('/tmp/test-wiki-1'));
      const secondWorkspace = await service.create(createConfig('/tmp/test-wiki-2'));

      if (!isWikiWorkspace(firstWorkspace) || !isWikiWorkspace(secondWorkspace)) {
        throw new Error('Creating folder wikis must return wiki workspaces');
      }

      expect(firstWorkspace.id).toMatch(/^[a-z0-9_-]{21}$/);
      expect(secondWorkspace.id).toMatch(/^[a-z0-9_-]{21}$/);
      expect(firstWorkspace.id).not.toBe(secondWorkspace.id);
      expect(new URL(firstWorkspace.homeUrl).hostname).toBe(firstWorkspace.id);
      expect(new URL(secondWorkspace.homeUrl).hostname).toBe(secondWorkspace.id);
    });

    it('should set useTidgiConfigSync to true by default when creating workspace', async () => {
      const service = new Workspace();
      mockGetSetting.mockReturnValue({});

      const newWorkspace = await service.create({
        name: 'Test Wiki',
        wikiFolderLocation: '/tmp/test-wiki',
        isSubWiki: false,
        mainWikiID: null,
        tagNames: [],
        port: 5212,
        storageService: SupportedStorageServices.local,
        workspaceType: WorkspaceType.folder,
        readOnlyMode: false,
        tokenAuth: false,
        enableFileSystemWatch: false,
        gitUrl: null,
      });

      expect((newWorkspace as IWikiWorkspace).useTidgiConfigSync).toBe(true);
    });

    it('should set useTidgiConfigSync to false when useTidgiConfig is false', async () => {
      const service = new Workspace();
      mockGetSetting.mockReturnValue({});

      const newWorkspace = await service.create({
        name: 'Test Wiki',
        wikiFolderLocation: '/tmp/test-wiki',
        isSubWiki: false,
        mainWikiID: null,
        tagNames: [],
        port: 5212,
        storageService: SupportedStorageServices.local,
        workspaceType: WorkspaceType.folder,
        readOnlyMode: false,
        tokenAuth: false,
        enableFileSystemWatch: false,
        gitUrl: null,
        useTidgiConfig: false,
      });

      expect((newWorkspace as IWikiWorkspace).useTidgiConfigSync).toBe(false);
    });
  });

  describe('set', () => {
    it('writes the portable config and keeps settings.json self-contained when sync is enabled', async () => {
      const workspace = createWorkspace({ useTidgiConfigSync: true });
      const service = createWorkspaceService(workspace);

      await service.set(workspace.id, { ...workspace, name: 'Updated Name' });

      expect(mockWriteTidgiConfig).toHaveBeenCalledWith(workspace.wikiFolderLocation, expect.any(Object));
      expect(mockReadTidgiConfigSync).not.toHaveBeenCalled();
      const savedWorkspace = mockSetSetting.mock.calls[0][1][workspace.id] as IWikiWorkspace;
      expect(savedWorkspace).toMatchObject({
        name: 'Updated Name',
        readOnlyMode: workspace.readOnlyMode,
        useTidgiConfigSync: true,
      });
    });

    it('should NOT write tidgi.config.json and should keep syncable fields in settings.json when useTidgiConfigSync is false', async () => {
      const workspace = createWorkspace({ useTidgiConfigSync: false, readOnlyMode: true });
      const service = createWorkspaceService(workspace);

      mockReadTidgiConfigSync.mockReturnValue({ version: 1, name: 'Workspace 1' });

      await service.set(workspace.id, { ...workspace, name: 'Updated Name' });

      expect(mockWriteTidgiConfig).not.toHaveBeenCalled();
      // Verify settings.json receives the full workspace including syncable fields
      const setSettingCall = mockSetSetting.mock.calls[0];
      expect(setSettingCall[0]).toBe('workspaces');
      const savedWorkspace = setSettingCall[1][workspace.id] as IWikiWorkspace;
      expect(savedWorkspace.name).toBe('Updated Name');
      expect(savedWorkspace.readOnlyMode).toBe(true);
    });

    it('should NOT write tidgi.config.json even when syncable fields changed if useTidgiConfigSync is false', async () => {
      const workspace = createWorkspace({ useTidgiConfigSync: false });
      const service = createWorkspaceService(workspace);

      mockReadTidgiConfigSync.mockReturnValue(undefined);

      const updatedWorkspace = { ...workspace, readOnlyMode: true, name: 'Changed Name' };
      await service.set(workspace.id, updatedWorkspace);

      expect(mockWriteTidgiConfig).not.toHaveBeenCalled();
    });

    it('serializes concurrent partial updates so neither update is lost', async () => {
      const workspace = createWorkspace({
        useTidgiConfigSync: true,
        readOnlyMode: false,
        enableFileSystemWatch: false,
      });
      const service = createWorkspaceService(workspace);
      mockReadTidgiConfigSync.mockReturnValue({ version: 1, name: 'Workspace 1' });

      let finishFirstWrite: (() => void) | undefined;
      mockWriteTidgiConfig
        .mockImplementationOnce(() =>
          new Promise<void>((resolve) => {
            finishFirstWrite = resolve;
          })
        )
        .mockResolvedValue(undefined);

      const firstUpdate = service.update(workspace.id, { enableFileSystemWatch: true });
      const secondUpdate = service.update(workspace.id, { readOnlyMode: true });

      await vi.waitFor(() => {
        expect(mockWriteTidgiConfig).toHaveBeenCalledTimes(1);
      });
      expect(finishFirstWrite).toBeDefined();
      finishFirstWrite?.();
      await Promise.all([firstUpdate, secondUpdate]);

      await expect(service.get(workspace.id)).resolves.toMatchObject({
        enableFileSystemWatch: true,
        readOnlyMode: true,
      });
      expect(mockWriteTidgiConfig).toHaveBeenLastCalledWith(
        workspace.wikiFolderLocation,
        expect.objectContaining({
          enableFileSystemWatch: true,
          readOnlyMode: true,
        }),
      );
    });

    it('persists the cached workspace when a hibernation update is the first write under its ID', async () => {
      const workspace = createWorkspace({ hibernated: false });
      const service = createWorkspaceService(workspace);
      mockGetSetting.mockReturnValue({});

      await service.update(workspace.id, { hibernated: true });

      expect(mockSetSetting).toHaveBeenCalledWith('workspaces', {
        [workspace.id]: expect.objectContaining({ id: workspace.id, wikiFolderLocation: workspace.wikiFolderLocation, hibernated: true }),
      });
      expect(mockWriteTidgiConfig).not.toHaveBeenCalled();
    });

    it('merges runtime updates into the raw persisted shape without writing sanitized defaults', async () => {
      const workspace = createWorkspace({ hibernated: false, useTidgiConfigSync: true });
      const service = createWorkspaceService(workspace);
      const rawWorkspace = {
        id: workspace.id,
        wikiFolderLocation: workspace.wikiFolderLocation,
        futureField: 'preserve-me',
      };
      mockGetSetting.mockReturnValue({ [workspace.id]: rawWorkspace });

      await service.update(workspace.id, { hibernated: true });

      const persisted = mockSetSetting.mock.calls[0][1][workspace.id] as Record<string, unknown>;
      expect(persisted).toEqual({ ...rawWorkspace, hibernated: true });
      expect(persisted).not.toHaveProperty('name');
      expect(persisted).not.toHaveProperty('useTidgiConfigSync');
    });

    it.each([
      { hibernated: true },
      { lastUrl: 'tidgi://workspace-1/#:Index' },
      { groupId: 'retained-group' },
    ])('allows a local patch with pending portable fields without rewriting the portable file: %j', async (patch) => {
      const workspace = createWorkspace({ useTidgiConfigSync: true });
      Reflect.deleteProperty(workspace, 'name');
      Reflect.deleteProperty(workspace, 'tagNames');
      mockGetSetting.mockReturnValue({ [workspace.id]: workspace });
      const service = new Workspace();

      await expect(service.update(workspace.id, patch)).resolves.toBeUndefined();

      const saved = mockSetSetting.mock.calls[0][1][workspace.id] as IWikiWorkspace;
      expect(saved).toMatchObject(patch);
      expect(saved).not.toHaveProperty('name');
      expect(mockWriteTidgiConfig).not.toHaveBeenCalled();
    });

    it('still rejects portable edits with an empty name', async () => {
      const workspace = createWorkspace({ name: '', useTidgiConfigSync: true });
      const service = createWorkspaceService(workspace);
      await expect(service.update(workspace.id, { readOnlyMode: true }))
        .rejects.toThrow('workspace_invalid_canonical_fields');
      expect(mockSetSetting).not.toHaveBeenCalled();
      expect(mockWriteTidgiConfig).not.toHaveBeenCalled();
    });
  });

  describe('startup portable config hydration', () => {
    it('keeps shared directory wait metadata until the remaining caller finishes', async () => {
      const workspace = createWorkspace({});
      const service = createWorkspaceService(workspace);
      const controller = new AbortController();
      let finishFirst!: () => void;
      const needsAccess = vi.spyOn(macFolderAccess, 'folderNeedingAccess').mockReturnValue('/protected');
      const waitForAccess = vi.spyOn(macFolderAccess, 'waitForAccess')
        .mockImplementationOnce(async () => {
          await new Promise<void>(resolve => {
            finishFirst = resolve;
          });
        })
        .mockImplementationOnce(async (_folder, signal) => {
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              reject(signal.reason instanceof Error ? signal.reason : new Error('cancelled'));
            }, { once: true });
          });
        });
      const first = service.ensureWikiFolderAccess(workspace);
      const second = service.ensureWikiFolderAccess(workspace, controller.signal);
      const cancellation = expect(second).rejects.toThrow('cancelled');
      try {
        await vi.waitFor(() => {
          expect(waitForAccess).toHaveBeenCalledTimes(2);
        });
        controller.abort(new Error('cancelled'));
        await cancellation;
        await expect(service.getMetaData(workspace.id)).resolves.toMatchObject({ isWaitingForFolderAccess: true, didFailLoadErrorMessage: null });
        finishFirst();
        await first;
        await expect(service.getMetaData(workspace.id)).resolves.toMatchObject({ isWaitingForFolderAccess: false, didFailLoadErrorMessage: null });
      } finally {
        controller.abort(new Error('cancelled'));
        finishFirst?.();
        await Promise.all([first, cancellation]);
        needsAccess.mockRestore();
        waitForAccess.mockRestore();
      }
    });

    it.each(['update', 'remove'] as const)('continues the config queue when %s cancels a directory wait', async (mutation) => {
      const blocked = createWorkspace({ id: 'blocked', wikiFolderLocation: '/blocked/wiki' });
      const ready = createWorkspace({ id: 'ready', wikiFolderLocation: '/ready/wiki' });
      mockGetSetting.mockReturnValue({ blocked, ready });
      const service = new Workspace();
      const needsAccess = vi.spyOn(macFolderAccess, 'folderNeedingAccess')
        .mockImplementation(folder => folder === blocked.wikiFolderLocation ? '/blocked' : undefined);
      const waitForAccess = vi.spyOn(macFolderAccess, 'waitForAccess').mockImplementation(async (_folder, signal) => {
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(signal.reason instanceof Error ? signal.reason : new Error('cancelled'));
          }, { once: true });
        });
      });
      const hydration = service.startPortableConfigHydration();
      try {
        await vi.waitFor(() => {
          expect(waitForAccess).toHaveBeenCalledTimes(1);
        });
        if (mutation === 'update') await service.update(blocked.id, { wikiFolderLocation: '/replacement/wiki' });
        else await service.remove(blocked.id);
        await vi.waitFor(() => {
          expect(mockReadTidgiConfig).toHaveBeenCalledWith(ready.wikiFolderLocation, expect.anything());
        });
        await hydration;
        expect((await service.getMetaData(blocked.id)).didFailLoadErrorMessage).toBeFalsy();
      } finally {
        service.cancelPortableConfigHydration();
        await hydration;
        needsAccess.mockRestore();
        waitForAccess.mockRestore();
      }
    });

    it('does not let a superseded directory failure overwrite a new path or clear its wait', async () => {
      const workspace = createWorkspace({});
      const service = createWorkspaceService(workspace);
      const needsAccess = vi.spyOn(macFolderAccess, 'folderNeedingAccess').mockReturnValue('/protected');
      let rejectOld!: (error: Error) => void;
      let resolveNew!: () => void;
      const waitForAccess = vi.spyOn(macFolderAccess, 'waitForAccess')
        .mockImplementationOnce(async () => {
          await new Promise<void>((_resolve, reject) => {
            rejectOld = reject;
          });
        })
        .mockImplementationOnce(async () => {
          await new Promise<void>((resolve) => {
            resolveNew = resolve;
          });
        });
      const oldWait = service.ensureWikiFolderAccess(workspace);
      const oldFailure = expect(oldWait).rejects.toThrow('denied');
      try {
        await vi.waitFor(() => {
          expect(rejectOld).toBeDefined();
        });
        await service.update(workspace.id, { wikiFolderLocation: '/replacement/wiki' });
        const updated = await service.get(workspace.id) as IWikiWorkspace;
        const newWait = service.ensureWikiFolderAccess(updated);
        await vi.waitFor(() => {
          expect(resolveNew).toBeDefined();
        });
        rejectOld(Object.assign(new Error('denied'), { code: 'EACCES' }));
        await oldFailure;
        await expect(service.getMetaData(workspace.id)).resolves.toMatchObject({
          isWaitingForFolderAccess: true,
          didFailLoadErrorMessage: null,
        });
        resolveNew();
        await newWait;
        await expect(service.getMetaData(workspace.id)).resolves.toMatchObject({ isWaitingForFolderAccess: false });
      } finally {
        rejectOld?.(new Error('denied'));
        resolveNew?.();
        await oldFailure;
        needsAccess.mockRestore();
        waitForAccess.mockRestore();
      }
    });

    it('does not request protected-folder access when portable config sync is disabled', async () => {
      const workspace = createWorkspace({ useTidgiConfigSync: false, hibernateWhenUnused: true, active: false });
      const service = createWorkspaceService(workspace);
      const needsAccess = vi.spyOn(macFolderAccess, 'folderNeedingAccess').mockReturnValue('/Users/test/Desktop');
      const waitForAccess = vi.spyOn(macFolderAccess, 'waitForAccess').mockResolvedValue(undefined);
      try {
        await service.startPortableConfigHydration();
        expect(waitForAccess).not.toHaveBeenCalled();
        expect(mockReadTidgiConfig).not.toHaveBeenCalled();
        await expect(service.getMetaData(workspace.id)).resolves.toEqual({});
      } finally {
        needsAccess.mockRestore();
        waitForAccess.mockRestore();
      }
    });

    it.each([
      ['EACCES', 'FolderAccessDenied'],
      ['EPERM', 'FolderAccessDenied'],
      ['ENOENT', 'FolderAccessFailed'],
      ['EIO', 'FolderAccessFailed'],
      [undefined, 'FolderAccessFailed'],
    ])('reports directory failure %s without inventing a permission denial', async (code, messageKey) => {
      const workspace = createWorkspace({});
      const service = createWorkspaceService(workspace);
      const failure = Object.assign(new Error('Directory probe failed'), { code });
      const needsAccess = vi.spyOn(macFolderAccess, 'folderNeedingAccess').mockReturnValue('/Users/test/Desktop');
      const waitForAccess = vi.spyOn(macFolderAccess, 'waitForAccess').mockRejectedValue(failure);
      try {
        await expect(service.ensureWikiFolderAccess(workspace)).rejects.toMatchObject({ message: messageKey, cause: failure });
        await expect(service.getMetaData(workspace.id)).resolves.toMatchObject({
          isLoading: false,
          isWaitingForFolderAccess: false,
          didFailLoadErrorMessage: messageKey,
        });
      } finally {
        needsAccess.mockRestore();
        waitForAccess.mockRestore();
      }
    });

    it('clears a previous directory error when a retry succeeds', async () => {
      const workspace = createWorkspace({});
      const service = createWorkspaceService(workspace);
      const needsAccess = vi.spyOn(macFolderAccess, 'folderNeedingAccess').mockReturnValue('/Users/test/Desktop');
      const waitForAccess = vi.spyOn(macFolderAccess, 'waitForAccess')
        .mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
        .mockResolvedValue(undefined);
      try {
        await expect(service.ensureWikiFolderAccess(workspace)).rejects.toThrow('FolderAccessDenied');
        await service.ensureWikiFolderAccess(workspace);
        await expect(service.getMetaData(workspace.id)).resolves.toMatchObject({
          isWaitingForFolderAccess: false,
          didFailLoadErrorMessage: null,
        });
      } finally {
        needsAccess.mockRestore();
        waitForAccess.mockRestore();
      }
    });

    it('waits for human consent before starting the portable-config deadline', async () => {
      vi.useFakeTimers();
      const consent = { resolve: () => {} };
      const pending = new Promise<void>((resolve) => {
        consent.resolve = resolve;
      });
      const needsAccess = vi.spyOn(macFolderAccess, 'folderNeedingAccess').mockReturnValue('/Users/test/Desktop');
      const waitForAccess = vi.spyOn(macFolderAccess, 'waitForAccess').mockReturnValue(pending);
      try {
        const service = createWorkspaceService(createWorkspace({ useTidgiConfigSync: true }));
        const hydration = service.startPortableConfigHydration();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(mockReadTidgiConfig).not.toHaveBeenCalled();
        await expect(service.getMetaData('workspace-1')).resolves.toMatchObject({ isLoading: true, isWaitingForFolderAccess: true });
        consent.resolve();
        await hydration;
        expect(mockReadTidgiConfig).toHaveBeenCalledTimes(1);
        await expect(service.getMetaData('workspace-1')).resolves.toMatchObject({ isWaitingForFolderAccess: false });
      } finally {
        needsAccess.mockRestore();
        waitForAccess.mockRestore();
        vi.useRealTimers();
      }
    });

    it('awaits portable names and child links before a worker snapshots sparse workspace settings', async () => {
      const root = createWorkspace({ id: 'root', wikiFolderLocation: '/wikis/root' });
      const child = createWorkspace({ id: 'child', wikiFolderLocation: '/wikis/calendar' });
      for (const workspace of [root, child]) {
        for (const field of syncableConfigFields) Reflect.deleteProperty(workspace, field);
      }
      mockGetSetting.mockReturnValue({ root, child });
      let completeChild: ((config: Record<string, unknown>) => void) | undefined;
      mockReadTidgiConfig.mockImplementation((folder: string) =>
        folder === root.wikiFolderLocation
          ? Promise.resolve({ name: 'wiki' })
          : new Promise<Record<string, unknown>>((resolve) => {
            completeChild = resolve;
          })
      );
      const service = new Workspace();
      await service.getWorkspaces();
      const hydration = service.startPortableConfigHydration();
      expect(service.startPortableConfigHydration()).toBe(hydration);
      await vi.waitFor(() => {
        expect(completeChild).toBeDefined();
      });
      completeChild?.({ name: 'calendar', isSubWiki: true, mainWikiID: root.id, tagNames: ['Calendar'] });

      await hydration;

      await expect(service.get(root.id)).resolves.toMatchObject({ name: 'wiki' });
      await expect(service.getSubWorkspacesAsList(root.id)).resolves.toEqual([
        expect.objectContaining({ id: child.id, name: 'calendar', isSubWiki: true, mainWikiID: root.id }),
      ]);
      expect(mockReadTidgiConfig).toHaveBeenCalledTimes(2);
    });

    it('returns the settings cache and waits for explicit post-startup hydration', async () => {
      const workspace = createWorkspace({
        useTidgiConfigSync: true,
        name: 'Local Name',
        isSubWiki: false,
        mainWikiID: null,
      });
      const service = new Workspace();
      mockGetSetting.mockReturnValue({ [workspace.id]: workspace });
      let completeRead: ((config: Record<string, unknown>) => void) | undefined;
      mockReadTidgiConfig.mockImplementation(
        () =>
          new Promise<Record<string, unknown>>((resolve) => {
            completeRead = resolve;
          }),
      );

      const startup = service.getWorkspaces();
      // The cache constructor only reads settings.json. Portable filesystem
      // reads are deferred until after this synchronous startup boundary.
      expect(mockReadTidgiConfig).not.toHaveBeenCalled();
      const result = await startup;

      expect(mockReadTidgiConfigSync).not.toHaveBeenCalled();
      expect(mockReadTidgiConfig).not.toHaveBeenCalled();
      void service.startPortableConfigHydration();
      expect(mockReadTidgiConfig).toHaveBeenCalledWith(workspace.wikiFolderLocation, {
        signal: expect.any(AbortSignal),
      });
      expect(result[workspace.id]).toMatchObject({
        id: workspace.id,
        homeUrl: `tidgi://${workspace.id}`,
        lastUrl: null,
        name: 'Local Name',
        isSubWiki: false,
        mainWikiID: null,
      });

      completeRead?.({ name: 'Portable Name', tagNames: [], isSubWiki: true, mainWikiID: 'root' });
      await vi.waitFor(async () => {
        await expect(service.get(workspace.id)).resolves.toMatchObject({
          name: 'Portable Name',
          isSubWiki: true,
          mainWikiID: null,
        });
      });
      expect(mockSetSetting).toHaveBeenCalledWith(
        'workspaces',
        expect.objectContaining({
          [workspace.id]: expect.objectContaining({ name: 'Portable Name' }),
        }),
      );
    });

    it('hydrates serially and stops before another read when an offline config read times out', async () => {
      vi.useFakeTimers();
      try {
        const slow = createWorkspace({ id: 'slow', wikiFolderLocation: '/wikis/slow', name: 'Slow settings name' });
        const ready = createWorkspace({ id: 'ready', wikiFolderLocation: '/wikis/ready', name: 'Ready settings name' });
        mockGetSetting.mockReturnValue({ [slow.id]: slow, [ready.id]: ready });
        let slowSignal: AbortSignal | undefined;
        mockReadTidgiConfig.mockImplementation((workspacePath: string, options?: { signal?: AbortSignal }) => {
          if (workspacePath === slow.wikiFolderLocation) {
            slowSignal = options?.signal;
            return new Promise<Record<string, unknown>>(() => undefined);
          }
          return Promise.resolve({ name: 'Ready portable name' });
        });

        const service = new Workspace();
        const result = await service.getWorkspaces();

        expect(result.slow).toMatchObject({ name: 'Slow settings name' });
        expect(result.ready).toMatchObject({ name: 'Ready settings name' });
        void service.startPortableConfigHydration();
        expect(mockReadTidgiConfig).toHaveBeenCalledTimes(1);
        expect(mockReadTidgiConfig).toHaveBeenCalledWith(slow.wikiFolderLocation, {
          signal: expect.any(AbortSignal),
        });
        expect(slowSignal?.aborted).toBe(false);

        await vi.advanceTimersByTimeAsync(3_000);
        expect(slowSignal?.aborted).toBe(true);
        expect(mockReadTidgiConfig).toHaveBeenCalledTimes(1);
        await expect(service.get(slow.id)).resolves.toMatchObject({ name: 'Slow settings name' });
        await expect(service.get(ready.id)).resolves.toMatchObject({ name: 'Ready settings name' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('starts the next portable read only after the previous read settles', async () => {
      const first = createWorkspace({ id: 'first', wikiFolderLocation: '/wikis/first' });
      const second = createWorkspace({ id: 'second', wikiFolderLocation: '/wikis/second' });
      mockGetSetting.mockReturnValue({ [first.id]: first, [second.id]: second });
      let completeFirst: ((config: Record<string, unknown>) => void) | undefined;
      mockReadTidgiConfig.mockImplementation((workspacePath: string) => {
        if (workspacePath === first.wikiFolderLocation) {
          return new Promise<Record<string, unknown>>((resolve) => {
            completeFirst = resolve;
          });
        }
        return Promise.resolve({ name: 'Second portable name' });
      });

      const service = new Workspace();
      await service.getWorkspaces();
      void service.startPortableConfigHydration();

      expect(mockReadTidgiConfig).toHaveBeenCalledTimes(1);
      expect(mockReadTidgiConfig).toHaveBeenLastCalledWith(first.wikiFolderLocation, {
        signal: expect.any(AbortSignal),
      });

      completeFirst?.({ name: 'First portable name' });
      await vi.waitFor(() => {
        expect(mockReadTidgiConfig).toHaveBeenCalledTimes(2);
      });
      await expect(service.get(first.id)).resolves.toMatchObject({ name: 'First portable name' });
      await expect(service.get(second.id)).resolves.toMatchObject({ name: 'Second portable name' });
    });

    it('does not let an older hydration overwrite a later settings mutation', async () => {
      const workspace = createWorkspace({ useTidgiConfigSync: true, name: 'Settings name' });
      mockGetSetting.mockReturnValue({ [workspace.id]: workspace });
      let completeRead: ((config: Record<string, unknown>) => void) | undefined;
      mockReadTidgiConfig.mockImplementation(
        () =>
          new Promise<Record<string, unknown>>((resolve) => {
            completeRead = resolve;
          }),
      );
      const service = new Workspace();

      await service.getWorkspaces();
      void service.startPortableConfigHydration();
      await service.set(workspace.id, { ...workspace, name: 'Newer settings name' });
      completeRead?.({ name: 'Stale portable name' });
      await Promise.resolve();
      await Promise.resolve();

      await expect(service.get(workspace.id)).resolves.toMatchObject({ name: 'Newer settings name' });
    });

    it('uses portable subwiki metadata to resolve the hierarchy after every workspace is hydrated', async () => {
      const root = createWorkspace({
        id: 'root',
        name: 'Root settings name',
        wikiFolderLocation: '/wikis/root',
        useTidgiConfigSync: true,
      });
      const sub = createWorkspace({
        id: 'sub',
        name: 'Sub settings name',
        wikiFolderLocation: '/wikis/sub',
        useTidgiConfigSync: true,
      });
      mockGetSetting.mockReturnValue({ root, sub });
      mockReadTidgiConfig.mockImplementation((workspacePath: string) =>
        workspacePath === root.wikiFolderLocation
          ? Promise.resolve({ name: 'Root Wiki' })
          : Promise.resolve({
            name: 'Sub Wiki',
            isSubWiki: true,
            mainWikiID: root.id,
          })
      );

      const service = new Workspace();
      const result = await service.getWorkspaces();
      void service.startPortableConfigHydration();

      expect(result.root).toMatchObject({ name: 'Root settings name', isSubWiki: false });
      await vi.waitFor(async () => {
        await expect(service.get(root.id)).resolves.toMatchObject({ name: 'Root Wiki', isSubWiki: false });
        await expect(service.get(sub.id)).resolves.toMatchObject({
          name: 'Sub Wiki',
          isSubWiki: true,
          mainWikiID: root.id,
        });
      });
    });

    it('migrates Mac local IDs together with child links before workers start, without writing shared files', async () => {
      const child = createWorkspace({ id: 'mac-child', wikiFolderLocation: '/wikis/child', isSubWiki: true, mainWikiID: 'mac-root' });
      const root = createWorkspace({ id: 'mac-root', wikiFolderLocation: '/wikis/root', groupId: 'local-group', hibernated: false });
      mockGetSetting.mockReturnValue({ [child.id]: child, [root.id]: root, 'shared-root': { hibernated: true } });
      mockReadTidgiConfig.mockImplementation((folder: string) =>
        Promise.resolve(
          folder === child.wikiFolderLocation
            ? { id: 'shared-child', name: 'Calendar', isSubWiki: true, mainWikiID: 'mac-root' }
            : { id: 'shared-root', name: 'Wiki' },
        )
      );
      const service = new Workspace();
      await service.startPortableConfigHydration();
      await expect(service.getSubWorkspacesAsList('shared-root')).resolves.toEqual([
        expect.objectContaining({ id: 'shared-child', mainWikiID: 'shared-root' }),
      ]);
      await expect(service.get('mac-root')).resolves.toBeUndefined();
      await expect(service.get('shared-root')).resolves.toMatchObject({ groupId: 'local-group', homeUrl: 'tidgi://shared-root', hibernated: false });
      expect(mockSetSetting).toHaveBeenCalledWith('workspaces', {
        'shared-root': expect.objectContaining({ id: 'shared-root', wikiFolderLocation: root.wikiFolderLocation, hibernated: false }),
        'shared-child': expect.objectContaining({ mainWikiID: 'shared-root' }),
      });
      expect(mockSetSetting).toHaveBeenCalledWith('workspaces', expect.not.objectContaining({ 'mac-root': expect.anything() }));
      expect(mockWriteTidgiConfig).not.toHaveBeenCalled();
    });

    it('keeps the local registry intact when portable IDs collide across different folders', async () => {
      const first = createWorkspace({ id: 'first', wikiFolderLocation: '/wikis/first' });
      const second = createWorkspace({ id: 'second', wikiFolderLocation: '/wikis/second' });
      mockGetSetting.mockReturnValue({ first, second });
      mockReadTidgiConfig.mockResolvedValue({ id: 'shared', name: 'Shared' });
      const service = new Workspace();
      await service.startPortableConfigHydration();
      expect(Object.keys(await service.getWorkspaces())).toEqual(['first', 'second']);
      expect(mockSetSetting).not.toHaveBeenCalled();
      expect(mockWriteTidgiConfig).not.toHaveBeenCalled();
    });

    it('does not overwrite a rejected settings entry when adopting a portable ID', async () => {
      const local = createWorkspace({ id: 'local', wikiFolderLocation: '/wikis/local' });
      const invalid = createWorkspace({ id: 'mismatched', wikiFolderLocation: '/wikis/other' });
      mockGetSetting.mockReturnValue({ local, shared: invalid });
      mockReadTidgiConfig.mockResolvedValue({ id: 'shared', name: 'Shared' });
      const service = new Workspace();
      await service.startPortableConfigHydration();
      await expect(service.get('local')).resolves.toMatchObject({ wikiFolderLocation: '/wikis/local' });
      expect(mockSetSetting).not.toHaveBeenCalled();
    });

    it('does not publish a device-local parent ID while the parent portable identity is pending', async () => {
      const root = createWorkspace({ id: 'mac-root', wikiFolderLocation: '/wikis/root', useTidgiConfigSync: true });
      const child = createWorkspace({
        id: 'shared-child',
        wikiFolderLocation: '/wikis/child',
        isSubWiki: true,
        mainWikiID: root.id,
        useTidgiConfigSync: true,
      });
      mockGetSetting.mockReturnValue({ [root.id]: root, [child.id]: child });
      mockReadTidgiConfig.mockResolvedValue({ id: 'shared-root' });
      const service = new Workspace();
      await expect(service.update(child.id, { name: 'Edited while importing' }))
        .rejects.toThrow('before its main workspace identity is reconciled');
      expect(mockWriteTidgiConfig).not.toHaveBeenCalled();
      expect(mockSetSetting).not.toHaveBeenCalled();
    });

    it('discards a staged identity import superseded while another folder is being read', async () => {
      const first = createWorkspace({ id: 'first', wikiFolderLocation: '/wikis/first' });
      const second = createWorkspace({ id: 'second', wikiFolderLocation: '/wikis/second' });
      mockGetSetting.mockReturnValue({ first, second });
      let finish: ((config: Record<string, unknown>) => void) | undefined;
      mockReadTidgiConfig.mockImplementation((folder: string) =>
        folder === first.wikiFolderLocation
          ? Promise.resolve({ id: 'shared-first', name: 'Imported' })
          : new Promise<Record<string, unknown>>(resolve => {
            finish = resolve;
          })
      );
      const service = new Workspace();
      const hydration = service.startPortableConfigHydration();
      await vi.waitFor(() => {
        expect(finish).toBeDefined();
      });
      await service.update(first.id, { groupId: 'newer-group' });
      finish?.({ name: 'Second' });
      await hydration;
      await expect(service.get(first.id)).resolves.toMatchObject({ groupId: 'newer-group', name: first.name });
      await expect(service.get('shared-first')).resolves.toBeUndefined();
    });

    it('sanitizes canonical html workspaces without reading tidgi.config.json', async () => {
      const workspace = createWorkspace({
        workspaceType: WorkspaceType.html,
        htmlFileLocation: '/tmp/demo.html',
        wikiFolderLocation: '/tmp',
        useTidgiConfigSync: true,
      });
      const service = new TestableWorkspace(workspace);

      const result = service.sanitizeWorkspaceForTest(workspace);

      expect(mockReadTidgiConfigSync).not.toHaveBeenCalled();
      expect(mockReadTidgiConfig).not.toHaveBeenCalled();
      if (!isWikiWorkspace(result)) {
        throw new Error('expected HTML workspace to retain wiki workspace shape');
      }
      expect(result.workspaceType).toBe(WorkspaceType.html);
      expect(result.useTidgiConfigSync).toBe(false);
    });

    it.each([
      ['the default when the workspace has no count', undefined, 10],
      ['the default for a negative count', -5, 10],
      ['the default for a fractional count', 2.5, 10],
      ['the count the workspace asks for', 3, 3],
    ])('gives an html workspace %s', (_case, stored, expected) => {
      const service = new TestableWorkspace();
      const workspace = createWorkspace({
        workspaceType: WorkspaceType.html,
        htmlFileLocation: '/tmp/demo.html',
        wikiFolderLocation: '/tmp',
        htmlBackupKeepCount: stored,
      });

      const result = service.sanitizeWorkspaceForTest(workspace);

      expect(isWikiWorkspace(result) && result.htmlBackupKeepCount).toBe(expected);
    });

    it('decodes an omitted default workspace type from the sparse settings representation', () => {
      const workspace = createWorkspace({});
      Reflect.deleteProperty(workspace, 'workspaceType');
      const service = new TestableWorkspace();

      const result = service.sanitizeWorkspaceForTest(workspace);

      expect(isWikiWorkspace(result) && result.workspaceType).toBe(WorkspaceType.folder);
    });

    it('keeps sparse sub-wiki links during the settings-only startup pass', async () => {
      const root = createWorkspace({ id: 'root', homeUrl: 'tidgi://root', lastUrl: null });
      const child = createWorkspace({
        id: 'child',
        homeUrl: 'tidgi://child',
        isSubWiki: true,
        lastUrl: null,
        mainWikiID: root.id,
        wikiFolderLocation: '/tmp/child',
      });
      for (const field of ['name', 'tagNames', 'workspaceType'] as const) {
        Reflect.deleteProperty(child, field);
      }
      mockGetSetting.mockReturnValue({ [root.id]: root, [child.id]: child });

      const workspaces = await new Workspace().getWorkspaces();

      expect(workspaces.child).toMatchObject({
        id: 'child',
        isSubWiki: true,
        mainWikiID: 'root',
        workspaceType: WorkspaceType.folder,
      });
    });

    it.each([
      ['missing name', { name: '' }],
      ['missing tagNames', { tagNames: undefined }],
      ['legacy HTTP homeUrl', { homeUrl: 'http://localhost:5212/' }],
      ['legacy HTTP lastUrl', { lastUrl: 'http://localhost:5212/' }],
    ])('rejects canonical workspace input with %s', (_description, overrides) => {
      const workspace = createWorkspace(overrides);
      const service = new TestableWorkspace();

      expect(() => service.sanitizeWorkspaceForTest(workspace)).toThrow('workspace_invalid_canonical_fields');
    });

    it('does not resolve workspace IDs through a case-insensitive alias', async () => {
      const workspace = createWorkspace({ id: 'Workspace-Case' });
      const service = createWorkspaceService(workspace);

      await expect(service.get('workspace-case')).resolves.toBeUndefined();
    });

    it('retains grouped workspaces when Chromium lowercases the saved URL host', async () => {
      const workspace = createWorkspace({
        id: 'Workspace-Case',
        lastUrl: 'tidgi://workspace-case/#:Index',
        groupId: 'original-group',
      });
      mockGetSetting.mockReturnValue({ [workspace.id]: workspace });

      const workspaces = await new Workspace().getWorkspaces();

      expect(workspaces[workspace.id]).toMatchObject({
        id: workspace.id,
        groupId: 'original-group',
        lastUrl: 'tidgi://workspace-case/#:Index',
      });
      expect(mockSetSetting).not.toHaveBeenCalled();
    });

    it.each([
      'tidgi://workspace-1-extra/#:Index',
      'tidgi://workspace-1:5212/#:Index',
      'tidgi://user@workspace-1/#:Index',
      'tidgi://different-workspace/#:Index',
      'not a URL',
    ])('rejects a saved URL outside the workspace origin: %s', (lastUrl) => {
      const service = new TestableWorkspace();
      expect(() => service.sanitizeWorkspaceForTest(createWorkspace({ lastUrl })))
        .toThrow('workspace_invalid_canonical_fields');
    });

    it('keeps a portable name pending without synthesizing it from the folder path', async () => {
      const workspace = createWorkspace({ name: '' });
      Reflect.deleteProperty(workspace, 'name');
      mockGetSetting.mockReturnValue({ [workspace.id]: workspace });

      const service = new Workspace();
      const result = await service.getWorkspaces();

      expect(result[workspace.id]).toMatchObject({
        id: workspace.id,
        name: '',
        wikiFolderLocation: workspace.wikiFolderLocation,
      });
      expect(mockSetSetting).not.toHaveBeenCalled();
    });

    it('rejects a stale home URL instead of rewriting it to the current workspace ID', async () => {
      const workspace = createWorkspace({ id: 'workspace-new', homeUrl: 'tidgi://workspace-old' });
      mockGetSetting.mockReturnValue({ [workspace.id]: workspace });

      const service = new Workspace();
      const result = await service.getWorkspaces();

      expect(result).toEqual({});
      expect(mockSetSetting).not.toHaveBeenCalled();
    });

    it('initializes 26 canonical entries without recursion and resolves hierarchy in a second pass', async () => {
      const root = createWorkspace({ id: 'root-new', wikiFolderLocation: '/wikis/root' });
      const missingMainID = createWorkspace({
        id: 'sub-missing-id',
        isSubWiki: true,
        mainWikiID: null,
        wikiFolderLocation: '/wikis/root/sub',
      });
      const remapped = createWorkspace({
        id: 'sub-remapped',
        isSubWiki: true,
        mainWikiID: root.id,
        wikiFolderLocation: '/wikis/root/remapped',
      });
      const cycleA = createWorkspace({ id: 'cycle-a', isSubWiki: true, mainWikiID: 'cycle-b' });
      const cycleB = createWorkspace({ id: 'cycle-b', isSubWiki: true, mainWikiID: 'cycle-a' });
      const ambiguousRootA = createWorkspace({ id: 'ambiguous-a', wikiFolderLocation: '/wikis/duplicate' });
      const ambiguousRootB = createWorkspace({ id: 'ambiguous-b', wikiFolderLocation: '/wikis/duplicate' });
      const ambiguousSub = createWorkspace({
        id: 'ambiguous-sub',
        isSubWiki: true,
        mainWikiID: null,
      });
      const settings: Record<string, IWikiWorkspace> = {
        [root.id]: root,
        [missingMainID.id]: missingMainID,
        [remapped.id]: remapped,
        [cycleA.id]: cycleA,
        [cycleB.id]: cycleB,
        [ambiguousRootA.id]: ambiguousRootA,
        [ambiguousRootB.id]: ambiguousRootB,
        [ambiguousSub.id]: ambiguousSub,
      };
      for (let index = Object.keys(settings).length; index < 26; index++) {
        const workspace = createWorkspace({ id: `regular-${index}`, wikiFolderLocation: `/wikis/regular-${index}` });
        settings[workspace.id] = workspace;
      }
      mockGetSetting.mockReturnValue(settings);

      const service = new Workspace();
      const result = await service.getWorkspaces();

      expect(Object.keys(result)).toHaveLength(26);
      expect((result[missingMainID.id] as IWikiWorkspace).mainWikiID).toBeNull();
      expect((result[remapped.id] as IWikiWorkspace).mainWikiID).toBe(root.id);
      expect((result[cycleA.id] as IWikiWorkspace).mainWikiID).toBeNull();
      expect((result[cycleB.id] as IWikiWorkspace).mainWikiID).toBeNull();
      expect((result[ambiguousSub.id] as IWikiWorkspace).mainWikiID).toBeNull();
      expect(mockReadTidgiConfigSync).not.toHaveBeenCalled();
      expect(mockReadTidgiConfig).not.toHaveBeenCalled();
      void service.startPortableConfigHydration();
      await vi.waitFor(() => {
        expect(mockReadTidgiConfig).toHaveBeenCalledTimes(26);
      });
      expect(mockSetSetting).not.toHaveBeenCalled();
    });

    it('isolates malformed and mismatched-id settings entries without writing them back', async () => {
      const first = createWorkspace({ id: 'same-id', wikiFolderLocation: '/wikis/first' });
      const duplicate = createWorkspace({ id: 'same-id', wikiFolderLocation: '/wikis/second' });
      mockGetSetting.mockReturnValue({ 'same-id': first, duplicate, invalid: null });

      const result = await new Workspace().getWorkspaces();

      expect(Object.keys(result)).toEqual(['same-id']);
      expect((result['same-id'] as IWikiWorkspace).wikiFolderLocation).toBe('/wikis/first');
      expect(mockSetSetting).not.toHaveBeenCalled();
    });
  });
});
