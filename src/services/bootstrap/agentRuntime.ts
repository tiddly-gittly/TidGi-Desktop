import { WikiChannel } from '@/constants/channels';
import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { createDesktopImageToolHost } from '@services/agentInstance/runtime/imageTools';
import { createDesktopModelSource } from '@services/agentInstance/runtime/runtime';
import { createWikiConversationModelHost } from '@services/agentInstance/wikiExtensions/providersHost';
import type { IAuthenticationService } from '@services/auth/interface';
import { container } from '@services/container';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import { wikiGitWorkspaceSource } from '@services/deviceNetwork/wikiGit';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import { logger } from '@services/libs/log';
import type { IPreferenceService } from '@services/preferences/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiService } from '@services/wiki/interface';
import { isWikiWorkspace, type IWorkspaceService } from '@services/workspaces/interface';
import { createAgentRuntimeDeviceRpcHandler, type DeviceCapabilities } from 'memeloop';
import { isConversationToolsRpcMethod, isScriptToolsRpcMethod, listExecutionModelAccounts } from 'memeloop/device-network';
import { createDesktopConversationModelParameters } from './conversationModelParameters';
import { createDesktopScheduledTaskRpcHandler } from './scheduledTaskRpcStore';
import { getWorkspaceImportBaseUrl } from './workspaceImportAddress';
import { createDesktopWorkspaceImportRpcHandler } from './workspaceImportRpc';

const emptyCapabilities: DeviceCapabilities = {
  tools: [],
  mcpServers: [],
  hasWiki: false,
  agentLoop: false,
  imChannels: [],
  wikis: [],
};

export interface InitializeAgentServicesOptions {
  agentDefinitionService: IAgentDefinitionService;
  agentInstanceService: IAgentInstanceService;
  deviceNetworkService: IDeviceNetworkService;
  wikiService: IWikiService;
  workspaceService: IWorkspaceService;
  preferenceService: IPreferenceService;
}

export async function initializeAgentServices(options: InitializeAgentServicesOptions): Promise<void> {
  const { agentDefinitionService, agentInstanceService, deviceNetworkService, wikiService, workspaceService, preferenceService } = options;

  await agentDefinitionService.initialize();
  await agentInstanceService.initialize();

  const identity = await deviceNetworkService.getLocalIdentity();
  const durableRuntime = await agentInstanceService.getDurableAgentRuntime();

  const externalAPIService = container.get<IExternalAPIService>(serviceIdentifier.ExternalAPI);
  const modelSource = createDesktopModelSource(externalAPIService);
  const agentRpcHandler = createAgentRuntimeDeviceRpcHandler({
    listExecutionModels: (remotePeerId, signal) =>
      listExecutionModelAccounts(deviceNetworkService, remotePeerId, {
        listAccounts: modelSource.listAccounts,
        isSharedWith: async peerId => (await deviceNetworkService.listModelSharingPeers()).includes(peerId),
      }, signal),
    runtime: {
      createAgent: async input => {
        const materialized = await agentInstanceService.ensureAgentConversation(input.definitionId, input.conversationId);
        return durableRuntime.createAgent({ ...input, conversationId: materialized.conversationId });
      },
      sendMessage: input => durableRuntime.sendMessage(input),
      getConversationToolGroups: conversationId => durableRuntime.getConversationToolGroups(conversationId),
      continueConversation: input => durableRuntime.continueConversation(input),
      getRunStatus: runId => durableRuntime.getRunStatus(runId),
      cancelRun: runId => agentInstanceService.cancelAgentRun(runId),
    },
    storage: agentInstanceService,
    conversationEditing: agentInstanceService,
    conversationInbox: {
      deliver: input => agentInstanceService.deliverConversationMention(input),
      send: input => agentInstanceService.sendConversationInbox(input),
      search: async ({ query, limit, signal }) => {
        signal?.throwIfAborted();
        const items = await agentInstanceService.searchMentionableConversations(query, limit);
        signal?.throwIfAborted();
        return items;
      },
    },
    imageTools: createDesktopImageToolHost({ externalAPIService, agentInstanceService }),
    goals: agentInstanceService.getGoalClient(),
    conversationWorkflowCapabilities: {
      get: async conversationId => {
        const { goal, sendModes, defaultSendMode } = await agentInstanceService.getConversationWorkflowCapabilities(conversationId);
        return { goal: goal === true, ...(sendModes && { sendModes }), ...(defaultSendMode && { defaultSendMode }) };
      },
    },
    conversationModelParameters: createDesktopConversationModelParameters({
      deviceNetworkService,
      agentInstanceService,
      agentDefinitionService,
      externalAPIService,
    }),
    promptPreview: {
      prepare: input => agentInstanceService.preparePromptPreviewExecutionModelRequest(input),
      getAuditPage: input => agentInstanceService.getPromptPreviewAuditPage(input),
      getAuditDetail: input => agentInstanceService.getPromptPreviewAuditDetail(input),
      release: input => agentInstanceService.releasePromptPreviewAuditSession(input),
      cancel: input => agentInstanceService.cancelPromptPreview(input.requestId, input.conversationId),
      getSessionConversationId: (sessionId, revision) => agentInstanceService.getPromptPreviewSessionConversationId(sessionId, revision),
    },
    getMainConversationId: async () => (await preferenceService.get('mainAgentConversationId')) || null,
    setMainConversationId: conversationId => preferenceService.set('mainAgentConversationId', conversationId),
    scheduledTaskHandler: createDesktopScheduledTaskRpcHandler(agentInstanceService, identity.peerId),
    backgroundTasks: agentInstanceService.getBackgroundTaskHost(),
    retryTurn: (request, requestPeerId) => durableRuntime.retryTurn({ ...request, requestPeerId }),
    getAgentDefinitions: () => agentDefinitionService.getAgentDefs(),
    localNodeId: identity.peerId,
    authorize: request => deviceNetworkService.authorizeAgentRpc(request),
  });
  deviceNetworkService.configureRuntime({
    ...wikiGitWorkspaceSource(workspaceService, wikiService),
    modelSource: { ...modelSource, conversation: createWikiConversationModelHost(agentInstanceService, deviceNetworkService, externalAPIService) },
    buildCapabilities: async () => buildDeviceNetworkCapabilities(workspaceService),
    syncStorage: agentInstanceService,
    rpcHandler: createDesktopWorkspaceImportRpcHandler({
      workspaceService,
      authorize: request => deviceNetworkService.authorizeAgentRpc(request),
      getBaseUrl: (workspace, request) => getWorkspaceImportBaseUrl(workspace, request.remoteMultiaddr, request.signal),
      getUserName: workspace => container.get<IAuthenticationService>(serviceIdentifier.Authentication).getUserName(workspace),
    }, request => {
      if (isScriptToolsRpcMethod(request.method)) return agentInstanceService.getPairedToolRpcHandler()(request);
      if (isConversationToolsRpcMethod(request.method)) return agentInstanceService.getWikiToolRpcHandler()(request);
      return agentRpcHandler(request);
    }),
  });

  await initializeTemplateBackends(agentDefinitionService, wikiService, workspaceService);
  await agentInstanceService.restoreGoals();
}

/**
 * Agent conversations are a disposable cache boundary. A stale or damaged
 * agent database must not prevent Wiki, Preferences, or the database cleanup
 * control from starting. The user can delete the cache in Preferences and
 * restart the app to re-enable Agent services.
 */
export async function initializeAgentServicesSafely(): Promise<boolean> {
  return initializeAgentServicesSafelyWithServices({
    agentDefinitionService: container.get<IAgentDefinitionService>(serviceIdentifier.AgentDefinition),
    agentInstanceService: container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance),
    deviceNetworkService: container.get<IDeviceNetworkService>(serviceIdentifier.DeviceNetwork),
    wikiService: container.get<IWikiService>(serviceIdentifier.Wiki),
    workspaceService: container.get<IWorkspaceService>(serviceIdentifier.Workspace),
    preferenceService: container.get<IPreferenceService>(serviceIdentifier.Preference),
  });
}

/** Test seam for validating failure containment without mutating the global service container. */
export async function initializeAgentServicesSafelyWithServices(options: InitializeAgentServicesOptions): Promise<boolean> {
  try {
    await initializeAgentServices(options);
    return true;
  } catch (error) {
    logger.error('Agent services unavailable; continuing without Agent runtime so the cache can be cleared in Preferences', {
      error,
    });
    return false;
  }
}

async function buildDeviceNetworkCapabilities(workspaceService: IWorkspaceService): Promise<DeviceCapabilities> {
  const wikiPaths: Array<{ wikiId: string; title?: string; pathHint?: string }> = [];
  const workspaces = await workspaceService.getWorkspacesAsList();
  for (const workspace of workspaces) {
    if (isWikiWorkspace(workspace)) {
      wikiPaths.push({
        wikiId: workspace.id ?? workspace.name ?? 'default',
        title: workspace.name,
        pathHint: workspace.wikiFolderLocation,
      });
    }
  }
  return {
    ...emptyCapabilities,
    agentLoop: true,
    hasWiki: wikiPaths.length > 0,
    wikis: wikiPaths,
  };
}

async function initializeTemplateBackends(
  agentDefinitionService: IAgentDefinitionService,
  wikiService: IWikiService,
  workspaceService: IWorkspaceService,
): Promise<void> {
  agentDefinitionService.configureTemplateSource?.(async () => {
    const templates = [];
    const workspaces = await workspaceService.getWorkspacesAsList();
    const activeMain = workspaces.filter((workspace) => isWikiWorkspace(workspace) && workspace.active && !workspace.isSubWiki);

    for (const workspace of activeMain) {
      try {
        const tiddlers = await wikiService.wikiOperationInServer(
          WikiChannel.getTiddlersAsJson,
          workspace.id,
          ['[tag[$:/tags/AI/Template]]'],
        ) as unknown[];
        if (Array.isArray(tiddlers)) {
          templates.push(...tiddlers.map(tiddler => ({ tiddler, workspaceName: workspace.name })));
        }
      } catch (error: unknown) {
        // A single unavailable workspace should not prevent other templates
        // from loading, but retain the diagnostic for troubleshooting.
        logger.warn('Failed to read agent templates from workspace', {
          error,
          workspaceID: workspace.id,
        });
      }
    }
    return templates;
  });
}
