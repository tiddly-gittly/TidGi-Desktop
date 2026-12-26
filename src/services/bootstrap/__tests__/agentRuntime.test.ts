import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import * as conversationAvatar from '@services/agentInstance/conversationAvatar';
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import type { IPreferenceService } from '@services/preferences/interface';
import type { IWikiService } from '@services/wiki/interface';
import type { IWikiWorkspace, IWorkspaceService } from '@services/workspaces/interface';
import { describe, expect, it, vi } from 'vitest';
import { initializeAgentServicesSafelyWithServices } from '../agentRuntime';

function createOptions() {
  const durableRuntime = {
    createAgent: vi.fn().mockResolvedValue({ conversationId: 'conversation-1' }),
    sendMessage: vi.fn().mockResolvedValue({ runId: 'run-1', conversationId: 'conversation-1' }),
    getRunStatus: vi.fn().mockResolvedValue(undefined),
    cancelRun: vi.fn().mockResolvedValue(false),
    retryTurn: vi.fn().mockResolvedValue({ runId: 'retry-run-1', conversationId: 'conversation-1' }),
  };
  return {
    durableRuntime,
    agentDefinitionService: {
      initialize: vi.fn().mockResolvedValue(undefined),
      getAgentDefs: vi.fn().mockResolvedValue([]),
    } as unknown as IAgentDefinitionService,
    agentInstanceService: {
      initialize: vi.fn().mockResolvedValue(undefined),
      sendMsgToAgent: vi.fn().mockResolvedValue(undefined),
      ensureAgentConversation: vi.fn().mockImplementation(async (_definitionId: string, conversationId?: string) => ({
        conversationId: conversationId ?? 'conversation-1',
      })),
      getDurableAgentRuntime: vi.fn().mockResolvedValue(durableRuntime),
      getBackgroundTaskHost: vi.fn().mockReturnValue({ list: vi.fn().mockResolvedValue({ items: [] }) }),
      getGoalClient: vi.fn().mockReturnValue({
        get: vi.fn().mockResolvedValue(null),
        start: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
        complete: vi.fn(),
      }),
      restoreGoals: vi.fn().mockResolvedValue(undefined),
      deliverConversationMention: vi.fn().mockResolvedValue(undefined),
      sendConversationInbox: vi.fn().mockResolvedValue(undefined),
      searchMentionableConversations: vi.fn().mockResolvedValue([{ conversationId: 'target', title: 'Target' }]),
      uploadAgentAvatar: vi.fn().mockResolvedValue({ avatarUrl: 'data:image/png;base64,AQ==' }),
      getConversationMeta: vi.fn().mockResolvedValue({
        conversationId: 'conversation-1',
        originNodeId: 'test-peer',
        title: 'Main',
        definitionId: 'assistant',
        lastMessagePreview: '',
        lastMessageTimestamp: 1,
        messageCount: 0,
        originClock: 1,
        isUserInitiated: true,
      }),
    } as unknown as IAgentInstanceService,
    deviceNetworkService: {
      getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'test-peer' }),
      authorizeAgentRpc: vi.fn().mockImplementation(async ({ remotePeerId }: { remotePeerId: string }) => remotePeerId === 'remote-peer'),
      configureRuntime: vi.fn(),
    } as unknown as IDeviceNetworkService,
    wikiService: {} as IWikiService,
    workspaceService: {
      getWorkspacesAsList: vi.fn().mockResolvedValue([]),
    } as unknown as IWorkspaceService,
    preferenceService: {
      get: vi.fn().mockResolvedValue('conversation-1'),
      set: vi.fn().mockResolvedValue(undefined),
    } as unknown as IPreferenceService,
  };
}

describe('initializeAgentServicesSafely', () => {
  it('keeps app startup available when a damaged Meme Loop database cannot synchronize', async () => {
    const options = createOptions();
    vi.mocked(options.agentDefinitionService.initialize).mockRejectedValue(
      new Error('NOT NULL constraint failed: temporary_agent_instance_messages.messageId'),
    );

    await expect(initializeAgentServicesSafelyWithServices(options)).resolves.toBe(false);
    expect(options.agentInstanceService.initialize).not.toHaveBeenCalled();
    expect(options.deviceNetworkService.configureRuntime).not.toHaveBeenCalled();
  });

  it('configures the runtime after successful Agent initialization', async () => {
    const options = createOptions();

    await expect(initializeAgentServicesSafelyWithServices(options)).resolves.toBe(true);
    expect(options.agentDefinitionService.initialize).toHaveBeenCalledOnce();
    expect(options.agentInstanceService.initialize).toHaveBeenCalledOnce();
    expect(options.agentInstanceService.getDurableAgentRuntime).toHaveBeenCalledOnce();
    expect(options.agentInstanceService.getBackgroundTaskHost).toHaveBeenCalledOnce();
    expect(options.deviceNetworkService.configureRuntime).toHaveBeenCalledOnce();
    expect(options.agentInstanceService.restoreGoals).toHaveBeenCalledOnce();
    expect(vi.mocked(options.deviceNetworkService.configureRuntime).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(options.agentInstanceService.restoreGoals).mock.invocationCallOrder[0]);
  });

  it('resolves the explicitly selected main conversation through the production handler', async () => {
    const options = createOptions();
    await expect(initializeAgentServicesSafelyWithServices(options)).resolves.toBe(true);
    const [runtimeOptions] = vi.mocked(options.deviceNetworkService.configureRuntime).mock.calls[0];

    await expect(
      runtimeOptions.rpcHandler?.({
        remotePeerId: 'remote-peer',
        method: 'memeloop.chat.getMainConversation',
        parameters: {},
        presentedGrant: {
          issuer: 'memeloop-cloud',
          accountId: 'account-1',
          subjectPeerId: 'remote-peer',
          allowedPeerIds: ['test-peer'],
          protocols: ['/memeloop/rpc/2.0.0'],
          rpcMethodScope: { mode: 'all' },
          conversationScope: { mode: 'all' },
          definitionScope: { mode: 'all' },
          issuedAt: 1,
          expiresAt: 1000,
          signature: 'verified-by-transport',
        },
      }),
    ).resolves.toMatchObject({ conversation: { conversationId: 'conversation-1' } });
    expect(options.preferenceService.get).toHaveBeenCalledWith('mainAgentConversationId');
  });

  it('allows paired main-history reads without a cloud grant and rejects a removed peer', async () => {
    const options = createOptions();
    await initializeAgentServicesSafelyWithServices(options);
    const [runtimeOptions] = vi.mocked(options.deviceNetworkService.configureRuntime).mock.calls[0];
    const request = {
      remotePeerId: 'remote-peer',
      method: 'memeloop.chat.getMainConversation',
      parameters: {},
    };
    await expect(runtimeOptions.rpcHandler?.(request)).resolves.toMatchObject({
      conversation: { conversationId: 'conversation-1' },
    });
    vi.mocked(options.deviceNetworkService.authorizeAgentRpc).mockResolvedValue(false);
    await expect(runtimeOptions.rpcHandler?.(request)).rejects.toThrow('rpc_permission_denied');
  });

  it('routes goal reads through the paired-device authorizer and the same desktop coordinator', async () => {
    const options = createOptions();
    await initializeAgentServicesSafelyWithServices(options);
    const [runtimeOptions] = vi.mocked(options.deviceNetworkService.configureRuntime).mock.calls[0];
    const goals = options.agentInstanceService.getGoalClient();
    const request = {
      remotePeerId: 'remote-peer',
      method: 'memeloop.goal.get',
      parameters: { conversationId: 'conversation-1' },
    };
    await expect(runtimeOptions.rpcHandler?.(request)).resolves.toBeNull();
    expect(goals.get).toHaveBeenCalledWith('conversation-1');
    vi.mocked(options.deviceNetworkService.authorizeAgentRpc).mockResolvedValue(false);
    await expect(runtimeOptions.rpcHandler?.(request)).rejects.toThrow('rpc_permission_denied');
    expect(goals.get).toHaveBeenCalledTimes(1);
  });
  it('exposes paired inbox search, UI mentions, direct delivery, and avatar upload through the existing services', async () => {
    const options = createOptions();
    const thumbnail = vi.spyOn(conversationAvatar, 'createAvatarThumbnail').mockReturnValue('data:image/png;base64,AQ==');
    const avatar = { contentHash: 'sha256:' + 'a'.repeat(64), filename: 'avatar.png', mimeType: 'image/png', size: 68 };
    vi.mocked(options.agentInstanceService.getConversationMeta).mockImplementation(async id => ({
      conversationId: id,
      originNodeId: 'test-peer',
      title: id,
      definitionId: 'assistant',
      lastMessagePreview: '',
      lastMessageTimestamp: 1,
      messageCount: 0,
      originClock: 1,
      isUserInitiated: true,
      avatar,
    }));
    await initializeAgentServicesSafelyWithServices(options);
    const [runtimeOptions] = vi.mocked(options.deviceNetworkService.configureRuntime).mock.calls[0];
    const rpc = (method: string, parameters: unknown) => runtimeOptions.rpcHandler!({ remotePeerId: 'remote-peer', method, parameters });
    await expect(rpc('memeloop.chat.searchMentionableConversations', { conversationId: 'conversation-1', query: 'Tar', limit: 5 }))
      .resolves.toEqual({ conversationId: 'conversation-1', items: [{ conversationId: 'target', title: 'Target' }] });
    expect(options.agentInstanceService.searchMentionableConversations).toHaveBeenCalledWith('Tar', 5);
    const mention = { conversationId: 'conversation-1', requestId: 'request-1', recipientConversationIds: ['target'], text: 'Please review' };
    await expect(rpc('memeloop.chat.deliverConversationMention', mention)).resolves.toEqual({ conversationId: 'conversation-1', requestId: 'request-1' });
    expect(options.agentInstanceService.deliverConversationMention).toHaveBeenCalledWith({
      sourceConversationId: 'conversation-1',
      requestId: 'request-1',
      recipientConversationIds: ['target'],
      text: 'Please review',
    });
    await rpc('memeloop.chat.sendConversationInbox', { conversationId: 'conversation-1', targetConversationId: 'target', deliveryId: 'send-1', messageIds: ['message-1'] });
    expect(options.agentInstanceService.sendConversationInbox).toHaveBeenCalledWith(
      expect.objectContaining({ sourceConversationId: 'conversation-1', targetConversationId: 'target', deliveryId: 'send-1' }),
    );
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXFkAAAAASUVORK5CYII=';
    await expect(rpc('memeloop.chat.setConversationAvatar', { conversationId: 'conversation-1', data, encoding: 'base64' })).resolves.toEqual({
      conversationId: 'conversation-1',
      avatar,
    });
    expect(options.agentInstanceService.uploadAgentAvatar).toHaveBeenCalledWith('conversation-1', 'data:image/png;base64,AQ==');
    expect(options.durableRuntime.sendMessage).not.toHaveBeenCalled();
    vi.mocked(options.deviceNetworkService.authorizeAgentRpc).mockResolvedValue(false);
    await expect(rpc('memeloop.chat.deliverConversationMention', mention)).rejects.toThrow('permission_denied');
    expect(options.agentInstanceService.deliverConversationMention).toHaveBeenCalledTimes(1);
    thumbnail.mockRestore();
  });
  it('routes trusted workspace discovery through the configured production RPC handler', async () => {
    const options = createOptions();
    vi.mocked(options.workspaceService.getWorkspacesAsList).mockResolvedValue([
      { id: 'wiki-main', name: 'My wiki', wikiFolderLocation: 'C:/private/wiki', enableHTTPAPI: true, tokenAuth: true, authToken: 'secret' } as IWikiWorkspace,
    ]);
    await initializeAgentServicesSafelyWithServices(options);
    const [runtimeOptions] = vi.mocked(options.deviceNetworkService.configureRuntime).mock.calls[0];
    const request = { remotePeerId: 'remote-peer', method: 'tidgi.workspaces.list', parameters: { version: 1 } };
    await expect(runtimeOptions.rpcHandler!(request)).resolves.toEqual({
      version: 1,
      workspaces: [{ workspaceId: 'wiki-main', workspaceName: 'My wiki', syncType: 'git', available: true }],
    });
    vi.mocked(options.deviceNetworkService.authorizeAgentRpc).mockResolvedValue(false);
    await expect(runtimeOptions.rpcHandler!(request)).rejects.toThrow('rpc_permission_denied');
  });
});
