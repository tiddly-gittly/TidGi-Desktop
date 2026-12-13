import type { IWikiWorkspace, IWorkspace } from '@services/workspaces/interface';
import { wikiWorkspaceDefaultValues } from '@services/workspaces/interface';
import { WorkspaceType } from '@services/workspaces/workspaceType';
import type { DeviceConnectionGrant } from 'memeloop/device-network';
import { describe, expect, it, vi } from 'vitest';
import { createDesktopWorkspaceImportRpcHandler, WORKSPACE_IMPORT_RPC_METHODS } from '../workspaceImportRpc';

function workspace(overrides: Partial<IWikiWorkspace> = {}): IWikiWorkspace {
  return {
    ...wikiWorkspaceDefaultValues,
    id: 'wiki-main',
    name: '知识库',
    workspaceType: WorkspaceType.folder,
    wikiFolderLocation: 'C:/private/wiki',
    enableHTTPAPI: true,
    tokenAuth: true,
    authToken: 'workspace-secret',
    userName: 'Local user',
    port: 5212,
    hibernated: false,
    ...overrides,
  };
}

function fixture(workspaces: IWorkspace[] = [workspace()]) {
  const options = {
    workspaceService: {
      getWorkspacesAsList: vi.fn(async () => workspaces),
      get: vi.fn(async (id: string) => workspaces.find(item => item.id === id)),
      getSubWorkspacesAsList: vi.fn(async () => [] as IWikiWorkspace[]),
    },
    authorize: vi.fn(async () => true),
    getBaseUrl: vi.fn(async () => 'http://192.168.1.20:5212/'),
    getUserName: vi.fn(async () => 'Local user'),
  };
  const next = vi.fn(async () => ({ existingAgentRpc: true }));
  const handler = createDesktopWorkspaceImportRpcHandler(options, next);
  const call = (method: string, parameters: unknown = { version: 1 }, extra = {}) => handler({ remotePeerId: 'paired-phone', method, parameters, ...extra });
  return { options, handler, next, call };
}

const grant: DeviceConnectionGrant = {
  issuer: 'memeloop-cloud',
  accountId: 'account',
  subjectPeerId: 'paired-phone',
  allowedPeerIds: ['desktop'],
  protocols: ['/memeloop/rpc/2.0.0'],
  rpcMethodScope: { mode: 'ids', ids: [WORKSPACE_IMPORT_RPC_METHODS.list] },
  conversationScope: { mode: 'all' },
  definitionScope: { mode: 'all' },
  issuedAt: 1,
  expiresAt: 1000,
  signature: 'verified-by-transport',
};

describe('trusted device workspace import RPC', () => {
  it('returns only main-wiki catalogue metadata, never paths or credentials', async () => {
    const f = fixture([
      workspace(),
      workspace({ id: 'sub', isSubWiki: true, mainWikiID: 'wiki-main' }),
      { id: 'agent', name: 'Agent' } as IWorkspace,
      workspace({ id: 'disabled', enableHTTPAPI: false }),
      workspace({ id: 'sleeping', hibernated: true }),
      workspace({ id: 'missing-token', authToken: undefined }),
    ]);
    const result = await f.call(WORKSPACE_IMPORT_RPC_METHODS.list);
    expect(result).toEqual({
      version: 1,
      workspaces: [
        { workspaceId: 'wiki-main', workspaceName: '知识库', syncType: 'git', available: true },
        { workspaceId: 'disabled', workspaceName: '知识库', syncType: 'git', available: false, reason: 'http-api-disabled' },
        { workspaceId: 'sleeping', workspaceName: '知识库', syncType: 'git', available: false, reason: 'hibernated' },
        { workspaceId: 'missing-token', workspaceName: '知识库', syncType: 'git', available: false, reason: 'token-not-configured' },
      ],
    });
    expect(JSON.stringify(result)).not.toMatch(/workspace-secret|C:\/|private|authToken/);
    expect(f.options.getBaseUrl).not.toHaveBeenCalled();
    expect(f.options.authorize).toHaveBeenCalledTimes(2);
  });

  it('returns the existing Git QR fields, correct custom header, and linked sub-workspaces', async () => {
    const f = fixture();
    f.options.workspaceService.getSubWorkspacesAsList.mockResolvedValue([
      workspace({ id: 'sub', name: 'Sub wiki', isSubWiki: true, mainWikiID: 'wiki-main' }),
      workspace({ id: 'other', isSubWiki: true, mainWikiID: 'another-main' }),
    ]);
    await expect(f.call(WORKSPACE_IMPORT_RPC_METHODS.getImportData, { version: 1, workspaceId: 'wiki-main' })).resolves.toEqual({
      baseUrl: 'http://192.168.1.20:5212',
      workspaceId: 'wiki-main',
      workspaceName: '知识库',
      token: 'workspace-secret',
      tokenAuthHeaderName: 'x-tidgi-auth-token-workspace-secret',
      tokenAuthHeaderValue: 'Local user',
      subWorkspaces: [{ id: 'sub', name: 'Sub wiki', mainWikiID: 'wiki-main' }],
    });
  });

  it('returns the existing HTML QR fields over the configured HTTPS address', async () => {
    const f = fixture([workspace({ workspaceType: WorkspaceType.html, readOnlyMode: true })]);
    f.options.getBaseUrl.mockResolvedValue('https://192.168.1.20:5212/');
    await expect(f.call(WORKSPACE_IMPORT_RPC_METHODS.getImportData, { version: 1, workspaceId: 'wiki-main' })).resolves.toEqual({
      baseUrl: 'https://192.168.1.20:5212',
      workspaceId: 'wiki-main',
      workspaceName: '知识库',
      syncType: 'html',
      htmlUrl: 'https://192.168.1.20:5212/tidgi-html-sync/file',
      readOnly: true,
      tokenAuthHeaderName: 'x-tidgi-auth-token-workspace-secret',
      tokenAuthHeaderValue: 'Local user',
    });
    expect(f.options.workspaceService.getSubWorkspacesAsList).not.toHaveBeenCalled();
  });

  it('does not expose stale configured credentials when token authentication is disabled', async () => {
    const f = fixture([workspace({ tokenAuth: false })]);
    const result = await f.call(WORKSPACE_IMPORT_RPC_METHODS.getImportData, { version: 1, workspaceId: 'wiki-main' });
    expect(result).toEqual({ baseUrl: 'http://192.168.1.20:5212', workspaceId: 'wiki-main', workspaceName: '知识库', subWorkspaces: [] });
    expect(f.options.getUserName).not.toHaveBeenCalled();
  });

  it('rejects untrusted peers before accessing the directory or workspace', async () => {
    const f = fixture();
    f.options.authorize.mockResolvedValue(false);
    await expect(f.call(WORKSPACE_IMPORT_RPC_METHODS.list)).rejects.toThrow('rpc_permission_denied');
    await expect(f.call(WORKSPACE_IMPORT_RPC_METHODS.getImportData, { version: 1, workspaceId: 'wiki-main' })).rejects.toThrow('rpc_permission_denied');
    expect(f.options.workspaceService.getWorkspacesAsList).not.toHaveBeenCalled();
    expect(f.options.workspaceService.get).not.toHaveBeenCalled();
  });

  it('honors method-scoped Cloud grants even for a trusted transport peer', async () => {
    const f = fixture();
    await expect(f.call(WORKSPACE_IMPORT_RPC_METHODS.list, { version: 1 }, { presentedGrant: grant })).resolves.toHaveProperty('version', 1);
    await expect(f.call(WORKSPACE_IMPORT_RPC_METHODS.getImportData, { version: 1, workspaceId: 'wiki-main' }, { presentedGrant: grant })).rejects.toThrow('rpc_permission_denied');
    expect(f.options.workspaceService.get).not.toHaveBeenCalled();
  });

  it('discards pending credential responses if trust is revoked during a read', async () => {
    const f = fixture();
    f.options.getBaseUrl.mockImplementation(async () => {
      f.options.authorize.mockResolvedValue(false);
      return 'http://192.168.1.20:5212';
    });
    await expect(f.call(WORKSPACE_IMPORT_RPC_METHODS.getImportData, { version: 1, workspaceId: 'wiki-main' })).rejects.toThrow('rpc_permission_denied');
  });

  it('does not return data after the authenticated request is cancelled', async () => {
    const f = fixture();
    const controller = new AbortController();
    f.options.getBaseUrl.mockImplementation(async () => {
      controller.abort(new Error('connection-closed'));
      return 'http://192.168.1.20:5212';
    });
    await expect(f.call(WORKSPACE_IMPORT_RPC_METHODS.getImportData, { version: 1, workspaceId: 'wiki-main' }, { signal: controller.signal })).rejects.toThrow('connection-closed');
  });

  it.each([undefined, null, [], { version: 2 }, { version: 1, workspaceId: '' }, { version: 1, workspaceId: 'wiki-main', baseUrl: 'http://attacker' }])(
    'rejects malformed import requests before workspace lookup: %j',
    async parameters => {
      const f = fixture();
      await expect(f.handler({ remotePeerId: 'paired-phone', method: WORKSPACE_IMPORT_RPC_METHODS.getImportData, parameters })).rejects.toThrow('workspace_rpc_invalid_request');
      expect(f.options.workspaceService.get).not.toHaveBeenCalled();
    },
  );

  it.each([{ enableHTTPAPI: false }, { hibernated: true }, { authToken: undefined }])('refuses unavailable workspace imports: %j', async overrides => {
    const f = fixture([workspace(overrides)]);
    await expect(f.call(WORKSPACE_IMPORT_RPC_METHODS.getImportData, { version: 1, workspaceId: 'wiki-main' })).rejects.toThrow('workspace_import_unavailable');
    expect(f.options.getBaseUrl).not.toHaveBeenCalled();
  });

  it.each(['missing', 'sub', 'agent'])('refuses nonexistent or non-importable workspace IDs: %s', async workspaceId => {
    const f = fixture([workspace({ id: 'sub', isSubWiki: true }), { id: 'agent', name: 'Agent' } as IWorkspace]);
    await expect(f.call(WORKSPACE_IMPORT_RPC_METHODS.getImportData, { version: 1, workspaceId })).rejects.toThrow('workspace_import_not_found');
  });

  it.each(['file:///C:/private/wiki', 'http://127.0.0.1:5212', 'http://user:pass@192.168.1.20:5212'])('refuses unusable remote address: %s', async address => {
    const f = fixture();
    f.options.getBaseUrl.mockResolvedValue(address);
    await expect(f.call(WORKSPACE_IMPORT_RPC_METHODS.getImportData, { version: 1, workspaceId: 'wiki-main' })).rejects.toThrow('workspace_import_no_network_address');
  });

  it('preserves existing Agent RPC dispatch unchanged', async () => {
    const f = fixture();
    await expect(f.call('memeloop.chat.getMainConversation', {})).resolves.toEqual({ existingAgentRpc: true });
    expect(f.next).toHaveBeenCalledOnce();
    expect(f.options.authorize).not.toHaveBeenCalled();
  });
});
