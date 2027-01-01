// @vitest-environment node
import { USER_DATA_FOLDER } from '@/constants/appPaths';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import type { ToolDefinition } from 'memeloop';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDesktopTerminal } from '../../runtime/desktopTerminal';
import { resolveConversationPath } from '../conversationFolder';
import { folderListDefinition, listFolders } from '../folderList';
import { conversationGetDefinition, updateConversationIdentityDefinition } from '../updateConversationIdentity';
import { wikiCreateDefinition } from '../wikiCreate';
import { listWikis } from '../workspacesList';

// The global Desktop test setup imports the real registry before per-file mocks run.
vi.hoisted(() => vi.resetModules());
const fs = vi.hoisted(() => ({ readdir: vi.fn(), stat: vi.fn(), lstat: vi.fn(), realpath: vi.fn(), mkdir: vi.fn() }));
vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof import('node:fs/promises')>(), ...fs }));
const registerTerminalTools = vi.hoisted(() => vi.fn());
vi.mock('memeloop-cli/terminal', () => ({
  registerTerminalTools,
  TerminalSessionManager: vi.fn(),
  createTerminalReceiptReader: vi.fn(),
}));

const directory = path.resolve('fixture', 'project');
const fallback = path.join(USER_DATA_FOLDER, 'meme-loop-workspace');
const wiki = { id: 'notes', name: 'Notes', wikiFolderLocation: path.resolve('fixture', 'notes'), hibernated: true };
const service = {
  getAgentMetadata: vi.fn(),
  getConversationLocations: vi.fn(),
  setConversationResources: vi.fn(),
  getConversationFolder: vi.fn(),
  getConversationWorkspace: vi.fn(),
  setConversationFolder: vi.fn(),
  setConversationWorkspace: vi.fn(),
  updateConversationIdentity: vi.fn(),
};
const create = vi.fn();
const copyWikiTemplate = vi.fn();
const initializeWorkspaceView = vi.fn();
const getWorkspacesAsList = vi.fn();
const wakeUpWorkspaceView = vi.fn();

async function call(definition: ToolDefinition, parameters: Record<string, unknown> = {}) {
  const toolId = definition.toolId;
  const schema = definition.llmToolSchemas![toolId];
  let result: unknown;
  await definition.onResponseComplete?.({
    toolCall: { found: true, toolId, parameters },
    workflowContext: { agent: { id: 'chat' } },
    async executeToolCall(name: string, execute: (input: unknown, signal: AbortSignal) => Promise<{ data: string }>) {
      expect(name).toBe(toolId);
      result = JSON.parse((await execute(schema.parse(parameters), new AbortController().signal)).data);
    },
  } as never);
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  service.getAgentMetadata.mockResolvedValue({ name: 'Task', shortName: 'A' });
  service.getConversationLocations.mockResolvedValue({ folder: { nodeId: 'local', path: directory }, wiki: null });
  service.getConversationFolder.mockResolvedValue(directory);
  service.getConversationWorkspace.mockResolvedValue(null);
  service.updateConversationIdentity.mockResolvedValue({ updated: { shortName: 'B' }, protectedFields: ['title'] });
  getWorkspacesAsList.mockResolvedValue([wiki]);
  create.mockImplementation(async (config: Record<string, unknown>) => ({ ...config, id: 'new' }));
  fs.stat.mockResolvedValue({ isDirectory: () => true });
  fs.realpath.mockImplementation(async (value: string) => value);
  fs.lstat.mockRejectedValue(Object.assign(new Error('not found'), { code: 'ENOENT' }));
  fs.readdir.mockResolvedValue(['z', 'file', 'a', 'c'].map(name => ({ name, isDirectory: () => name !== 'file' })));
  const services = new Map<unknown, unknown>([
    [serviceIdentifier.AgentInstance, service],
    [serviceIdentifier.DeviceNetwork, { getLocalIdentity: async () => ({ peerId: 'local' }) }],
    [serviceIdentifier.Workspace, { getWorkspacesAsList, create }],
    [serviceIdentifier.WorkspaceView, { initializeWorkspaceView, wakeUpWorkspaceView }],
    [serviceIdentifier.Wiki, { copyWikiTemplate }],
  ]);
  vi.spyOn(container, 'get').mockImplementation(id => services.get(id));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Desktop conversation resources', () => {
  it('reads, replaces and clears host-qualified references independently of names and defaults', async () => {
    const local = { nodeId: 'local', type: 'wiki', workspaceId: 'notes' };
    const remote = { ...local, nodeId: 'cli', name: 'Notes' };
    const resources = [local, remote, { nodeId: 'cli', type: 'folder', path: '/project' }];
    service.getConversationLocations.mockResolvedValue({ resources });
    await expect(call(conversationGetDefinition)).resolves.toMatchObject({ resources });
    await expect(call(updateConversationIdentityDefinition, { resources: [...resources, remote] })).resolves.toEqual({
      updated: { resources },
      protectedFields: [],
    });
    expect(service.setConversationResources).toHaveBeenCalledExactlyOnceWith('chat', resources);
    await call(updateConversationIdentityDefinition, { resources: [] });
    expect(service.setConversationResources).toHaveBeenLastCalledWith('chat', []);
    expect(service.updateConversationIdentity).not.toHaveBeenCalled();
    expect(service.setConversationWorkspace).not.toHaveBeenCalled();
    expect(service.setConversationFolder).not.toHaveBeenCalled();
    expect(fs.stat).not.toHaveBeenCalled();
  });

  it('distinguishes local selections from the device defaults without waking a Wiki', async () => {
    await expect(call(conversationGetDefinition)).resolves.toEqual({
      conversationId: 'chat',
      nodeId: 'local',
      title: 'Task',
      shortName: 'A',
      folder: directory,
      wiki: null,
      defaults: { folder: fallback, wiki: 'default' },
    });
    service.getConversationLocations.mockResolvedValue({ folder: null, wiki: { nodeId: 'local', workspaceId: wiki.id } });
    getWorkspacesAsList.mockResolvedValue([wiki, { ...wiki, id: 'second' }]);
    await expect(call(conversationGetDefinition)).resolves.toMatchObject({ folder: null, wiki: wiki.id, defaults: { wiki: 'default' } });
    expect(getWorkspacesAsList).not.toHaveBeenCalled();
    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
  });

  it('reports foreign selections separately from local defaults and preserves the execution owner', async () => {
    const remoteFolder = { nodeId: 'cli', path: '/project' };
    const remoteWiki = { nodeId: 'other', workspaceId: 'notes' };
    service.getAgentMetadata.mockResolvedValue({ name: 'Task', executionPeerId: 'cli' });
    service.getConversationLocations.mockResolvedValue({ folder: remoteFolder, wiki: remoteWiki });
    await expect(call(conversationGetDefinition)).resolves.toEqual({
      conversationId: 'chat',
      nodeId: 'local',
      title: 'Task',
      executionPeerId: 'cli',
      folder: null,
      wiki: null,
      remoteFolder,
      remoteWiki,
      defaults: { folder: fallback, wiki: 'default' },
    });
    expect(service.getConversationLocations).toHaveBeenCalledExactlyOnceWith('chat');
    expect(fs.stat).not.toHaveBeenCalled();
  });

  it('passes names through manual-name protection and writes only the supplied local resources', async () => {
    await expect(call(updateConversationIdentityDefinition, { title: 'Other', shortName: ' B ', folder: 'child' })).resolves.toEqual({
      updated: { shortName: 'B', folder: path.join(directory, 'child') },
      protectedFields: ['title'],
    });
    expect(service.updateConversationIdentity).toHaveBeenCalledExactlyOnceWith('chat', { title: 'Other', shortName: 'B' }, expect.any(AbortSignal));
    expect(service.setConversationFolder).toHaveBeenCalledExactlyOnceWith('chat', path.join(directory, 'child'));
    expect(service.setConversationWorkspace).not.toHaveBeenCalled();
    await call(updateConversationIdentityDefinition, { wiki: wiki.id });
    expect(service.setConversationWorkspace).toHaveBeenCalledExactlyOnceWith('chat', wiki.id);
    expect(service.setConversationFolder).toHaveBeenCalledTimes(1);
    expect(service.updateConversationIdentity).toHaveBeenCalledTimes(1);
  });

  it('clears both selections without resolving paths or renaming the conversation', async () => {
    await expect(call(updateConversationIdentityDefinition, { folder: null, wiki: null })).resolves.toEqual({
      updated: { folder: null, wiki: null },
      protectedFields: [],
    });
    expect(service.setConversationFolder).toHaveBeenCalledExactlyOnceWith('chat', null);
    expect(service.setConversationWorkspace).toHaveBeenCalledExactlyOnceWith('chat', null);
    expect(service.updateConversationIdentity).not.toHaveBeenCalled();
    expect(fs.stat).not.toHaveBeenCalled();
    await call(updateConversationIdentityDefinition, { wiki: 'default' });
    expect(service.setConversationWorkspace).toHaveBeenLastCalledWith('chat', null);
  });

  it('rejects cross-node input and non-directories before changing any selections', async () => {
    await expect(call(conversationGetDefinition, { conversationId: 'another' })).rejects.toThrow();
    for (const input of [{ wiki: { nodeId: 'peer', workspaceId: 'x' } }, { folder: { nodeId: 'peer', path: directory } }, { nodeId: 'peer', wiki: null }]) {
      await expect(call(updateConversationIdentityDefinition, input)).rejects.toThrow();
    }
    fs.stat.mockResolvedValueOnce({ isDirectory: () => false });
    await expect(call(updateConversationIdentityDefinition, { folder: 'file', wiki: 'notes', title: 'Other' })).rejects.toThrow('directory');
    service.getAgentMetadata.mockResolvedValueOnce({ closed: true });
    await expect(call(updateConversationIdentityDefinition, { folder: null, wiki: null })).rejects.toThrow('unavailable');
    expect(service.setConversationWorkspace).not.toHaveBeenCalled();
    expect(service.setConversationFolder).not.toHaveBeenCalled();
    expect(service.updateConversationIdentity).not.toHaveBeenCalled();
  });
});

describe('Desktop working directory', () => {
  it('returns the same discovery results for paired callers without exposing Wiki paths or starting workers', async () => {
    await expect(listFolders({ offset: 1, limit: 1 }, 'chat')).resolves.toEqual({
      path: directory,
      parent: path.dirname(directory),
      folders: ['c'],
      offset: 1,
      total: 3,
      nextOffset: 2,
    });
    await expect(listFolders({ offset: -1 })).rejects.toThrow();
    await expect(listWikis()).resolves.toEqual({ workspaces: [{ workspaceId: 'notes', title: 'Notes' }] });
    expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
  });

  it('lists only directory names, sorts before paging and omits nextOffset on the last page', async () => {
    await expect(call(folderListDefinition, { limit: 2 })).resolves.toEqual({
      path: directory,
      parent: path.dirname(directory),
      folders: ['a', 'c'],
      offset: 0,
      total: 3,
      nextOffset: 2,
    });
    await expect(call(folderListDefinition, { offset: 2, limit: 2 })).resolves.toEqual({
      path: directory,
      parent: path.dirname(directory),
      folders: ['z'],
      offset: 2,
      total: 3,
    });
    expect(fs.readdir).toHaveBeenCalledWith(directory, { withFileTypes: true });
    expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
    expect(service.getConversationWorkspace).not.toHaveBeenCalled();
  });

  it('resolves absolute paths first, relative paths from the conversation, then lazily creates a writable fallback', async () => {
    await expect(call(folderListDefinition, { path: directory })).resolves.toMatchObject({ folders: ['a', 'c', 'z'] });
    expect(fs.readdir).toHaveBeenCalledOnce();
    const root = path.parse(directory).root;
    await expect(call(folderListDefinition, { path: root })).resolves.toMatchObject({ path: root, parent: null });
    expect(service.getConversationFolder).not.toHaveBeenCalled();
    await expect(call(folderListDefinition, { path: '../child' })).resolves.toMatchObject({ path: path.resolve(directory, '../child') });
    expect(fs.mkdir).not.toHaveBeenCalled();
    service.getConversationFolder.mockResolvedValue(null);
    await expect(call(folderListDefinition)).resolves.toMatchObject({ path: fallback });
    expect(fs.mkdir).toHaveBeenCalledWith(fallback, { recursive: true });
    await expect(resolveConversationPath('chat', 'artifact.txt')).resolves.toBe(path.join(fallback, 'artifact.txt'));
    expect(service.getConversationFolder).toHaveBeenCalledWith('chat');
  });

  it('rejects invalid pagination and parameter names before reading a directory', async () => {
    for (const input of [{ offset: -1 }, { limit: 0 }, { limit: 1.2 }, { path: ' ' }, { folder: directory }]) {
      await expect(call(folderListDefinition, input)).rejects.toThrow();
    }
    expect(fs.readdir).not.toHaveBeenCalled();
  });

  it('passes a live per-conversation folder resolver to the terminal host', async () => {
    registerDesktopTerminal({ registerManagedTerminalTool: vi.fn() } as never, {
      backgroundTasks: { bindHost: vi.fn() },
      localNodeId: 'local',
      storage: {},
    } as never);
    const { resolveFolder } = registerTerminalTools.mock.calls[0][2] as { resolveFolder: (id?: string) => Promise<string | undefined> };
    await expect(resolveFolder()).resolves.toBe(fallback);
    expect(service.getConversationFolder).not.toHaveBeenCalled();
    await expect(resolveFolder('chat')).resolves.toBe(directory);
    service.getConversationFolder.mockResolvedValue(null);
    await expect(resolveFolder('chat')).resolves.toBe(fallback);
    expect(service.getConversationWorkspace).not.toHaveBeenCalled();
  });
});

describe('Desktop Wiki creation', () => {
  it('creates a local folder Wiki at the requested location without binding or activating it', async () => {
    const folder = path.join(directory, 'New Wiki');
    await expect(call(wikiCreateDefinition, { folder })).resolves.toEqual({ workspaceId: 'new', title: 'New Wiki', folder });
    expect(copyWikiTemplate).toHaveBeenCalledExactlyOnceWith(directory, 'New Wiki');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      name: 'New Wiki',
      wikiFolderLocation: folder,
      isSubWiki: false,
      gitUrl: null,
      backupOnInterval: false,
    }));
    expect(initializeWorkspaceView).toHaveBeenCalledWith(expect.objectContaining({ id: 'new' }), expect.objectContaining({ isNew: true, syncImmediately: false }));
    expect(service.getConversationFolder).not.toHaveBeenCalled();
    expect(service.setConversationWorkspace).not.toHaveBeenCalled();
    expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
  });

  it('reuses registered paths without waking or replacing a sleeping Wiki', async () => {
    await expect(call(wikiCreateDefinition, { folder: wiki.wikiFolderLocation })).resolves.toEqual({
      workspaceId: wiki.id,
      title: wiki.name,
      folder: wiki.wikiFolderLocation,
    });
    expect(copyWikiTemplate).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(initializeWorkspaceView).not.toHaveBeenCalled();
    expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
    expect(fs.realpath).not.toHaveBeenCalled();
    expect(fs.lstat).not.toHaveBeenCalled();
  });

  it('does not create project parents inside the private default Wiki', async () => {
    const folder = path.join(USER_DATA_FOLDER, 'meme-loop-default-wiki', 'nested', 'project');
    await expect(call(wikiCreateDefinition, { folder })).rejects.toThrow('Reserved');
    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('never copies over non-Wiki project contents or follows a file or link at the destination', async () => {
    fs.lstat.mockResolvedValueOnce({ isDirectory: () => true });
    await expect(call(wikiCreateDefinition, { folder: 'existing' })).rejects.toThrow('not empty');
    fs.lstat.mockResolvedValueOnce({ isDirectory: () => false });
    await expect(call(wikiCreateDefinition, { folder: 'linked' })).rejects.toThrow('real directory');
    expect(copyWikiTemplate).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(fs.mkdir).not.toHaveBeenCalled();
  });

  it('serializes competing requests for the same destination and releases the guard on failure', async () => {
    const { promise, reject } = Promise.withResolvers<undefined>();
    copyWikiTemplate.mockReturnValueOnce(promise);
    const first = call(wikiCreateDefinition, { folder: 'notes' });
    await vi.waitFor(() => {
      expect(copyWikiTemplate).toHaveBeenCalledWith(directory, 'notes');
    });
    await expect(call(wikiCreateDefinition, { folder: path.join(directory, 'notes') })).rejects.toThrow('in progress');
    reject(new Error('template unavailable'));
    await expect(first).rejects.toThrow('template unavailable');
    expect(create).not.toHaveBeenCalled();
    await expect(call(wikiCreateDefinition, { folder: 'notes' })).resolves.toMatchObject({ folder: path.join(directory, 'notes') });
  });
});
