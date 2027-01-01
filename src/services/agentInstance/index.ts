import { inject, injectable } from 'inversify';
import type { MessageDetailPageRequest, MessageDetailTextPage } from 'memeloop/conversation';
import { createAgentDeviceRpcClient, ensureLocalAttachment } from 'memeloop/device-network';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { BehaviorSubject, from, Observable, Subject, type Subscription, switchMap } from 'rxjs';
import { DataSource, type EntityManager, In, Repository } from 'typeorm';
import { createDesktopConversationInbox, searchMentionableConversations } from './conversationInboxHost';
import { conversationToolSelection, saveConversationToolSelection } from './conversationToolSelection';
import { readMessageDetailPage } from './messageDetailQueries';
import type { DesktopConversationInbox } from './runtime/conversationInbox';
import { closeWikiPage, openWikiPage, requestConversationWiki } from './runtime/conversationWiki';
import { DesktopBackgroundTaskStore } from './runtime/DesktopBackgroundTaskStore';
import { createDesktopScheduleHandoff } from './runtime/desktopScheduleHandoff';
import { browsePeer } from './runtime/pairedLocations';
import { resolveConversationPath } from './tools/conversationFolder';

import { USER_DATA_FOLDER } from '@/constants/appPaths';
import { MEME_LOOP_DATABASE_KEY } from '@/constants/database';
import type { IAgentBrowserService } from '@services/agentBrowser/interface';
import { requireIdleChat } from '@services/agentBrowser/switchChatAssistant';
import { getDefaultAgentDefinitionId } from '@services/agentDefinition/defaults';
import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import { isScopedWorkflow } from '@services/agentDefinition/workflowScope';
import type { IAuthenticationService } from '@services/auth/interface';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';

import { withAgentTransaction } from '@services/database/agentTransaction';
import type { IDatabaseService } from '@services/database/interface';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ScheduledTaskEntity } from '@services/database/schema/agent';
import { ConversationForkEntity, ConversationWorkspaceChoiceEntity } from '@services/database/schema/conversationEditing';
import { AgentRunStateEntity, ConversationMetadataFieldEntity, ConversationTimelineStateEntity } from '@services/database/schema/conversationEvent';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import type { IGitService } from '@services/git/interface';
import { logger } from '@services/libs/log';
import type { IPreferenceService } from '@services/preferences/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiService } from '@services/wiki/interface';
import type { IWorkspaceService } from '@services/workspaces/interface';
import { isWikiWorkspace } from '@services/workspaces/interface';
import {
  AGENT_RUN_ERROR_MESSAGE_KEYS,
  type AgentCommittedAttachment,
  type AgentConversationMessagePage,
  type AgentConversationMessagePageOptions,
  type AgentConversationMessageProjection,
  type AgentConversationMessageWindowRequest,
  type AgentConversationMessageWindowResult,
  agentConversationPageOptionsToStorage,
  type AgentConversationUpdate,
  agentConversationWindowRequestToStorage,
  type AgentDefinition,
  type AgentDeviceRpcDeleteTurnRequest,
  type AgentDeviceRpcDeleteTurnResponse,
  type AgentDeviceRpcGetTurnDetailRequest,
  type AgentDeviceRpcGetTurnDetailResponse,
  agentDeviceRpcPendingUserMessageFromChatMessage,
  type AgentDeviceRpcRetryTurnRequest,
  type AgentDeviceRpcRetryTurnResponse,
  type AgentDeviceRpcRunTurnRequest,
  type AgentHeartbeatConfig,
  type AgentInstanceLatestStatus,
  type AgentInstanceMeta,
  type AgentInstanceMetadata,
  type AgentInstanceMetadataUpdate,
  type AgentInstanceState,
  type AgentManagementCallOptions,
  type AgentModelConfig,
  type AgentRunError,
  AgentRunFailure,
  type AgentRuntimeView,
  assertAgentModelConfig,
  assertPersonaContributions,
  assertToolPolicy,
  type AttachmentReference,
  BackgroundTaskService,
  type ChatMessage,
  type CompactionCandidatePage,
  conversationBranchIdentity,
  type ConversationEvent,
  type ConversationEventDraft,
  type ConversationEventPage,
  conversationEventToMessage,
  type ConversationFullContentMessagePage,
  type ConversationLifecycle,
  conversationLifecycleChange,
  type ConversationListPage,
  type ConversationListPageCallOptions,
  type ConversationMessageDetailRange,
  type ConversationMessageIdentity,
  type ConversationMessagePage,
  type ConversationMessageWindowResult,
  type ConversationMeta,
  type ConversationResource,
  type ConversationTimelinePage,
  type ConversationTimelinePageCallOptions,
  createAgentRunError,
  createBackgroundNode,
  createConversationBranchReplacement,
  type CreateScheduledTaskInput,
  deduplicateConversationResources,
  extractAgentRunError,
  type GetCompactionCandidatePageOptions,
  type GetConversationEventPageOptions,
  type GetConversationListPageOptions,
  type GetConversationMessageWindowAroundOptions,
  type GetConversationTimelinePageOptions,
  type GetFullContentMessagePageOptions,
  type GetMessagePageOptions,
  type GetRetainedCompactionControlsOptions,
  type GoalClient,
  GoalCoordinator,
  isConversationResourceList,
  lifecycleConversationIds,
  type ListScheduledTasksOptions,
  type MemeLoopRunHandle,
  type MemeLoopRunStatus,
  type MemeLoopRuntime,
  messageToConversationEvent,
  type MessageVersionFrontier,
  type MessageVersionFrontierCursor,
  type MessageVersionFrontierPage,
  PORTABLE_LLM_REQUEST_LIMITS,
  projectConversationMessageForList,
  projectTransientConversationMessageForList,
  type PromptPreviewAuditDetailChunk,
  type PromptPreviewAuditDetailRequest,
  type PromptPreviewAuditPage,
  type PromptPreviewAuditPageRequest,
  type PromptPreviewAuditReleaseRequest,
  type PromptPreviewPreparedExecution,
  type PromptPreviewPrepareRequest,
  type RemoteAgentExecuteRequest,
  resolveAgentLoopCapabilities,
  resolveAgentModelConfig,
  resolveAgentToolLoopTerminalState,
  resolvePromptSource,
  type RetainedCompactionControlPage,
  type ScheduledTask,
  type ScheduledTaskPage,
  type ScheduledTaskRpcScopedTaskRequest,
  type ScheduledTaskRpcUpdatePatch,
  storagePageToAgentConversationPage,
  storageWindowToAgentConversationWindow,
  type ToolApprovalResolution,
} from 'memeloop';
import { AttachmentPrefetch } from './attachmentPrefetch';
import type { ReadDesktopAgentAttachmentChunkInput, SaveDesktopAgentAttachmentInput } from './attachmentUploadProtocol';
import {
  type BeginDesktopAttachmentUploadInput,
  type DesktopAttachmentUploadScope,
  DesktopAttachmentUploadStore,
  type WriteDesktopAttachmentChunkInput,
} from './attachmentUploadStore';
import { hydrateConversationAvatar, setConversationAvatar } from './conversationAvatar';
import * as editingStore from './conversationEditingStore';
import { changedConversationIdentities, type ConversationIdentityPatch, hydrateConversationIdentity, updateConversationIdentityFromTool } from './conversationIdentity';
import { localLifecycle } from './conversationLifecycle';
import { DesktopAgentRunStateStore } from './runtime/agentRunStateStore';
import { DesktopGoalStore } from './runtime/goalStore';
import { observeRun, waitForTerminalRun } from './runtime/observeRun';
import { saveArtifactToDisk } from './saveArtifactToDisk';
import * as wikiBranches from './wikiBranchSubmission';
import { createWikiToolRuntime } from './wikiExtensions/runtime';

import * as repo from './agentRepository';
import * as conversationEventQueries from './conversationEventQueries';
import * as conversationEventStore from './conversationEventStore';
import * as conversationListQueries from './conversationListQueries';
import { observeConversationListUpdates } from './conversationListUpdates';
import * as conversationMessageQueries from './conversationMessageQueries';
import * as conversationMessageWindowQueries from './conversationMessageWindowQueries';
import { canonicalJson } from './conversationStorageUtilities';
import * as conversationTimelineQueries from './conversationTimelineQueries';
import { generateConversationTitle, writeConversationTitle } from './conversationTitle';
import type { DesktopAgentConfig, DesktopConversationListOptions, DesktopToolCatalog, IAgentInstanceService, RendererAgentRunResult } from './interface';
import { MemeLoopDesktopRuntime } from './runtime/runtime';
import { createAgentDeviceRpcPendingUserMessage } from './runtime/userMessage';
import { desktopBuiltinToolDefinitions } from './tools/builtinToolDefinitions';
import { cleanupMCPClient } from './tools/modelContextProtocol';
import { startHeartbeat, stopHeartbeat } from './tools/scheduledTaskManager';
import {
  addTask as stmAddTask,
  cancelTasksForAgent,
  getActiveTasks as stmGetActiveTasks,
  getCronPreviewDates as stmGetCronPreviewDates,
  getScheduledTaskPageForAgent as stmGetScheduledTaskPageForAgent,
  getTaskByScope as stmGetTaskByScope,
  initScheduledTaskManager,
  removeTask as stmRemoveTask,
  removeTaskScoped as stmRemoveTaskScoped,
  restoreScheduledTasks,
  updateTask as stmUpdateTask,
  updateTaskScoped as stmUpdateTaskScoped,
} from './tools/scheduledTaskManager';
import { defaultWorkflowSendMode, type DesktopConversationWorkflow, type DesktopWorkflow, desktopWorkflowId, desktopWorkflowSettings, hasKnowledgeTools } from './workflowSettings';

/** Share the registry's schema keys, not its implementations. A peer supplies its own group IDs. */
function desktopToolCatalog(groups: string[], remote: boolean): DesktopToolCatalog {
  const callsByGroup: Record<string, string[]> = {};
  for (const { toolId, llmToolSchemas } of desktopBuiltinToolDefinitions) {
    if (remote && !groups.includes(toolId)) continue;
    const calls = Object.keys(llmToolSchemas ?? {});
    if (calls.some(name => name !== toolId)) callsByGroup[toolId] = calls;
  }
  return { remote, groups, ...(Object.keys(callsByGroup).length && { callsByGroup }) };
}

function validateAgentConfig({ contributions, toolPolicy, workflowInputs }: DesktopAgentConfig): void {
  if (contributions !== undefined) assertPersonaContributions(contributions);
  if (toolPolicy !== undefined) assertToolPolicy(toolPolicy);
  if (
    workflowInputs !== undefined && (
      !workflowInputs || typeof workflowInputs !== 'object' || Array.isArray(workflowInputs) ||
      Object.values(workflowInputs).some(value => typeof value !== 'string')
    )
  ) throw new TypeError('Invalid workflow inputs');
}

/**
 * Select the metadata fields sent to the renderer.
 *
 * TypeScript structural types are erased, so an AgentInstanceModel can reach
 * this private boundary with an extra, unbounded `messages` property even
 * though the declared input is AgentRuntimeView. Explicit selection keeps the
 * subscription payload exact without mutating the caller's object.
 */
function projectAgentRuntimeView(agent: AgentRuntimeView): AgentRuntimeView {
  return {
    id: agent.id,
    agentDefId: agent.agentDefId,
    ...(agent.name === undefined ? {} : { name: agent.name }),
    status: agent.status,
    created: agent.created,
    ...(agent.modified === undefined ? {} : { modified: agent.modified }),
    ...(agent.modelConfig == null ? {} : { modelConfig: agent.modelConfig }),
    ...(agent.shortName === undefined ? {} : { shortName: agent.shortName }),
    ...(agent.executionPeerId === undefined ? {} : { executionPeerId: agent.executionPeerId }),
    ...(agent.avatarUrl === undefined ? {} : { avatarUrl: agent.avatarUrl }),
    ...(agent.contributions === undefined ? {} : { contributions: agent.contributions }),
    ...(agent.toolPolicy === undefined ? {} : { toolPolicy: agent.toolPolicy }),
    ...(agent.workflowInputs === undefined ? {} : { workflowInputs: agent.workflowInputs }),
    closed: agent.closed,
    volatile: agent.volatile,
    preview: agent.preview,
    ...(agent.definition === undefined ? {} : { definition: agent.definition }),
  };
}

@injectable()
export class AgentInstanceService implements IAgentInstanceService {
  @inject(serviceIdentifier.Authentication)
  private readonly authentication!: IAuthenticationService;

  @inject(serviceIdentifier.Preference)
  private readonly preferenceService!: IPreferenceService;

  @inject(serviceIdentifier.Database)
  private readonly databaseService!: IDatabaseService;

  @inject(serviceIdentifier.AgentDefinition)
  private readonly agentDefinitionService!: IAgentDefinitionService;

  @inject(serviceIdentifier.AgentBrowser)
  private readonly agentBrowserService!: IAgentBrowserService;

  @inject(serviceIdentifier.ExternalAPI)
  private readonly externalAPIService!: IExternalAPIService;

  @inject(serviceIdentifier.DeviceNetwork)
  private readonly deviceNetworkService!: IDeviceNetworkService;

  @inject(serviceIdentifier.Git)
  private readonly gitService!: IGitService;

  @inject(serviceIdentifier.Workspace)
  private readonly workspaceService!: IWorkspaceService;

  @inject(serviceIdentifier.Wiki)
  private readonly wikiService!: IWikiService;

  private dataSource: DataSource | null = null;
  private conversationInbox: DesktopConversationInbox | undefined;
  private inboxNodeId: string | undefined;
  private agentInstanceRepository: Repository<AgentInstanceEntity> | null = null;
  private agentMessageRepository: Repository<AgentInstanceMessageEntity> | null = null;
  private scheduledTaskRepositoryReady = false;
  private attachmentUploadStore: DesktopAttachmentUploadStore | null = null;
  private attachmentPreferences?: Subscription;
  private readonly prefetch = new AttachmentPrefetch(
    () => {
      const preferences = this.preferenceService.getPreferences();
      return preferences.autoDownloadConversationAttachments ? preferences.attachmentCacheLimitGiB * 1024 ** 3 : 0;
    },
    async (input, signal) => {
      if (!await this.getAttachment(input.reference.contentHash, { signal })) await this.fetchMessageAttachment(input, signal);
    },
    error => logger.debug('Attachment remains available on demand', { error }),
  );

  private agentInstanceSubjects: Map<string, BehaviorSubject<AgentRuntimeView | undefined>> = new Map();
  private statusSubjects: Map<string, BehaviorSubject<AgentInstanceLatestStatus | undefined>> = new Map();
  private conversationSubjects = new Map<string, Subject<AgentConversationUpdate>>();
  private conversationInvalidationWatermarks = new Map<string, { revision: string; totalMessages: number }>();
  private conversationInvalidationQueues = new Map<string, Promise<void>>();

  private memeLoopRuntime: MemeLoopDesktopRuntime | null = null;
  private wikiTools?: ReturnType<typeof createWikiToolRuntime>;
  private goalCoordinator: GoalCoordinator | undefined;
  private backgroundTasks?: BackgroundTaskService;
  private backgroundNode?: ReturnType<typeof createBackgroundNode>;
  private activeDurableRunIds = new Map<string, Set<string>>();
  private durableErrorPersistence = new Map<string, Promise<void>>();

  public async initialize(): Promise<void> {
    try {
      await this.initializeDatabase();
      const executionNodeId = await this.getLocalNodeId();
      this.inboxNodeId = executionNodeId;
      const schedules = createDesktopScheduleHandoff();
      this.backgroundTasks = new BackgroundTaskService({
        store: new DesktopBackgroundTaskStore(this.dataSource!),
        nodeId: executionNodeId,
        deliver: async event => (await this.getDurableAgentRuntime()).deliverBackgroundEvent(event),
        freeze: async (ids, transferId) => {
          const manifest = await schedules.freeze(ids, transferId);
          const runtime = await this.getDurableAgentRuntime();
          for (const id of ids) await runtime.cancelAgent(id);
          return manifest;
        },
        stage: schedules.stage,
        activate: async (ids, transferId) => {
          for (const conversationId of ids) {
            const meta = await this.getConversationMeta(conversationId);
            if (!meta || meta.executionPeerId === executionNodeId) continue;
            await this.appendLocalConversationEvent({
              kind: 'metadataPatch',
              conversationId,
              originNodeId: executionNodeId,
              timestamp: Date.now(),
              eventId: `execution-host:${transferId}:${conversationId}`,
              patch: { executionPeerId: executionNodeId },
            });
          }
          return schedules.activate(ids, transferId);
        },
        onError: error => logger.error('Background task failed', { error }),
      });
      this.backgroundNode = createBackgroundNode({
        service: this.backgroundTasks,
        nodeId: executionNodeId,
        peer: peerId => this.backgroundPeer(peerId),
        owner: async conversationId => {
          const metadata = await this.getConversationMeta(conversationId);
          if (!metadata) return null;
          if (metadata.lifecycle && metadata.lifecycle.state !== 'active') return false;
          return metadata.executionPeerId ?? executionNodeId;
        },
      });
      this.goalCoordinator = new GoalCoordinator({
        store: new DesktopGoalStore(this.dataSource!),
        executionNodeId,
        getRuntime: () => this.getDurableAgentRuntime(),
        supportsGoal: ({ conversationId, definitionId }) => this.getConversationWorkflowCapabilities(conversationId, definitionId),
        onError: error => logger.error('Goal continuation failed', { error }),
      });
      // Recovery must see the terminal receipt reader and restart policy.
      await this.getDurableAgentRuntime();
      await this.backgroundTasks.restore();
      await this.getConversationInbox().restore(error => logger.error('Inbox wake recovery failed', { error }));
      // Restore definition-owned heartbeat timers after the database and runtime are ready.
      await this.restoreBackgroundTasks();
      // Restore unified ScheduledTaskManager tasks
      await this.restoreScheduledTaskManagerTasks();
    } catch (error) {
      logger.error('Failed to initialize agent instance service', { error });
      throw error;
    }
  }

  private async initializeDatabase(): Promise<void> {
    try {
      // Database is already initialized in the agent definition service
      this.dataSource = await this.databaseService.getDatabase(MEME_LOOP_DATABASE_KEY);
      this.agentInstanceRepository = this.dataSource.getRepository(AgentInstanceEntity);
      this.agentMessageRepository = this.dataSource.getRepository(AgentInstanceMessageEntity);
      this.attachmentUploadStore = new DesktopAttachmentUploadStore(path.join(USER_DATA_FOLDER, 'meme-loop-attachments'));
      await this.attachmentUploadStore.initialize();
      let previousLimit: number | undefined;
      this.attachmentPreferences = this.preferenceService.preference$?.subscribe(preferences => {
        if (!preferences) return;
        if (!preferences.autoDownloadConversationAttachments) void this.prefetch.stop();
        if (previousLimit === preferences.attachmentCacheLimitGiB) return;
        previousLimit = preferences.attachmentCacheLimitGiB;
        void this.trimAttachmentCache();
      });

      // Initialize the unified ScheduledTaskManager
      const stmRepo = this.dataSource.getRepository(ScheduledTaskEntity);
      initScheduledTaskManager(stmRepo, this, async () => {
        const identity = await this.deviceNetworkService.getLocalIdentity();
        return { peerId: identity.peerId, deviceName: identity.deviceName };
      });
      this.scheduledTaskRepositoryReady = true;

      logger.debug('AgentInstance repositories initialized');
    } catch (error) {
      logger.error('Failed to initialize agent instance database', { error });
      throw error;
    }
  }

  /**
   * Restore heartbeat timers for active agents after app restart.
   * Heartbeats: read from AgentDefinition.heartbeat for all non-closed instances.
   * One-shot and cron schedules are restored separately by the unified
   * ScheduledTaskManager; this method only restores definition heartbeats.
   */
  private async restoreBackgroundTasks(): Promise<void> {
    if (!this.agentInstanceRepository) return;
    try {
      // Find all non-closed, non-volatile agent instances with their definitions
      const activeInstances = await this.agentInstanceRepository.find({
        where: { closed: false, volatile: false, startupDraft: false },
        relations: { agentDefinition: true },
      });

      let heartbeatsRestored = 0;

      for (const instance of activeInstances) {
        // Restore heartbeat from definition
        const heartbeatConfig = instance.agentDefinition?.heartbeat;
        if (heartbeatConfig?.enabled && (await this.getConversationMeta(instance.id))?.isUserInitiated !== false) {
          startHeartbeat(instance.id, instance.agentDefId, heartbeatConfig, this, { createdBy: 'agent-definition' });
          heartbeatsRestored++;
        }
      }

      if (heartbeatsRestored > 0) {
        logger.info('Background heartbeats restored', { heartbeatsRestored, totalInstances: activeInstances.length });
      }
    } catch (error) {
      logger.error('Failed to restore background tasks', { error });
    }
  }

  /**
   * Restore unified ScheduledTaskManager tasks from DB after app restart.
   */
  private async restoreScheduledTaskManagerTasks(): Promise<void> {
    if (!this.scheduledTaskRepositoryReady || !this.agentInstanceRepository) return;
    try {
      await restoreScheduledTasks(id => this.agentInstanceRepository!.existsBy({ id, closed: false, volatile: false }));
    } catch (error) {
      logger.error('Failed to restore ScheduledTaskManager tasks', { error });
    }
  }

  /**
   * Ensure repositories are initialized
   */
  private ensureRepositories(): void {
    if (!this.agentInstanceRepository || !this.agentMessageRepository) {
      throw new Error('Agent instance repositories not initialized');
    }
  }

  private getAttachmentUploadStore(): DesktopAttachmentUploadStore {
    if (!this.attachmentUploadStore) throw new Error('Agent attachment store not initialized');
    return this.attachmentUploadStore;
  }

  public beginAgentAttachmentUpload(input: BeginDesktopAttachmentUploadInput): Promise<{ uploadId: string }> {
    return this.getAttachmentUploadStore().begin(input);
  }

  public writeAgentAttachmentChunk(input: WriteDesktopAttachmentChunkInput): Promise<{ nextOffset: number }> {
    return this.getAttachmentUploadStore().write(input);
  }

  public async commitAgentAttachmentUpload(input: DesktopAttachmentUploadScope): Promise<AgentCommittedAttachment> {
    return { kind: 'committed', reference: await this.getAttachmentUploadStore().commit(input) };
  }

  public abortAgentAttachmentUpload(input: DesktopAttachmentUploadScope): Promise<void> {
    return this.getAttachmentUploadStore().abort(input);
  }

  public async readAgentAttachmentChunk(input: ReadDesktopAgentAttachmentChunkInput): Promise<Uint8Array | null> {
    if (input.offset === 0 && input.messageId && !await this.getAttachment(input.reference.contentHash)) {
      await this.fetchMessageAttachment({ ...input, messageId: input.messageId });
    }
    await this.assertAgentAttachmentAuthorized(input.conversationId, input.reference, false);
    return this.getAttachmentUploadStore().readRange(input.reference.contentHash, input.offset, input.maxBytes);
  }

  private readonly attachmentSaves = new Map<string, AbortController>();

  private async avatarHashes(): Promise<Set<string>> {
    this.ensureRepositories();
    const fields = await this.dataSource!.getRepository(ConversationMetadataFieldEntity).find({ where: { field: 'avatar' } });
    const hashes = new Set<string>();
    for (const field of fields) {
      const hash = (JSON.parse(field.valueJson) as AttachmentReference | null)?.contentHash;
      if (hash) hashes.add(hash);
    }
    return hashes;
  }

  public async clearAgentAttachmentCache() {
    await this.prefetch.stop();
    return this.getAttachmentUploadStore().clearDownloadedCache(await this.avatarHashes());
  }

  private async trimAttachmentCache(): Promise<void> {
    try {
      const limit = this.preferenceService.getPreferences().attachmentCacheLimitGiB * 1024 ** 3;
      await this.getAttachmentUploadStore().trimDownloadedCache(limit, await this.avatarHashes());
    } catch (error) {
      logger.warn('Could not trim attachment cache', { error });
    }
  }

  public async cancelAgentAttachmentSave(requestId: string): Promise<void> {
    this.attachmentSaves.get(requestId)?.abort();
  }

  public async saveAgentAttachmentAs(input: SaveDesktopAgentAttachmentInput): Promise<void> {
    const { requestId, conversationId, reference } = input;
    if (!requestId || this.attachmentSaves.has(requestId)) throw new Error('invalid_attachment_request');
    const controller = new AbortController();
    const { signal } = controller;
    this.attachmentSaves.set(requestId, controller);
    try {
      await this.attachmentMessageOrigin(input, signal);
      const { dialog } = await import('electron');
      signal.throwIfAborted();
      const result = await dialog.showSaveDialog({ defaultPath: path.basename(reference.filename).replace(/[<>:"/\\|?*]/gu, '_') });
      if (result.canceled || !result.filePath) return;
      signal.throwIfAborted();
      if (!await this.getAttachment(reference.contentHash, { signal })) await this.fetchMessageAttachment(input, signal);
      await this.assertAgentAttachmentAuthorized(conversationId, reference, false);
      const source = await this.getAttachmentUploadStore().getLocalPath(reference.contentHash, { signal });
      if (!source) throw new Error('attachment_unavailable');
      await saveArtifactToDisk(source, result.filePath, reference, signal);
    } finally {
      this.attachmentSaves.delete(requestId);
      if (reference.size > this.preferenceService.getPreferences().attachmentCacheLimitGiB * 1024 ** 3) await this.trimAttachmentCache();
    }
  }

  private async attachmentMessageOrigin(
    { conversationId, messageId, reference }: Omit<SaveDesktopAgentAttachmentInput, 'requestId'>,
    signal?: AbortSignal,
  ): Promise<string> {
    const message = await this.getMessageById(conversationId, messageId, { signal });
    if (
      !message?.parts.some(part =>
        part.type === 'attachment' && part.attachment.contentHash === reference.contentHash &&
        part.attachment.size === reference.size && part.attachment.filename === reference.filename && part.attachment.mimeType === reference.mimeType
      )
    ) {
      throw new Error('attachment_not_in_message');
    }
    return message.originNodeId;
  }

  private async fetchMessageAttachment(input: Omit<SaveDesktopAgentAttachmentInput, 'requestId'>, signal?: AbortSignal): Promise<void> {
    const { conversationId, reference } = input;
    const origin = await this.attachmentMessageOrigin(input, signal);
    const conversation = await this.getAgentMetadata(conversationId);
    const paired = new Set(
      (await this.deviceNetworkService.listDevices())
        .filter(device => device.trusted && device.trustMode === 'local-pairing')
        .map(device => device.peerId),
    );
    paired.delete(await this.getLocalNodeId());
    const sources = new Set([origin, conversation?.executionPeerId, ...paired]);
    for (const peerId of sources) {
      if (!peerId || !paired.has(peerId)) continue;
      signal?.throwIfAborted();
      const client = createAgentDeviceRpcClient({
        peerId,
        createRequestId: () => crypto.randomUUID(),
        sendRpc: (target, method, parameters) => this.deviceNetworkService.sendRpc(target, method, parameters),
      });
      try {
        const stream = { network: this.deviceNetworkService, peerId };
        await ensureLocalAttachment({ storage: this, client, conversationId, reference, signal, stream });
        if (reference.size <= this.preferenceService.getPreferences().attachmentCacheLimitGiB * 1024 ** 3) await this.trimAttachmentCache();
        return;
      } catch {
        signal?.throwIfAborted();
      }
    }
    throw new Error('attachment_unavailable');
  }

  public preparePromptPreviewExecutionModelRequest(
    input: PromptPreviewPrepareRequest,
  ): Promise<PromptPreviewPreparedExecution> {
    return this.getMemeLoopRuntime().preparePromptPreviewExecutionModelRequest(input);
  }

  public async cancelPromptPreview(requestId: string, conversationId?: string): Promise<void> {
    this.getMemeLoopRuntime().cancelPromptPreview(requestId, conversationId);
  }

  public async getPromptPreviewSessionConversationId(sessionId: string, expectedRevision: string): Promise<string> {
    return this.getMemeLoopRuntime().getPromptPreviewSessionConversationId(sessionId, expectedRevision);
  }

  public async getPromptPreviewAuditPage(request: PromptPreviewAuditPageRequest): Promise<PromptPreviewAuditPage> {
    return this.getMemeLoopRuntime().getPromptPreviewAuditPage(request);
  }

  public async getPromptPreviewAuditDetail(request: PromptPreviewAuditDetailRequest): Promise<PromptPreviewAuditDetailChunk> {
    return this.getMemeLoopRuntime().getPromptPreviewAuditDetail(request);
  }

  public async releasePromptPreviewAuditSession(request: PromptPreviewAuditReleaseRequest): Promise<void> {
    this.getMemeLoopRuntime().releasePromptPreviewAuditSession(request);
  }

  public getAgentAttachmentReference(contentHash: string, options?: { signal?: AbortSignal }): Promise<AttachmentReference | null> {
    return this.getAttachmentUploadStore().getReference(contentHash, options);
  }

  public getAgentAttachmentLocalPath(contentHash: string, options?: { signal?: AbortSignal }): Promise<string | null> {
    return this.getAttachmentUploadStore().getLocalPath(contentHash, options);
  }

  public async saveAgentAttachment(reference: AttachmentReference, data: Uint8Array, options?: { signal?: AbortSignal }): Promise<void> {
    await this.getAttachmentUploadStore().save(reference, data, options);
    await this.publishAvatarAttachmentArrival(reference.contentHash);
  }

  public readAgentAttachmentRange(
    contentHash: string,
    offset: number,
    maxBytes: number,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    return this.getAttachmentUploadStore().readRange(contentHash, offset, maxBytes, options);
  }

  private async getLocalNodeId(): Promise<string> {
    return (await this.deviceNetworkService.getLocalIdentity()).peerId;
  }

  public async listConversationsPage(
    options: GetConversationListPageOptions,
    callOptions?: ConversationListPageCallOptions,
  ): Promise<ConversationListPage> {
    callOptions?.signal?.throwIfAborted();
    const result = await this.getAgentConversationListPage(await this.getLocalNodeId(), options);
    callOptions?.signal?.throwIfAborted();
    return result;
  }

  public async getMessagePage(
    conversationId: string,
    options: GetMessagePageOptions,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ConversationMessagePage> {
    callOptions?.signal?.throwIfAborted();
    const result = await this.getAgentStorageMessagePage(conversationId, options);
    callOptions?.signal?.throwIfAborted();
    return result;
  }

  public async getFullContentMessagePage(
    conversationId: string,
    options: GetFullContentMessagePageOptions,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ConversationFullContentMessagePage> {
    callOptions?.signal?.throwIfAborted();
    const result = await this.getAgentStorageFullContentMessagePage(conversationId, options);
    callOptions?.signal?.throwIfAborted();
    return result;
  }

  public async getMessageById(
    conversationId: string,
    messageId: string,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ChatMessage | null> {
    callOptions?.signal?.throwIfAborted();
    const message = await this.getAgentMessage(messageId);
    callOptions?.signal?.throwIfAborted();
    return message?.conversationId === conversationId ? message : null;
  }

  public async getMessageIdentity(
    conversationId: string,
    messageId: string,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ConversationMessageIdentity | null> {
    callOptions?.signal?.throwIfAborted();
    const result = await this.getAgentMessageIdentity(conversationId, messageId);
    callOptions?.signal?.throwIfAborted();
    if (!result) return null;
    // Keep the portable storage/RPC identity exact; turnId is renderer-only.
    const { turnId: _turnId, ...identity } = result;
    return identity;
  }

  public async readMessageDetailPage(request: MessageDetailPageRequest, callOptions?: { signal?: AbortSignal }) {
    callOptions?.signal?.throwIfAborted();
    const page = await this.readAgentMessageDetailPage(request);
    callOptions?.signal?.throwIfAborted();
    return page;
  }

  public async readMessageDetailRange(
    conversationId: string,
    messageId: string,
    offset: number,
    maxBytes: number,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ConversationMessageDetailRange> {
    callOptions?.signal?.throwIfAborted();
    const result = await this.readAgentMessageDetailRange(conversationId, messageId, offset, maxBytes);
    callOptions?.signal?.throwIfAborted();
    return result;
  }

  public async getMessageWindowAround(
    conversationId: string,
    options: GetConversationMessageWindowAroundOptions,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ConversationMessageWindowResult> {
    callOptions?.signal?.throwIfAborted();
    const result = await this.getAgentStorageMessageWindowAround(conversationId, options);
    callOptions?.signal?.throwIfAborted();
    return result;
  }

  public async getConversationTimelinePage(
    conversationId: string,
    options: GetConversationTimelinePageOptions,
    callOptions?: ConversationTimelinePageCallOptions,
  ): Promise<ConversationTimelinePage> {
    callOptions?.signal?.throwIfAborted();
    const result = await this.getAgentConversationTimelinePage(conversationId, options);
    callOptions?.signal?.throwIfAborted();
    return result;
  }

  public getCompactionCandidatePage(
    conversationId: string,
    options: GetCompactionCandidatePageOptions,
  ): Promise<CompactionCandidatePage> {
    return this.getAgentCompactionCandidatePage(conversationId, options);
  }

  public getRetainedCompactionControls(
    conversationId: string,
    options: GetRetainedCompactionControlsOptions,
  ): Promise<RetainedCompactionControlPage> {
    return this.getAgentRetainedCompactionControls(conversationId, options);
  }

  public appendLocalEvent(draft: ConversationEventDraft): Promise<ConversationEvent> {
    return this.appendLocalConversationEvent(draft);
  }

  public appendLocalEventsAtomic(drafts: readonly ConversationEventDraft[]): Promise<ConversationEvent[]> {
    return this.appendLocalConversationEventsAtomic(drafts);
  }

  public insertEventsIfAbsent(events: readonly ConversationEvent[]): Promise<void> {
    return this.insertConversationEventsIfAbsent(events);
  }

  public async getEventVersionFrontierPage(options: {
    limit: number;
    after?: MessageVersionFrontierCursor;
    conversationIds?: readonly string[];
    signal?: AbortSignal;
  }): Promise<MessageVersionFrontierPage> {
    options.signal?.throwIfAborted();
    const result = await this.getConversationEventVersionFrontierPage(options);
    options.signal?.throwIfAborted();
    return result;
  }

  public async getEventVersionFrontiersForKeys(
    keys: readonly MessageVersionFrontierCursor[],
    options?: { signal?: AbortSignal },
  ): Promise<MessageVersionFrontier[]> {
    options?.signal?.throwIfAborted();
    const result = await this.getConversationEventVersionFrontiersForKeys(keys);
    options?.signal?.throwIfAborted();
    return result;
  }

  public getAttachment(contentHash: string, options?: { signal?: AbortSignal }): Promise<AttachmentReference | null> {
    return this.getAgentAttachmentReference(contentHash, options);
  }

  public saveAttachment(reference: AttachmentReference, data: Uint8Array): Promise<void> {
    return this.saveAgentAttachment(reference, data);
  }

  public readAttachmentRange(
    contentHash: string,
    offset: number,
    maxBytes: number,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    return this.getAttachmentUploadStore().readSyncRange(contentHash, offset, maxBytes, options);
  }

  public stageAttachmentChunk(reference: AttachmentReference, offset: number, data: Uint8Array, options?: { signal?: AbortSignal }): Promise<number> {
    return this.getAttachmentUploadStore().stageSyncChunk(reference, offset, data, options);
  }

  public async commitStagedAttachment(contentHash: string, options?: { signal?: AbortSignal }): Promise<void> {
    await this.getAttachmentUploadStore().commitSyncAttachment(contentHash, { ...options, deviceDownload: true });
    await this.publishAvatarAttachmentArrival(contentHash);
  }

  public verifyAttachment(contentHash: string, options?: { signal?: AbortSignal }): Promise<boolean> {
    return this.getAttachmentUploadStore().verifyAttachment(contentHash, options);
  }

  public async readAttachmentData(contentHash: string, options?: { signal?: AbortSignal }): Promise<Uint8Array | null> {
    options?.signal?.throwIfAborted();
    const reference = await this.getAgentAttachmentReference(contentHash, options);
    options?.signal?.throwIfAborted();
    if (!reference) return null;
    if (
      reference.contentHash !== contentHash || !Number.isSafeInteger(reference.size) || reference.size < 1 ||
      reference.size > PORTABLE_LLM_REQUEST_LIMITS.fileBytes
    ) {
      throw new RangeError('model attachment exceeds the portable per-file limit');
    }
    const result = new Uint8Array(reference.size);
    const chunkBytes = 256 * 1_024;
    let offset = 0;
    while (offset < reference.size) {
      options?.signal?.throwIfAborted();
      const requestedBytes = Math.min(chunkBytes, reference.size - offset);
      const chunk = await this.readAgentAttachmentRange(contentHash, offset, requestedBytes, options);
      options?.signal?.throwIfAborted();
      if (!chunk || chunk.byteLength < 1 || chunk.byteLength > requestedBytes) {
        throw new Error('model attachment range is incomplete');
      }
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  }

  public async getAgentDefinition(id: string): Promise<AgentDefinition | null> {
    return (await this.agentDefinitionService.getAgentDef(id)) ?? null;
  }

  public getMaxLamportClockForConversation(conversationId: string): Promise<number> {
    return this.getMaxAgentLamportClock(conversationId);
  }

  public async upsertConversationMetadata(meta: ConversationMeta): Promise<void> {
    const originNodeId = await this.getLocalNodeId();
    await this.appendLocalConversationEvent({
      kind: 'metadataPatch',
      eventId: `metadata:upsert:${crypto.randomUUID()}`,
      conversationId: meta.conversationId,
      originNodeId,
      timestamp: Date.now(),
      patch: {
        title: meta.title,
        ...(meta.shortName === undefined ? {} : { shortName: meta.shortName }),
        ...(meta.executionPeerId === undefined ? {} : { executionPeerId: meta.executionPeerId }),
        ...(meta.disabledTools === undefined ? {} : { disabledTools: meta.disabledTools }),
        ...(meta.resources === undefined ? {} : { resources: meta.resources }),
        ...(meta.avatar === undefined ? {} : { avatar: meta.avatar }),
        definitionId: meta.definitionId,
        isUserInitiated: meta.isUserInitiated,
        ...(meta.instanceDelta === undefined ? {} : { instanceDelta: conversationListQueries.syncedInstanceDelta(meta.instanceDelta) }),
        ...(meta.sourceChannel === undefined ? {} : { sourceChannel: meta.sourceChannel }),
      },
    });
  }

  public async getConversationMeta(
    conversationId: string,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ConversationMeta | null> {
    callOptions?.signal?.throwIfAborted();
    const result = await this.getAgentConversationMeta(await this.getLocalNodeId(), conversationId);
    callOptions?.signal?.throwIfAborted();
    return result;
  }

  public async saveAgentInstance(meta: AgentInstanceMeta): Promise<void> {
    const originNodeId = await this.getLocalNodeId();
    await this.appendLocalConversationEvent({
      kind: 'metadataPatch',
      eventId: `agent-instance:save:${crypto.randomUUID()}`,
      conversationId: meta.conversationId,
      originNodeId,
      timestamp: meta.updatedAt,
      patch: {
        definitionId: meta.definitionId,
        ...(meta.definitionDelta === undefined ? {} : { instanceDelta: conversationListQueries.syncedInstanceDelta(meta.definitionDelta) }),
      },
    });
  }

  private getConversationInbox(): DesktopConversationInbox {
    this.ensureRepositories();
    return this.conversationInbox ??= createDesktopConversationInbox({
      service: this,
      dataSource: this.dataSource!,
      localNodeId: this.inboxNodeId,
      previewChars: this.preferenceService.getPreferences().agentInboxPreviewChars,
      agentDefinitionService: this.agentDefinitionService,
      externalAPIService: this.externalAPIService,
    });
  }

  public async searchMentionableConversations(query: string, limit = 20): Promise<Array<{ conversationId: string; title: string }>> {
    this.ensureRepositories();
    return searchMentionableConversations(this.agentInstanceRepository!, query, limit);
  }

  public deliverConversationMention(input: Parameters<IAgentInstanceService['deliverConversationMention']>[0]): Promise<void> {
    return this.getConversationInbox().deliverMention(input);
  }

  public sendConversationInbox(input: import('memeloop').ConversationInboxSend): Promise<import('memeloop').ConversationInboxDelivery> {
    return this.getConversationInbox().send(input);
  }

  private getWikiTools() {
    this.ensureRepositories();
    return this.wikiTools ??= createWikiToolRuntime({
      database: this.dataSource!,
      instances: this,
      getToolPolicy: async conversationId => {
        const agent = await this.getAgentMetadata(conversationId);
        if (!agent || agent.closed || agent.volatile || agent.preview) return null;
        const definition = await this.agentDefinitionService.getAgentDef(agent.agentDefId, conversationId);
        // Wiki tools are workspace-scoped, not members of the Desktop adapter catalog.
        return definition ? resolvePromptSource(definition, agent).toolPolicy ?? {} : null;
      },
      workspaces: this.workspaceService,
      wiki: this.wikiService,
      network: this.deviceNetworkService,
    });
  }

  public getWikiToolRpcHandler() {
    return this.getWikiTools().rpc;
  }

  public getPairedToolRpcHandler() {
    return this.getMemeLoopRuntime().handlePairedTool;
  }

  private getMemeLoopRuntime(): MemeLoopDesktopRuntime {
    if (!this.memeLoopRuntime) {
      this.memeLoopRuntime = new MemeLoopDesktopRuntime({
        backgroundTasks: this.backgroundTasks,
        accountChanges: this.authentication.userInfo$,
        importArtifact: async ({ conversationId, path: input, signal }) => {
          const folder = await resolveConversationPath(conversationId);
          return this.getAttachmentUploadStore().importArtifact(folder, input, signal);
        },
        resolveConversationTools: (conversationId, runId) => this.getWikiTools().resolve(conversationId, runId),
        resolveWorkflowHookHandlers: scope => this.getWikiTools().resolveHooks(scope),
        agentInstanceService: this,
        agentDefinitionService: this.agentDefinitionService,
        getMessageFormat: () => this.preferenceService.getPreferences().agentMessageFormat,
        getWorkflowSettings: profile => desktopWorkflowSettings(profile, this.preferenceService.getPreferences().agentWorkflowSettings, this.workspaceService),
        externalAPIService: this.externalAPIService,
        deviceNetworkService: this.deviceNetworkService,
        notifyTransientMessage: (message) => this.publishConversationMessage(message, true),
        loopScriptPolicy: this.agentDefinitionService.getLoopScriptPolicy(),
        goals: this.goalCoordinator,
        conversationInbox: this.dataSource ? this.getConversationInbox() : undefined,
        dataSource: this.dataSource!,
      });
    }
    return this.memeLoopRuntime;
  }

  /** Main-process durable runtime used by authenticated Device RPC. */
  public getDurableAgentRuntime(): Promise<MemeLoopRuntime> {
    this.ensureRepositories();
    return this.getMemeLoopRuntime().getCoreRuntime();
  }

  public getGoalClient(): GoalClient {
    if (!this.goalCoordinator) throw new Error('Agent goals are not initialized');
    return this.goalCoordinator;
  }

  public restoreGoals(): Promise<void> {
    if (!this.goalCoordinator) throw new Error('Agent goals are not initialized');
    return this.goalCoordinator.restore();
  }

  public getGoal(...input: Parameters<GoalClient['get']>): ReturnType<GoalClient['get']> {
    return this.getGoalClient().get(...input);
  }

  public async supportsConversationGoal(conversationId: string, definitionId?: string): Promise<boolean> {
    return (await this.getConversationWorkflowCapabilities(conversationId, definitionId)).goal === true;
  }

  public async getConversationWorkflowCapabilities(conversationId: string, definitionId?: string): Promise<DesktopConversationWorkflow> {
    const conversation = await this.getAgentMetadata(conversationId);
    if (!conversation || conversation.closed || (definitionId !== undefined && conversation.agentDefId !== definitionId)) return {};
    const definition = await this.agentDefinitionService.getAgentDef(conversation.agentDefId, conversationId);
    if (!definition) return {};
    const workflowId = desktopWorkflowId(definition);
    const capabilities = await this.getMemeLoopRuntime().getLoopCapabilities(conversationId, conversation.agentDefId);
    const defaultSendMode = defaultWorkflowSendMode(
      capabilities,
      this.preferenceService.getPreferences().agentWorkflowSettings[workflowId],
      resolvePromptSource(definition, conversation).contributions?.settings,
    );
    return { ...capabilities, workflowId, ...(defaultSendMode && { defaultSendMode }) };
  }

  public async getConversationToolGroups(conversationId: string): Promise<DesktopToolCatalog> {
    const conversation = await this.getAgentMetadata(conversationId);
    if (!conversation || conversation.closed) return { remote: false, groups: [] };
    if (conversation.executionPeerId && conversation.executionPeerId !== await this.getLocalNodeId()) {
      const peer = createAgentDeviceRpcClient({
        peerId: conversation.executionPeerId,
        createRequestId: () => crypto.randomUUID(),
        sendRpc: (peerId, method, parameters) => this.deviceNetworkService.sendRpc(peerId, method, parameters),
      });
      return desktopToolCatalog((await peer.getConversationToolGroups({ conversationId })).groups, true);
    }
    const runtime = await this.getMemeLoopRuntime().getCoreRuntime();
    return desktopToolCatalog(await runtime.getConversationToolGroups(conversationId), false);
  }

  public async listAgentWorkflows(): Promise<DesktopWorkflow[]> {
    const workflows = new Map<string, DesktopWorkflow>();
    for (const { definition, wikiName } of await this.agentDefinitionService.getWorkflowPreferenceProfiles()) {
      const workflowId = desktopWorkflowId(definition);
      const existing = workflows.get(workflowId);
      if (existing) {
        if (!existing.agents.includes(definition.name)) existing.agents.push(definition.name);
        existing.knowledgeAvailable ||= hasKnowledgeTools(definition);
        continue;
      }
      try {
        const capabilities = await resolveAgentLoopCapabilities({
          storage: this,
          loopScriptPolicy: this.agentDefinitionService.getLoopScriptPolicy('preferences'),
          resolveAgentDefinition: async () => definition,
        }, { definitionId: definition.id });
        const reference = definition.workflow;
        const scriptName = reference?.kind === 'source' ? reference.name?.trim() : undefined;
        // The editor's generated file name is an internal identifier, not a display name.
        const name = wikiName ?? (scriptName && scriptName !== `${definition.id}.mjs` ? scriptName : definition.name);
        workflows.set(workflowId, { ...capabilities, workflowId, name, agents: [definition.name], knowledgeAvailable: hasKnowledgeTools(definition) });
      } catch (error) {
        logger.warn('Could not inspect agent workflow', { definitionId: definition.id, error });
      }
    }
    return [...workflows.values()].filter(workflow => (workflow.sendModes?.length ?? 0) > 1 || Object.keys(workflow.settings ?? {}).length > 0);
  }

  public startGoal(input: Parameters<GoalClient['start']>[0]): ReturnType<GoalClient['start']> {
    return this.getGoalClient().start(input);
  }

  public pauseGoal(...input: Parameters<GoalClient['pause']>): ReturnType<GoalClient['pause']> {
    return this.getGoalClient().pause(...input);
  }

  public resumeGoal(...input: Parameters<GoalClient['resume']>): ReturnType<GoalClient['resume']> {
    return this.getGoalClient().resume(...input);
  }

  public completeGoal(...input: Parameters<GoalClient['complete']>): ReturnType<GoalClient['complete']> {
    return this.getGoalClient().complete(...input);
  }

  /** Idempotently materialize Core's requested conversation identity in the Desktop projection. */
  public async ensureAgentConversation(definitionId: string, conversationId?: string): Promise<{ conversationId: string }> {
    if (conversationId) {
      const existing = await this.getAgentMetadata(conversationId);
      if (existing) {
        if (existing.agentDefId !== definitionId) throw new Error('agent conversation definition mismatch');
        return { conversationId };
      }
    }
    const created = await this.createAgent(definitionId, conversationId ? { id: conversationId } : undefined);
    return { conversationId: created.id };
  }

  private async updateAgentStatusBestEffort(agentId: string, status: AgentInstanceLatestStatus): Promise<void> {
    if (!this.agentInstanceRepository || !this.agentMessageRepository) {
      return;
    }

    try {
      await this.updateAgent(agentId, { status });
    } catch (error) {
      let currentAgent: AgentRuntimeView | undefined;
      try {
        currentAgent = await this.getAgentMetadata(agentId);
      } catch (metadataError: unknown) {
        logger.error('Failed to read agent metadata while recovering status persistence', {
          agentId,
          error: metadataError,
        });
        throw error;
      }
      if (!currentAgent) throw error;
      this.notifyAgentUpdate(agentId, { ...currentAgent, status });
      logger.warn('Failed to persist agent status during MemeLoop turn; continuing with bounded in-memory status', { error, agentId, state: status.state });
    }
  }

  private persistDurableRunError(status: MemeLoopRunStatus): Promise<void> {
    const runError = status.error;
    if (!runError) return Promise.resolve();
    const existing = this.durableErrorPersistence.get(status.runId);
    if (existing) return existing;
    const pending = (async () => {
      const messageId = `agent-run-error:${status.runId}`;
      const existingMessage = await this.getAgentMessage(messageId);
      if (existingMessage?.conversationId === status.conversationId) return;
      const originNodeId = (await this.deviceNetworkService.getLocalIdentity()).peerId;
      const event = await this.appendLocalConversationEvent({
        kind: 'message',
        eventId: messageId,
        conversationId: status.conversationId,
        originNodeId,
        timestamp: status.finishedAt ?? status.updatedAt,
        message: {
          messageId,
          turnId: status.turnId,
          role: 'error',
          content: runError.messageKey,
          parts: [{ type: 'text', text: runError.messageKey }],
          duration: 1,
          metadata: { agentRunError: runError, runId: status.runId },
        },
      });
      if (event.kind !== 'message') throw new Error('durable error append returned a non-message event');
    })().catch((error: unknown) => {
      logger.warn('Failed to persist durable MemeLoop error message', {
        conversationId: status.conversationId,
        runId: status.runId,
        error,
      });
    });
    this.durableErrorPersistence.set(status.runId, pending);
    void pending.finally(() => {
      if (this.durableErrorPersistence.get(status.runId) === pending) this.durableErrorPersistence.delete(status.runId);
    });
    return pending;
  }

  /**
   * Clean up subscriptions for specific agent
   */
  private cleanupAgentSubscriptions(agentId: string): void {
    this.memeLoopRuntime?.clearRequestHistory(agentId);
    this.agentInstanceSubjects.get(agentId)?.complete();
    this.agentInstanceSubjects.delete(agentId);
    this.conversationSubjects.get(agentId)?.complete();
    this.conversationSubjects.delete(agentId);
    this.conversationInvalidationWatermarks.delete(agentId);
    this.conversationInvalidationQueues.delete(agentId);

    // Clean up all status subscriptions related to this agent
    for (const [key, _] of this.statusSubjects.entries()) {
      if (key.startsWith(`${agentId}:`)) {
        this.statusSubjects.get(key)?.complete();
        this.statusSubjects.delete(key);
      }
    }
  }

  private openingDraft?: Promise<AgentRuntimeView>;

  public async getOrCreateStartupDraft(sourceWikiId?: string): Promise<AgentRuntimeView> {
    this.openingDraft ??= this.resolveStartupDraft().finally(() => {
      this.openingDraft = undefined;
    });
    const draft = await this.openingDraft;
    if (sourceWikiId) await this.setConversationWorkspace(draft.id, sourceWikiId, 'landing');
    return draft;
  }

  private async resolveStartupDraft(): Promise<AgentRuntimeView> {
    this.ensureRepositories();
    const definitionId = getDefaultAgentDefinitionId();
    const draft = await this.agentInstanceRepository!.findOneBy({ agentDefId: definitionId, startupDraft: true, closed: false });
    return (draft && await this.getAgentMetadata(draft.id)) ?? this.createAgent(definitionId, { startupDraft: true });
  }

  public async createAgent(
    agentDefinitionID?: string,
    options?: { id?: string; preview?: boolean; volatile?: boolean; isUserInitiated?: boolean; initialTitle?: string; startupDraft?: boolean },
  ): Promise<AgentRuntimeView> {
    this.ensureRepositories();
    try {
      const agent = await repo.createAgent(this.agentInstanceRepository!, this.agentDefinitionService, agentDefinitionID, options);
      const disabledTools = conversationToolSelection(agent.toolPolicy);
      const originNodeId = (await this.deviceNetworkService.getLocalIdentity()).peerId;
      await this.appendLocalConversationEvent({
        kind: 'metadataPatch',
        eventId: `metadata:create:${agent.id}`,
        conversationId: agent.id,
        originNodeId,
        timestamp: agent.created.getTime(),
        patch: {
          title: agent.name ?? agent.agentDefId,
          executionPeerId: originNodeId,
          ...(disabledTools !== undefined && { disabledTools }),
          ...(agent.modelConfig && { instanceDelta: { modelConfig: agent.modelConfig } }),
          definitionId: agent.agentDefId,
          isUserInitiated: options?.isUserInitiated ?? !agent.volatile,
        },
      });
      return { ...agent, executionPeerId: originNodeId };
    } catch (error) {
      logger.error('Failed to create agent instance', { error });
      throw error;
    }
  }

  public async getAgentMetadata(agentId: string): Promise<AgentRuntimeView | undefined> {
    this.ensureRepositories();
    const agent = await repo.getAgentMetadata(this.agentInstanceRepository!, agentId);
    if (!agent) return undefined;
    const avatarUrl = await hydrateConversationAvatar(this.dataSource!, this.getAttachmentUploadStore(), agentId);
    const { disabledTools, ...identity } = await hydrateConversationIdentity(this.dataSource!, agentId);
    return {
      ...agent,
      ...identity,
      ...(disabledTools === undefined ? {} : { toolPolicy: { ...agent.toolPolicy, disabledTools } }),
      ...(avatarUrl === undefined ? {} : { avatarUrl }),
    };
  }

  private backgroundPeer(peerId: string) {
    return createAgentDeviceRpcClient({
      peerId,
      createRequestId: () => crypto.randomUUID(),
      sendRpc: (target, method, parameters) => this.deviceNetworkService.sendRpc(target, method, parameters),
    }).backgroundTasks;
  }

  public getBackgroundTaskHost() {
    if (!this.backgroundNode) throw new Error('background_service_unavailable');
    return this.backgroundNode.host;
  }

  private async backgroundScope(conversationId: string) {
    const conversation = await this.getConversationMeta(conversationId);
    if (!conversation || (conversation.lifecycle && conversation.lifecycle.state !== 'active')) throw new Error('conversation_not_active');
    const local = await this.getLocalNodeId();
    const ownerNodeId = conversation.executionPeerId ?? local;
    if (!this.backgroundTasks) throw new Error('background_service_unavailable');
    return { ownerNodeId, local: this.backgroundTasks, remote: ownerNodeId !== local ? this.backgroundPeer(ownerNodeId) : undefined };
  }

  public async listBackgroundTasks(conversationId: string, options?: { cursor?: string; limit?: number }) {
    const { ownerNodeId, local, remote } = await this.backgroundScope(conversationId);
    return remote ? remote.list({ conversationId, ownerNodeId, ...options }) : local.list(conversationId, options);
  }

  public async cancelBackgroundTask(conversationId: string, taskId: string, revision: number) {
    const { ownerNodeId, local, remote } = await this.backgroundScope(conversationId);
    if (!remote) return local.cancel(conversationId, taskId, revision);
    return (await remote.cancel({ conversationId, ownerNodeId, taskId, expectedRevision: revision, operationId: crypto.randomUUID() })).task;
  }

  public async setConversationExecutionPeer(conversationId: string, executionPeerId: string): Promise<void> {
    const metadata = await this.getConversationMeta(conversationId);
    if (!metadata) throw new Error('Conversation not found');
    if (metadata.lifecycle && metadata.lifecycle.state !== 'active') throw new Error('conversation_not_active');
    if (!executionPeerId.trim()) throw new Error('execution_peer_required');
    if (metadata.executionPeerId === executionPeerId) return;
    const local = await this.getLocalNodeId();
    const fromNodeId = metadata.executionPeerId ?? local;
    const recordOwner = (peerId: string) =>
      this.appendLocalConversationEvent({
        kind: 'metadataPatch',
        eventId: `execution-host:${crypto.randomUUID()}`,
        conversationId,
        originNodeId: local,
        timestamp: Date.now(),
        patch: { executionPeerId: peerId },
      });
    if (fromNodeId !== executionPeerId) {
      if (!this.backgroundNode) throw new Error('background_service_unavailable');
      // Materialize the implicit local owner before sync, so the receiving node
      // cannot interpret a missing selection as a grant to execute locally.
      if (!metadata.executionPeerId) await recordOwner(fromNodeId);
      if (executionPeerId !== local) {
        const sync = await this.deviceNetworkService.syncWithDevice(executionPeerId, { conversationIds: [conversationId] });
        if (!sync.complete) throw new Error('background_target_sync_incomplete');
      }
      await this.backgroundNode.move({
        conversationId,
        fromNodeId,
        toNodeId: executionPeerId,
        transferId: crypto.randomUUID(),
      });
    }
    await recordOwner(executionPeerId);
  }

  /** Only remote sends materialize an inherited default, before the coordinator syncs metadata. */
  public async pinConversationModelConfig(conversationId: string): Promise<AgentModelConfig | undefined> {
    const agent = await this.getAgentMetadata(conversationId);
    if (!agent) throw new Error('conversation_not_found');
    const selection = agent.modelConfig ?? (await this.agentDefinitionService.getAgentDef(agent.agentDefId))?.modelConfig ??
      (await this.externalAPIService.getAIConfig()).default;
    if (!selection) return undefined;
    assertAgentModelConfig(selection);
    const modelConfig = { ...selection, ownerPeerId: selection.ownerPeerId ?? await this.getLocalNodeId() };
    if (!agent.modelConfig?.ownerPeerId) await this.updateAgent(conversationId, { modelConfig });
    return modelConfig;
  }

  public async getAgentMessagePage(
    agentId: string,
    options: AgentConversationMessagePageOptions,
  ): Promise<AgentConversationMessagePage> {
    const page = await this.getAgentStorageMessagePage(agentId, agentConversationPageOptionsToStorage(options));
    return storagePageToAgentConversationPage(agentId, page, options);
  }

  public async getAgentStorageMessagePage(agentId: string, options: GetMessagePageOptions): Promise<ConversationMessagePage> {
    this.ensureRepositories();
    return conversationMessageQueries.getMessagePage(this.agentMessageRepository!, agentId, options);
  }

  public async getAgentStorageFullContentMessagePage(
    agentId: string,
    options: GetFullContentMessagePageOptions,
  ): Promise<ConversationFullContentMessagePage> {
    this.ensureRepositories();
    return conversationMessageQueries.getFullContentMessagePage(this.agentMessageRepository!, agentId, options);
  }

  public async getAgentMessageIdentity(
    agentId: string,
    messageId: string,
  ): Promise<(ConversationMessageIdentity & { turnId: string }) | null> {
    this.ensureRepositories();
    return conversationMessageQueries.getMessageIdentity(this.dataSource!, agentId, messageId);
  }

  public async readAgentMessageDetailPage(request: MessageDetailPageRequest): Promise<MessageDetailTextPage | null> {
    this.ensureRepositories();
    return readMessageDetailPage(this.dataSource!, request);
  }

  public async readAgentMessageDetailRange(
    agentId: string,
    messageId: string,
    offset: number,
    maxBytes: number,
  ): Promise<ConversationMessageDetailRange> {
    this.ensureRepositories();
    return conversationMessageQueries.readMessageDetailRange(this.dataSource!, agentId, messageId, offset, maxBytes);
  }

  public async readAgentMessageReasoningRange(
    agentId: string,
    messageId: string,
    offset: number,
    maxBytes: number,
  ): Promise<ConversationMessageDetailRange> {
    this.ensureRepositories();
    return conversationMessageQueries.readMessageReasoningRange(this.dataSource!, agentId, messageId, offset, maxBytes);
  }

  public async getAgentMessageWindowAround(
    request: AgentConversationMessageWindowRequest,
  ): Promise<AgentConversationMessageWindowResult> {
    const result = await this.getAgentStorageMessageWindowAround(
      request.conversationId,
      agentConversationWindowRequestToStorage(request),
    );
    return storageWindowToAgentConversationWindow(request, result);
  }

  public async getAgentStorageMessageWindowAround(
    agentId: string,
    options: GetConversationMessageWindowAroundOptions,
  ): Promise<ConversationMessageWindowResult> {
    this.ensureRepositories();
    return conversationMessageWindowQueries.getMessageWindowAround(this.dataSource!, agentId, options);
  }

  public async conversationReferencesAttachment(agentId: string, contentHash: string): Promise<boolean> {
    this.ensureRepositories();
    return conversationEventQueries.conversationReferencesAttachment(this.dataSource!, agentId, contentHash);
  }

  public async getAgentConversationListPage(
    localNodeId: string,
    options: DesktopConversationListOptions,
  ): Promise<ConversationListPage> {
    this.ensureRepositories();
    return conversationListQueries.getConversationListPage(this.dataSource!, localNodeId, options);
  }

  public async getAgentConversationMeta(localNodeId: string, conversationId: string): Promise<import('memeloop').ConversationMeta | null> {
    this.ensureRepositories();
    return conversationListQueries.getConversationMeta(this.dataSource!, localNodeId, conversationId);
  }

  public async getAgentConversationTimelinePage(
    agentId: string,
    options: GetConversationTimelinePageOptions,
  ): Promise<ConversationTimelinePage> {
    this.ensureRepositories();
    return conversationTimelineQueries.getConversationTimelinePage(this.agentMessageRepository!, agentId, options);
  }

  public async getMaxAgentLamportClock(agentId: string): Promise<number> {
    this.ensureRepositories();
    return conversationMessageQueries.getMaxLamportClock(this.agentMessageRepository!, agentId);
  }

  public async getExistingAgentMessageIds(agentId: string, messageIds: string[]): Promise<string[]> {
    this.ensureRepositories();
    return conversationMessageQueries.getExistingMessageIds(this.agentMessageRepository!, agentId, messageIds);
  }

  public async getAgentMessage(messageId: string): Promise<ChatMessage | undefined> {
    this.ensureRepositories();
    return conversationMessageQueries.getMessage(this.agentMessageRepository!, messageId);
  }

  public async getAgentTurnDetail(
    request: AgentDeviceRpcGetTurnDetailRequest,
  ): Promise<AgentDeviceRpcGetTurnDetailResponse> {
    this.ensureRepositories();
    return conversationMessageQueries.getTurnDetail(this.agentMessageRepository!, request);
  }

  public async deleteConversationTurn(
    request: AgentDeviceRpcDeleteTurnRequest,
  ): Promise<AgentDeviceRpcDeleteTurnResponse> {
    this.ensureRepositories();
    const subjectActive = this.conversationSubjects.has(request.conversationId);
    const previousState = subjectActive ? await this.getConversationState(request.conversationId) : { revision: '0', totalMessages: 0 };
    const originNodeId = (await this.deviceNetworkService.getLocalIdentity()).peerId;
    const tombstone = await conversationEventStore.appendDeleteTurnTombstoneAtomic(this.dataSource!, request, originNodeId);
    if (subjectActive) {
      await this.publishConversationInvalidation(request.conversationId, previousState, 'tombstone');
    }
    return {
      ok: true,
      conversationId: request.conversationId,
      turnId: request.turnId,
      requestId: request.requestId,
      tombstone,
    };
  }

  public async retryConversationTurn(
    request: AgentDeviceRpcRetryTurnRequest,
  ): Promise<AgentDeviceRpcRetryTurnResponse> {
    this.ensureRepositories();
    const subjectActive = this.conversationSubjects.has(request.conversationId);
    const previousState = subjectActive ? await this.getConversationState(request.conversationId) : { revision: '0', totalMessages: 0 };
    const requestPeerId = (await this.deviceNetworkService.getLocalIdentity()).peerId;
    const result = await (await this.getDurableAgentRuntime()).retryTurn({ ...request, requestPeerId });
    if (subjectActive) {
      // Core's atomic retry writes directly through the run-state store, so it
      // deliberately bypasses appendLocalConversationEventsAtomic. Publish one
      // reset edge for the tombstone + replacement root before later run output.
      await this.publishConversationInvalidation(request.conversationId, previousState, 'reset');
    }
    return {
      ok: true,
      ...result.handle,
      tombstone: result.tombstone,
      userEvent: result.userEvent,
    };
  }

  public async getLatestContextCompactionSummary(agentId: string): Promise<ChatMessage | undefined> {
    this.ensureRepositories();
    return conversationMessageQueries.getLatestContextCompactionSummary(this.agentMessageRepository!, agentId);
  }

  public async getAgentCompactionCandidatePage(
    agentId: string,
    options: GetCompactionCandidatePageOptions,
  ): Promise<CompactionCandidatePage> {
    this.ensureRepositories();
    return conversationEventQueries.getCompactionCandidatePage(this.dataSource!, agentId, options);
  }

  public async getAgentRetainedCompactionControls(
    agentId: string,
    options: GetRetainedCompactionControlsOptions,
  ): Promise<RetainedCompactionControlPage> {
    this.ensureRepositories();
    return conversationEventQueries.getRetainedCompactionControls(this.dataSource!, agentId, options);
  }

  public async appendLocalConversationEvent(draft: ConversationEventDraft): Promise<ConversationEvent> {
    this.ensureRepositories();
    const subjectActive = this.conversationSubjects.has(draft.conversationId);
    const previousState = subjectActive ? await this.getConversationState(draft.conversationId) : { revision: '0', totalMessages: 0 };
    let event: ConversationEvent;
    let initializedTitle = false;
    if (draft.kind === 'message' && draft.message.role === 'user' && !draft.message.hidden) {
      const { initialTitleDraft } = await import('./conversationTitle');
      [event, initializedTitle] = await withAgentTransaction(this.dataSource!, async manager => {
        const title = await initialTitleDraft(manager, draft);
        const [message] = await conversationEventStore.appendLocalConversationEventsInTransaction(manager, title ? [draft, title] : [draft]);
        return [message, !!title] as const;
      });
    } else {
      event = await conversationEventStore.appendLocalConversationEvent(this.dataSource!, draft);
    }
    if (subjectActive) {
      if (event.kind === 'message') {
        await this.publishConversationMessage(conversationEventToMessage(event), false, previousState);
      } else if (event.kind === 'compaction') {
        await this.publishConversationInvalidation(event.conversationId, previousState, 'compaction');
      } else if (event.kind === 'tombstone') {
        await this.publishConversationInvalidation(event.conversationId, previousState, 'tombstone');
      }
    }
    if (event.kind === 'metadataPatch' && event.patch.resources !== undefined) this.conversationLocationsChanged$.next(event.conversationId);
    if (initializedTitle) {
      await this.refreshConversationMetadata([event.conversationId]);
    } else if (event.kind === 'metadataPatch' && event.eventId !== `metadata:create:${event.conversationId}`) {
      await this.refreshConversationMetadata(changedConversationIdentities([event]));
    }
    return event;
  }

  public async updateConversationIdentity(conversationId: string, input: ConversationIdentityPatch, signal: AbortSignal) {
    this.ensureRepositories();
    const result = await updateConversationIdentityFromTool(this.dataSource!, conversationId, await this.getLocalNodeId(), input, signal);
    if (Object.keys(result.updated).length) await this.refreshConversationMetadata([conversationId]);
    return result;
  }

  public async regenerateConversationTitle(conversationId: string): Promise<void> {
    this.ensureRepositories();
    const originNodeId = await this.getLocalNodeId();
    if (await generateConversationTitle(this.dataSource!, this.externalAPIService, conversationId, originNodeId)) {
      await this.refreshConversationMetadata([conversationId]);
    }
  }

  public async refreshConversationMetadata(conversationIds: readonly string[]): Promise<void> {
    if (conversationIds.length === 0) return;
    for (const id of conversationIds) {
      if (!this.agentInstanceSubjects.has(id)) continue;
      const agent = await this.getAgentMetadata(id);
      if (agent) this.notifyAgentUpdate(id, agent);
    }
    if (this.agentBrowserService.tabs$.observed) await this.agentBrowserService.updateTabsObservable();
  }

  public async appendLocalConversationEventsAtomic(drafts: readonly ConversationEventDraft[]): Promise<ConversationEvent[]> {
    this.ensureRepositories();
    const activeConversationIds = [...new Set(drafts.map(draft => draft.conversationId))]
      .filter(conversationId => this.conversationSubjects.has(conversationId));
    const previousStates = new Map(
      await Promise.all(activeConversationIds.map(async conversationId =>
        [
          conversationId,
          await this.getConversationState(conversationId),
        ] as const
      )),
    );
    const events = await conversationEventStore.appendLocalConversationEventsAtomic(this.dataSource!, drafts);
    const resourceIds = new Set(events.filter(event => event.kind === 'metadataPatch' && event.patch.resources !== undefined).map(event => event.conversationId));
    for (const id of resourceIds) this.conversationLocationsChanged$.next(id);
    await Promise.all(activeConversationIds.map(conversationId => this.publishConversationInvalidation(conversationId, previousStates.get(conversationId)!, 'append')));
    await this.refreshConversationMetadata(changedConversationIdentities(events));
    return events;
  }

  public async insertConversationEventsIfAbsent(events: readonly ConversationEvent[]): Promise<void> {
    this.ensureRepositories();
    const locationChanges = new Map<string, { folder: boolean; wiki: boolean }>();
    const timelineIds = new Set<string>();
    for (const event of events) {
      const id = event.conversationId;
      if (event.kind === 'metadataPatch' && (event.patch.folder !== undefined || event.patch.wiki !== undefined || event.patch.resources !== undefined)) {
        const change = locationChanges.get(id) ?? { folder: false, wiki: false };
        change.folder ||= event.patch.folder !== undefined;
        change.wiki ||= event.patch.wiki !== undefined;
        locationChanges.set(id, change);
        if (Object.keys(event.patch).every(key => key === 'folder' || key === 'wiki' || key === 'resources')) continue;
      }
      timelineIds.add(id);
    }
    const activeConversationIds = [...timelineIds]
      .filter(conversationId => this.conversationSubjects.has(conversationId));
    const previousStates = new Map(
      await Promise.all(activeConversationIds.map(async conversationId =>
        [
          conversationId,
          await this.getConversationState(conversationId),
        ] as const
      )),
    );
    await conversationEventStore.insertConversationEventsIfAbsent(this.dataSource!, events);
    for (const [id, change] of locationChanges) await this.refreshConversationResources(id, change);
    for (const id of lifecycleConversationIds(events)) {
      if ((await this.getAgentMetadata(id))?.closed) await this.stopConversation(id);
    }
    await Promise.all(activeConversationIds.map(conversationId => {
      const conversationEvents = events.filter(event => event.conversationId === conversationId);
      const appendOnly = conversationEvents.some(event => event.kind === 'message') &&
        conversationEvents.every(event => event.kind === 'message' || event.kind === 'metadataPatch');
      return this.publishConversationInvalidation(
        conversationId,
        previousStates.get(conversationId)!,
        appendOnly ? 'append' : 'reset',
      );
    }));
    await this.refreshConversationMetadata(changedConversationIdentities(events));
    this.prefetch.receive(events);
  }

  public async getConversationEventPage(
    agentId: string,
    options: GetConversationEventPageOptions,
  ): Promise<ConversationEventPage> {
    this.ensureRepositories();
    return conversationEventQueries.getConversationEventPage(this.dataSource!, agentId, options);
  }

  public async getConversationEventVersionFrontiers(agentIds?: readonly string[]): Promise<MessageVersionFrontier[]> {
    this.ensureRepositories();
    return conversationEventQueries.getEventVersionFrontiers(this.dataSource!, agentIds);
  }

  public async getConversationEventVersionFrontierPage(options: {
    limit: number;
    after?: MessageVersionFrontierCursor;
    conversationIds?: readonly string[];
  }): Promise<MessageVersionFrontierPage> {
    this.ensureRepositories();
    return conversationEventQueries.getEventVersionFrontierPage(this.dataSource!, options);
  }

  public async getConversationEventVersionFrontiersForKeys(
    keys: readonly MessageVersionFrontierCursor[],
  ): Promise<MessageVersionFrontier[]> {
    this.ensureRepositories();
    return conversationEventQueries.getEventVersionFrontiersForKeys(this.dataSource!, keys);
  }

  /** Upload a bounded PNG thumbnail, then use the same assignment path as updateAvatar. */
  public async uploadAgentAvatar(conversationId: string, dataUrl: string): Promise<{ avatarUrl: string }> {
    this.ensureRepositories();
    if (dataUrl === '') return this.setAgentAvatarFromAttachment(conversationId, null);
    if (dataUrl.length > 512 * 1024 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/u.test(dataUrl)) throw new Error('Invalid avatar thumbnail');
    const bytes = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
    const upload = await this.beginAgentAttachmentUpload({ conversationId, filename: 'avatar.png', mimeType: 'image/png', totalBytes: bytes.length });
    const scope = { ...upload, conversationId };
    try {
      for (let offset = 0; offset < bytes.length; offset += 256 * 1024) {
        await this.writeAgentAttachmentChunk({ ...scope, offset, data: bytes.subarray(offset, offset + 256 * 1024) });
      }
      const attachment = await this.commitAgentAttachmentUpload(scope);
      return await this.setAgentAvatarFromAttachment(conversationId, attachment.reference.contentHash);
    } catch (error) {
      await this.abortAgentAttachmentUpload(scope);
      throw error;
    }
  }

  public async setAgentAvatarFromAttachment(conversationId: string, contentHash: string | null): Promise<{ avatarUrl: string }> {
    this.ensureRepositories();
    return setConversationAvatar({
      dataSource: this.dataSource!,
      store: this.getAttachmentUploadStore(),
      conversationId,
      contentHash,
      originNodeId: await this.getLocalNodeId(),
      appendEvent: event => this.appendLocalConversationEvent(event),
    });
  }

  private async publishAvatarAttachmentArrival(contentHash: string): Promise<void> {
    if (!this.dataSource?.isInitialized) return;
    const fields = await this.dataSource.getRepository(ConversationMetadataFieldEntity).find({ where: { field: 'avatar' } });
    const ids = fields.filter(field => (JSON.parse(field.valueJson) as AttachmentReference | null)?.contentHash === contentHash).map(field => field.conversationId);
    await this.refreshConversationMetadata(ids);
  }

  public getPersonaContributionsSchema(): Record<string, unknown> {
    const tree = { type: 'array', items: { $ref: '#/definitions/prompt' } };
    return {
      type: 'object',
      additionalProperties: false,
      definitions: {
        prompt: {
          type: 'object',
          title: 'Prompt',
          required: ['id'],
          properties: {
            id: { type: 'string', minLength: 1 },
            caption: { type: 'string' },
            role: { type: 'string', enum: ['system', 'user', 'assistant', 'tool'] },
            enabled: { type: 'boolean', default: true },
            text: { type: 'string' },
            children: tree,
          },
        },
      },
      properties: {
        prompts: tree,
        promptTrees: { type: 'object', additionalProperties: tree },
        settings: { type: 'object', additionalProperties: { type: ['string', 'boolean', 'number'] } },
      },
      uiSchema: { prompts: { items: { text: { 'ui:widget': 'textarea' } } } },
    };
  }

  public async compactAndUpdateAgentConfig(id: string, expectedDefinitionId: string, config: DesktopAgentConfig): Promise<void> {
    this.ensureRepositories();
    if (!config || !Object.keys(config).length || Object.keys(config).some(key => !['contributions', 'toolPolicy', 'workflowInputs'].includes(key))) {
      throw new Error('Invalid agent configuration');
    }
    validateAgentConfig(config);
    const database = this.dataSource!;
    const localPeerId = await this.getLocalNodeId();
    const requireEditable = async (manager: EntityManager) => {
      const agent = await requireIdleChat(manager, null, id, expectedDefinitionId);
      if (this.activeDurableRunIds.has(id) || !['idle', 'completed', 'canceled', 'failed'].includes(agent.status.state)) {
        throw new Error('Wait for the current response to finish before editing prompts');
      }
      const host = await manager.findOneBy(ConversationMetadataFieldEntity, { conversationId: id, field: 'executionPeerId' });
      if (!localPeerId || (host && JSON.parse(host.valueJson) !== localPeerId)) throw new Error('Prompt compaction requires local execution');
    };
    await withAgentTransaction(database, requireEditable);
    const runtime = await this.getMemeLoopRuntime().getCoreRuntime();
    if (typeof runtime.compactBeforeEdit !== 'function') throw new Error('Prompt compaction is unavailable');

    // Core must compact the old context first. Never hold the SQLite transaction during model work.
    let applied = false;
    await runtime.compactBeforeEdit({
      conversationId: id,
      definitionId: expectedDefinitionId,
      apply: async () => {
        if (await this.getLocalNodeId() !== localPeerId) throw new Error('The local execution identity has changed');
        await withAgentTransaction(database, async manager => {
          await requireEditable(manager);
          await repo.updateAgent(manager.getRepository(AgentInstanceEntity), manager.getRepository(AgentInstanceMessageEntity), id, config);
          await saveConversationToolSelection(manager, id, localPeerId, config.toolPolicy);
        });
        applied = true;
      },
    });
    if (!applied) throw new Error('Prompt compaction did not apply the configuration');
    await this.refreshConversationMetadata([id]);
  }

  public async updateAgent(agentId: string, data: AgentInstanceMetadataUpdate): Promise<AgentRuntimeView> {
    this.ensureRepositories();
    try {
      const { name, avatarUrl, closed, ...changes } = data;
      validateAgentConfig(changes);
      if (changes.modelConfig !== undefined) {
        // IPC preserves explicit undefined, which cannot enter a canonical metadata event.
        // Validate before dropping absent options and write the same copy to both stores.
        const model = resolveAgentModelConfig({ definition: {}, instanceDelta: changes });
        if (model.parameters) {
          model.parameters = Object.fromEntries(Object.entries(model.parameters).filter(([, value]) => value !== undefined));
        }
        changes.modelConfig = model;
      }
      if (closed !== undefined && closed !== (await this.getAgentMetadata(agentId))?.closed) {
        await this.changeConversationState(agentId, closed ? 'trash' : 'active');
      }
      if (avatarUrl !== undefined) await this.uploadAgentAvatar(agentId, avatarUrl);
      if (name === undefined && Object.keys(changes).length === 0) {
        const current = await this.getAgentMetadata(agentId);
        if (!current) throw new Error(`Agent instance not found: ${agentId}`);
        return current;
      }
      let updatedAgent: AgentRuntimeView;
      if (name === undefined && changes.modelConfig === undefined && conversationToolSelection(changes.toolPolicy) === undefined) {
        updatedAgent = await withAgentTransaction(
          this.dataSource!,
          manager => repo.updateAgent(manager.getRepository(AgentInstanceEntity), manager.getRepository(AgentInstanceMessageEntity), agentId, changes),
        );
      } else {
        const originNodeId = await this.getLocalNodeId();
        updatedAgent = await withAgentTransaction(this.dataSource!, async manager => {
          const agents = manager.getRepository(AgentInstanceEntity);
          await repo.updateAgent(agents, manager.getRepository(AgentInstanceMessageEntity), agentId, changes);
          await saveConversationToolSelection(manager, agentId, originNodeId, changes.toolPolicy);
          if (name !== undefined) await writeConversationTitle(manager, agentId, originNodeId, name);
          if (changes.modelConfig !== undefined) {
            const current = await manager.findOneBy(ConversationMetadataFieldEntity, { conversationId: agentId, field: 'instanceDelta' });
            const delta = current ? JSON.parse(current.valueJson) as Record<string, unknown> : {};
            await conversationEventStore.appendLocalConversationEventsInTransaction(manager, [{
              kind: 'metadataPatch',
              eventId: `metadata:model:${crypto.randomUUID()}`,
              conversationId: agentId,
              originNodeId,
              timestamp: Date.now(),
              patch: { instanceDelta: { ...conversationListQueries.syncedInstanceDelta(delta), modelConfig: changes.modelConfig } },
            }]);
          }
          return (await repo.getAgentMetadata(agents, agentId))!;
        });
        if (this.agentBrowserService.tabs$.observed) await this.agentBrowserService.updateTabsObservable();
      }
      updatedAgent = (await this.getAgentMetadata(agentId)) ?? updatedAgent;
      this.notifyAgentUpdate(agentId, updatedAgent);
      return updatedAgent;
    } catch (error) {
      logger.error('Failed to update agent instance', { error });
      throw error;
    }
  }

  public async loadConversationEditSource(conversationId: string, messageId: string) {
    this.ensureRepositories();
    return editingStore.loadConversationEditSource(this.dataSource!, conversationId, messageId);
  }

  public async getPendingConversationBranchReplacement(conversationId: string) {
    this.ensureRepositories();
    const fork = await this.dataSource!.getRepository(ConversationForkEntity).findOne({ where: { targetConversationId: conversationId } });
    return fork
      ? createConversationBranchReplacement(fork.source, {
        conversationId: fork.source.conversationId,
        messageId: fork.source.messageId,
        sourceRevision: '',
        requestId: fork.requestId,
        targetConversationId: fork.targetConversationId,
        replacementMessageId: fork.replacementMessageId,
        text: fork.replacementText,
      })
      : null;
  }

  public async saveConversationEditDraft(input: import('memeloop').ConversationDraftWrite) {
    this.ensureRepositories();
    return editingStore.saveConversationEditDraft(this.dataSource!, input);
  }

  public async forkConversation(input: import('memeloop').ConversationForkRequest) {
    this.ensureRepositories();
    const originNodeId = (await this.deviceNetworkService.getLocalIdentity()).peerId;
    return editingStore.forkConversation(this.dataSource!, input, originNodeId);
  }

  public async stageWikiBranch(input: import('memeloop').ConversationForkRequest, draftRevision: number) {
    this.ensureRepositories();
    const { peerId } = await this.deviceNetworkService.getLocalIdentity();
    return editingStore.forkConversation(this.dataSource!, input, peerId, draftRevision);
  }

  public async preparePendingWikiBranch(conversationId: string) {
    this.ensureRepositories();
    const { peerId } = await this.deviceNetworkService.getLocalIdentity();
    return wikiBranches.preparePendingWikiBranch(this.dataSource!, conversationId, peerId, input => this.prepareAgentDeviceRpcRunTurn(input));
  }

  public async acknowledgeWikiBranch(handle: MemeLoopRunHandle, finished = false) {
    this.ensureRepositories();
    await wikiBranches.acknowledgeWikiBranch(this.dataSource!, handle, finished);
  }

  public async getConversationBranches(conversationId: string, messageIds: readonly string[]) {
    this.ensureRepositories();
    return editingStore.getConversationBranches(this.dataSource!, conversationId, messageIds);
  }

  public readonly conversationWorkspaceChanged$ = new Subject<{ conversationId: string; workspaceId: string | null }>();
  public readonly conversationFolderChanged$ = new Subject<{ conversationId: string; folder: string | null }>();
  public readonly conversationLocationsChanged$ = new Subject<string>();

  public async listConversationFolders(conversationId: string, peerId: string, folder?: string, offset?: number) {
    return (await browsePeer(this.deviceNetworkService, conversationId, peerId)).folders(folder, offset);
  }

  public async listConversationWikis(conversationId: string, peerId: string) {
    return (await browsePeer(this.deviceNetworkService, conversationId, peerId)).wikis();
  }

  public async openConversationWiki(conversationId: string, peerId: string | null, workspaceId: string) {
    return openWikiPage(this.deviceNetworkService, conversationId, peerId, workspaceId);
  }

  public async closeConversationWiki(url: string) {
    closeWikiPage(url);
  }

  public async renderConversationWiki(peerId: string | null, workspaceId: string, text: string) {
    const result = await requestConversationWiki(this.deviceNetworkService, peerId, { workspaceId, method: 'RENDER', path: '/', body: text });
    if (result.status !== 200) throw new Error('wiki_render_failed');
    return result.body;
  }

  public async getConversationLocations(conversationId: string) {
    this.ensureRepositories();
    const { folder, wiki, resources } = await hydrateConversationIdentity(this.dataSource!, conversationId);
    return { folder, wiki, ...(resources !== undefined && { resources }) };
  }

  public async setConversationResources(conversationId: string, resources: ConversationResource[]): Promise<void> {
    this.ensureRepositories();
    if (!isConversationResourceList(resources)) throw new Error('invalid_conversation_resources');
    const selected = deduplicateConversationResources(resources);
    const originNodeId = await this.getLocalNodeId();
    const changed = await withAgentTransaction(this.dataSource!, async manager => {
      if (!await manager.existsBy(AgentInstanceEntity, { id: conversationId })) throw new Error('conversation_not_found');
      const previous = await manager.findOneBy(ConversationMetadataFieldEntity, { conversationId, field: 'resources' });
      if (previous?.valueJson === canonicalJson(selected)) return false;
      await conversationEventStore.appendLocalConversationEventsInTransaction(manager, [{
        kind: 'metadataPatch',
        eventId: `metadata:resources:${crypto.randomUUID()}`,
        conversationId,
        originNodeId,
        timestamp: Date.now(),
        patch: { resources: selected },
      }]);
      return true;
    });
    if (changed) this.conversationLocationsChanged$.next(conversationId);
  }

  public async setConversationLocation(conversationId: string, peerId: string, change: { folder?: string | null; wiki?: string | null }): Promise<void> {
    this.ensureRepositories();
    const originNodeId = await this.getLocalNodeId();
    if (peerId === originNodeId) {
      if (change.wiki !== undefined) await this.setConversationWorkspace(conversationId, change.wiki);
      if (change.folder !== undefined) await this.setConversationFolder(conversationId, change.folder);
      return;
    }
    if ((change.folder || change.wiki) && !this.deviceNetworkService.getTrustedDevice(peerId)) throw new Error('device_not_trusted');
    await withAgentTransaction(this.dataSource!, async manager => {
      if (!await manager.existsBy(AgentInstanceEntity, { id: conversationId })) throw new Error('conversation_not_found');
      await conversationEventStore.appendLocalConversationEventsInTransaction(manager, [{
        kind: 'metadataPatch',
        eventId: `metadata:locations:${crypto.randomUUID()}`,
        conversationId,
        originNodeId,
        timestamp: Date.now(),
        patch: {
          ...(change.folder !== undefined && { folder: change.folder === null ? null : { nodeId: peerId, path: change.folder } }),
          ...(change.wiki !== undefined && { wiki: change.wiki === null ? null : { nodeId: peerId, workspaceId: change.wiki } }),
        },
      }]);
    });
    await this.refreshConversationResources(conversationId, { folder: change.folder !== undefined, wiki: change.wiki !== undefined });
  }

  public async getConversationFolder(conversationId: string): Promise<string | null> {
    this.ensureRepositories();
    const { folder } = await hydrateConversationIdentity(this.dataSource!, conversationId);
    return folder && folder.nodeId === await this.getLocalNodeId() ? folder.path : null;
  }

  public async setConversationFolder(conversationId: string, folder: string | null): Promise<void> {
    this.ensureRepositories();
    if (folder !== null && (!path.isAbsolute(folder) || !(await stat(folder)).isDirectory())) throw new Error('conversation_folder_not_found');
    const nodeId = await this.getLocalNodeId();
    const selected = folder === null ? null : path.normalize(folder);
    await withAgentTransaction(this.dataSource!, async manager => {
      if (!await manager.existsBy(AgentInstanceEntity, { id: conversationId })) throw new Error('conversation_not_found');
      await conversationEventStore.appendLocalConversationEventsInTransaction(manager, [{
        kind: 'metadataPatch',
        eventId: `metadata:folder:${crypto.randomUUID()}`,
        conversationId,
        originNodeId: nodeId,
        timestamp: Date.now(),
        patch: { folder: selected === null ? null : { nodeId, path: selected } },
      }]);
    });
    this.conversationFolderChanged$.next({ conversationId, folder: selected });
    this.conversationLocationsChanged$.next(conversationId);
  }

  /** Resolve the winning references; a peer's path or Wiki ID is never a local one. */
  private async refreshConversationResources(conversationId: string, changed: { folder: boolean; wiki: boolean }): Promise<void> {
    if (!changed.folder && !changed.wiki) {
      this.conversationLocationsChanged$.next(conversationId);
      return;
    }
    const nodeId = await this.getLocalNodeId();
    const { folder, wiki } = changed.wiki
      ? await withAgentTransaction(this.dataSource!, async manager => {
        const resources = await hydrateConversationIdentity(manager, conversationId);
        if (resources.wiki !== undefined) {
          const workspaceId = resources.wiki?.nodeId === nodeId ? resources.wiki.workspaceId : null;
          const choices = manager.getRepository(ConversationWorkspaceChoiceEntity);
          const previous = await choices.findOneBy({ conversationId });
          if (previous?.workspaceId !== workspaceId) await choices.save({ conversationId, workspaceId, pinned: true });
        }
        return resources;
      })
      : await hydrateConversationIdentity(this.dataSource!, conversationId);
    if (changed.folder && folder !== undefined) this.conversationFolderChanged$.next({ conversationId, folder: folder?.nodeId === nodeId ? folder.path : null });
    if (changed.wiki && wiki !== undefined) this.conversationWorkspaceChanged$.next({ conversationId, workspaceId: wiki?.nodeId === nodeId ? wiki.workspaceId : null });
    this.conversationLocationsChanged$.next(conversationId);
  }

  public async getConversationWorkspace(conversationId: string): Promise<string | null | undefined> {
    this.ensureRepositories();
    return (await this.dataSource!.getRepository(ConversationWorkspaceChoiceEntity).findOne({ where: { conversationId } }))?.workspaceId;
  }

  public async setConversationWorkspace(conversationId: string, workspaceId: string | null, source: 'manual' | 'initial' | 'landing' = 'manual'): Promise<string | null> {
    this.ensureRepositories();
    const nodeId = await this.getLocalNodeId();
    if (workspaceId !== null) {
      const workspace = await this.workspaceService.get(workspaceId);
      if (!workspace || workspace.id !== workspaceId || !isWikiWorkspace(workspace) || workspace.isSubWiki) {
        if (source === 'manual') throw new Error('conversation_workspace_not_found');
        return await this.getConversationWorkspace(conversationId) ?? null;
      }
    }
    const result = await withAgentTransaction(this.dataSource!, async manager => {
      const conversation = await manager.getRepository(AgentInstanceEntity).findOneBy({ id: conversationId });
      if (!conversation) throw new Error('conversation_not_found');
      const choices = manager.getRepository(ConversationWorkspaceChoiceEntity);
      const previous = await choices.findOneBy({ conversationId });
      if (source === 'initial' && previous) return { changed: false, workspaceId: previous.workspaceId };
      if (source === 'landing' && (!conversation.startupDraft || previous?.pinned)) return { changed: false, workspaceId: previous?.workspaceId ?? null };
      const pinned = source === 'manual';
      const { wiki } = await hydrateConversationIdentity(manager, conversationId);
      const sameSelection = workspaceId === null ? !wiki : wiki?.nodeId === nodeId && wiki.workspaceId === workspaceId;
      if (previous?.workspaceId === workspaceId && sameSelection) {
        if (pinned && !previous.pinned) await choices.update(conversationId, { pinned, revision: previous.revision });
        return { changed: false, workspaceId };
      }
      const profile = await manager.getRepository(AgentDefinitionEntity).findOne({ where: { id: conversation.agentDefId }, select: { metadata: true } });
      if (profile && isScopedWorkflow(profile)) {
        const busy = conversation.status.state === 'working' || await manager.getRepository(AgentRunStateEntity).existsBy({
          conversationId,
          state: In(['accepted', 'queued', 'running']),
        });
        if (busy) throw new Error('Wait for the current workflow to finish before changing workspaces');
      }
      await choices.save({ conversationId, workspaceId, pinned });
      if (source !== 'initial' || workspaceId !== null) {
        await conversationEventStore.appendLocalConversationEventsInTransaction(manager, [{
          kind: 'metadataPatch',
          eventId: `metadata:wiki:${crypto.randomUUID()}`,
          conversationId,
          originNodeId: nodeId,
          timestamp: Date.now(),
          patch: { wiki: workspaceId === null ? null : { nodeId, workspaceId } },
        }]);
      }
      return { changed: true, workspaceId };
    });
    if (result.changed) {
      this.conversationWorkspaceChanged$.next({ conversationId, workspaceId });
      this.conversationLocationsChanged$.next(conversationId);
    }
    return result.workspaceId;
  }

  public deleteAgent(agentId: string): Promise<void> {
    return this.changeConversationState(agentId, 'trash');
  }

  public restoreConversation(agentId: string): Promise<void> {
    return this.changeConversationState(agentId, 'active');
  }

  public purgeConversation(agentId: string): Promise<void> {
    return this.changeConversationState(agentId, 'purged');
  }

  private async changeConversationState(agentId: string, state: ConversationLifecycle['state']): Promise<void> {
    this.ensureRepositories();
    const origin = await this.getLocalNodeId();
    await withAgentTransaction(this.dataSource!, async manager => {
      const conversation = await localLifecycle(manager, agentId);
      if ((conversation.lifecycle?.state ?? 'active') === state) return;
      const draft = conversationLifecycleChange(conversation, state, origin, crypto.randomUUID());
      await conversationEventStore.appendLocalConversationEventsInTransaction(manager, [draft]);
    });
    if (state !== 'active') await this.stopConversation(agentId);
    await this.refreshConversationMetadata([agentId]);
  }

  private async stopConversation(agentId: string): Promise<void> {
    this.wikiTools?.close(agentId);
    stopHeartbeat(agentId);
    await this.backgroundTasks?.cancelConversation(agentId);
    await cancelTasksForAgent(agentId);
    await this.goalCoordinator?.pauseConversation(agentId);
    await (await this.getDurableAgentRuntime()).cancelAgent(agentId);
    await cleanupMCPClient(agentId);
    this.cleanupAgentSubscriptions(agentId);
  }

  public async discardVolatileAgentPreview(input: repo.DiscardVolatileAgentPreviewInput): Promise<void> {
    this.ensureRepositories();
    const agentId = input.agentId?.trim();
    const temporaryDefinitionId = input.temporaryDefinitionId?.trim();
    try {
      if (temporaryDefinitionId && !temporaryDefinitionId.startsWith('temp-')) {
        throw new Error(`Refusing to discard non-temporary agent definition: ${temporaryDefinitionId}`);
      }
      // Fail before mutating runtime state when the renderer points at a
      // durable conversation. The repository repeats this check atomically.
      if (agentId) {
        const instance = await this.agentInstanceRepository!.findOne({ where: { id: agentId } });
        if (instance && (!instance.volatile || !instance.preview)) {
          throw new Error(`Refusing to discard non-preview or non-volatile agent instance: ${agentId}`);
        }
        if (instance && temporaryDefinitionId && instance.agentDefId !== temporaryDefinitionId) {
          throw new Error('Volatile preview does not belong to the supplied temporary definition');
        }
        if (instance) {
          stopHeartbeat(agentId);
          await this.backgroundTasks?.cancelConversation(agentId);
          await (await this.getDurableAgentRuntime()).cancelAgent(agentId);
          await cancelTasksForAgent(agentId);
          await cleanupMCPClient(agentId);
          await this.attachmentUploadStore?.releaseConversationScope(agentId);
        }
      }

      await repo.discardVolatileAgentPreview(this.dataSource!, input);
      if (agentId) {
        this.activeDurableRunIds.delete(agentId);
        this.cleanupAgentSubscriptions(agentId);
      }
    } catch (error) {
      logger.error('Failed to discard volatile agent preview', { error, ...input });
      throw error;
    }
  }

  public async getAgents(
    page: number,
    pageSize: number,
    options?: { closed?: boolean; searchName?: string },
  ): Promise<AgentInstanceMetadata[]> {
    this.ensureRepositories();
    try {
      const agents = await repo.getAgents(this.agentInstanceRepository!, page, pageSize, options);
      return await Promise.all(agents.map(async agent => {
        const avatarUrl = await hydrateConversationAvatar(this.dataSource!, this.getAttachmentUploadStore(), agent.id);
        const identity = await hydrateConversationIdentity(this.dataSource!, agent.id);
        return { ...agent, ...identity, ...(avatarUrl === undefined ? {} : { avatarUrl }) };
      }));
    } catch (error) {
      logger.error('Failed to get agent instances', { error });
      throw error;
    }
  }

  public async executeLocalAgentMessage(
    remoteRequest: RemoteAgentExecuteRequest,
    options?: AgentManagementCallOptions,
  ): Promise<MemeLoopRunStatus> {
    if (remoteRequest.target.kind !== 'local') throw new Error('local agent execution requires a local target');
    const { conversationId: agentId, definitionId, requestId, turnId } = remoteRequest.provenance;
    const agent = await this.getAgentMetadata(agentId);
    if (!agent) throw new Error(`Agent instance not found: ${agentId}`);
    if (agent.agentDefId !== definitionId) throw new Error('agent conversation definition mismatch');
    const definition = await this.agentDefinitionService.getAgentDef(agent.agentDefId, agentId);
    if (!definition) throw new Error(`Agent definition not found: ${agent.agentDefId}`);
    if (remoteRequest.attachment?.kind === 'committed') {
      await this.assertAgentAttachmentAuthorized(agentId, remoteRequest.attachment.reference, false);
    }

    const requestPeerId = (await this.deviceNetworkService.getLocalIdentity()).peerId;
    const existingUserRoot = await this.getAgentMessage(turnId);
    const prepared = existingUserRoot?.conversationId === agentId && existingUserRoot.role === 'user'
      ? this.runTurnRequestFromPersistedUserRoot({
        conversationId: agentId,
        definitionId: agent.agentDefId,
        message: remoteRequest.message,
        requestId,
        turnId,
      }, existingUserRoot)
      : await this.createAgentDeviceRpcRunTurn(
        remoteRequest,
        await this.captureBeforeTurnCommitMap(agentId),
      );

    await this.updateAgentStatusBestEffort(agentId, { state: 'working', modified: new Date() });
    let handle: MemeLoopRunHandle | undefined;
    let terminalStatusPersisted = false;
    const runTerminalStates = new Map<string, AgentInstanceState>();
    const durableRuntime = await this.getDurableAgentRuntime();
    const unsubscribeRuntime = durableRuntime.subscribeToUpdates(agentId, update => {
      if (update.type !== 'agent-step' || update.runId === undefined) return;
      const current = runTerminalStates.get(update.runId) ?? 'completed';
      runTerminalStates.set(update.runId, resolveAgentToolLoopTerminalState(update.step, current));
    });
    try {
      options?.signal?.throwIfAborted();
      handle = await durableRuntime.sendMessage({
        ...prepared,
        ...(remoteRequest.sendMode === undefined ? {} : { sendMode: remoteRequest.sendMode }),
        requestPeerId,
        ...(prepared.userMessage === undefined ? {} : {
          userMessage: {
            ...prepared.userMessage,
            messageId: turnId,
            turnId,
            originNodeId: requestPeerId,
          },
        }),
      });
      this.trackDurableRun(agentId, handle.runId);
      if (remoteRequest.attachment?.kind === 'committed') {
        this.getAttachmentUploadStore().consumeCommittedScope(agentId, remoteRequest.attachment.reference);
      }
      const terminal = await this.waitForDurableRun(handle, options?.signal);
      if (terminal.state === 'failed') {
        await this.updateAgentStatusBestEffort(agentId, { state: 'failed', modified: new Date() });
        terminalStatusPersisted = true;
        throw this.createDurableRunFailure(terminal);
      }
      if (terminal.state === 'cancelled') {
        await this.updateAgentStatusBestEffort(agentId, { state: 'canceled', modified: new Date() });
        terminalStatusPersisted = true;
        throw new Error('agent_run_cancelled');
      }
      // The durable runtime keeps transport lifecycle states separate from
      // Core's loop terminal state. Consume Core's canonical projection of
      // the streamed steps so ask-question can remain input-required without
      // teaching Desktop the shape of step payloads.
      const projectedState = runTerminalStates.get(handle.runId) ?? 'completed';
      // Core's step reducer also reports transient calling-llm progress. Once
      // the durable run has completed, settle that progress just as Core's
      // runAgentToolLoopTurn does, while preserving input-required and failures.
      const completedState = projectedState === 'working' || projectedState === 'submitted' ? 'completed' : projectedState;
      await this.updateAgentStatusBestEffort(agentId, { state: completedState, modified: new Date() });
      if (
        definition.heartbeat?.enabled && !agent.volatile && !requestId.startsWith(`heartbeat:${agentId}:`) &&
        (await this.getConversationMeta(agentId))?.isUserInitiated !== false
      ) {
        const heartbeat = (await this.agentDefinitionService.getAgentDef(agent.agentDefId))?.heartbeat;
        if (heartbeat?.enabled) startHeartbeat(agentId, definition.id, heartbeat, this, { createdBy: 'agent-definition' });
        else stopHeartbeat(agentId);
      }
      return terminal;
    } catch (error) {
      if (!terminalStatusPersisted) {
        if (options?.signal?.aborted) {
          if (handle) await durableRuntime.cancelRun(handle.runId);
          await this.updateAgentStatusBestEffort(agentId, { state: 'canceled', modified: new Date() });
        } else {
          await this.updateAgentStatusBestEffort(agentId, { state: 'failed', modified: new Date() });
        }
      }
      throw error;
    } finally {
      unsubscribeRuntime();
      if (handle) {
        runTerminalStates.delete(handle.runId);
        this.untrackDurableRun(agentId, handle.runId);
      }
    }
  }

  private async captureBeforeTurnCommitMap(agentId: string): Promise<Record<string, { wikiFolderLocation: string; commitHash: string }>> {
    const beforeCommitMap: Record<string, { wikiFolderLocation: string; commitHash: string }> = {};
    try {
      for (const workspace of await this.workspaceService.getWorkspacesAsList()) {
        if (!isWikiWorkspace(workspace)) continue;
        try {
          const commitHash = await this.gitService.callGitOpForWorkspace(workspace.id, 'getHeadCommitHash', workspace.wikiFolderLocation);
          beforeCommitMap[workspace.id] = { wikiFolderLocation: workspace.wikiFolderLocation, commitHash };
        } catch (error: unknown) {
          // A workspace without a Git HEAD cannot participate in rollback.
          logger.debug('Skipping workspace without a Git HEAD during rollback snapshot', {
            agentId,
            workspaceId: workspace.id,
            error,
          });
        }
      }
      logger.debug('Recorded before-turn commit hashes', { agentId, workspaceCount: Object.keys(beforeCommitMap).length });
    } catch (error) {
      logger.warn('Failed to record before-turn commit hashes', { agentId, error });
    }
    return beforeCommitMap;
  }

  public subscribeToAgentRunStatus(conversationId: string, runId: string) {
    return from(this.getDurableAgentRuntime()).pipe(
      switchMap(runtime => observeRun(runtime, { conversationId, runId }, id => this.getAgentRunStatus(id))),
    );
  }

  private waitForDurableRun({ conversationId, runId }: MemeLoopRunHandle, signal?: AbortSignal) {
    return waitForTerminalRun(this.subscribeToAgentRunStatus(conversationId, runId), signal);
  }

  private runTurnRequestFromPersistedUserRoot(
    request: Omit<AgentDeviceRpcRunTurnRequest, 'userMessage'>,
    message: ChatMessage,
  ): AgentDeviceRpcRunTurnRequest {
    return {
      ...request,
      message: message.content,
      userMessage: agentDeviceRpcPendingUserMessageFromChatMessage(message),
    };
  }

  private createDurableRunFailure(status: MemeLoopRunStatus): AgentRunFailure {
    return new AgentRunFailure(
      status.error ?? createAgentRunError({
        code: 'INTERNAL',
        messageKey: AGENT_RUN_ERROR_MESSAGE_KEYS.INTERNAL,
        retryable: false,
      }),
    );
  }

  private agentRunError(detail: AgentRunError): AgentRunFailure {
    return new AgentRunFailure(detail);
  }

  private trackDurableRun(conversationId: string, runId: string): void {
    const runIds = this.activeDurableRunIds.get(conversationId) ?? new Set<string>();
    runIds.add(runId);
    this.activeDurableRunIds.set(conversationId, runIds);
  }

  private untrackDurableRun(conversationId: string, runId: string): void {
    const runIds = this.activeDurableRunIds.get(conversationId);
    runIds?.delete(runId);
    if (runIds?.size === 0) this.activeDurableRunIds.delete(conversationId);
  }

  public async continueAgentConversation(conversationId: string, requestId: string): Promise<MemeLoopRunHandle> {
    const agent = await this.getAgentMetadata(conversationId);
    if (!agent || agent.closed || agent.volatile) throw new Error('conversation_continue_unavailable');
    const runtime = await this.getDurableAgentRuntime();
    const handle = await runtime.continueConversation({ conversationId, requestId });
    this.trackDurableRun(conversationId, handle.runId);
    await this.updateAgentStatusBestEffort(conversationId, { state: 'working', modified: new Date() });
    void this.waitForDurableRun(handle).then(status =>
      this.updateAgentStatusBestEffort(conversationId, {
        state: status.state === 'cancelled' ? 'canceled' : status.state === 'failed' ? 'failed' : 'completed',
        modified: new Date(),
      })
    ).catch((error: unknown) => logger.error('Failed to observe continued agent run', { error, conversationId }))
      .finally(() => {
        this.untrackDurableRun(conversationId, handle.runId);
      });
    return handle;
  }

  public async executeAgentRun(request: AgentDeviceRpcRunTurnRequest): Promise<MemeLoopRunHandle> {
    const agent = await this.getAgentMetadata(request.conversationId);
    if (!agent || agent.closed || agent.agentDefId !== request.definitionId) {
      throw new Error('agent conversation definition mismatch');
    }
    const definition = await this.agentDefinitionService.getAgentDef(request.definitionId, request.conversationId);
    if (!definition) throw new Error('agent definition not found');
    const instanceModel = request.modelConfig ?? agent.modelConfig;
    if (instanceModel === undefined && definition.modelConfig === undefined) {
      const globalModel = (await this.externalAPIService.getAIConfig()).default;
      if (!globalModel?.providerId || !globalModel.modelId) {
        throw this.agentRunError(createAgentRunError({
          code: 'PROVIDER_CONFIGURATION_MISSING',
          messageKey: AGENT_RUN_ERROR_MESSAGE_KEYS.PROVIDER_CONFIGURATION_MISSING,
          retryable: false,
          localizedParams: { settingField: 'model' },
          settingTarget: { kind: 'runtime', section: 'agent' },
        }));
      }
    }
    const requestPeerId = (await this.deviceNetworkService.getLocalIdentity()).peerId;
    for (const reference of request.userMessage?.attachments ?? []) {
      await this.assertAgentAttachmentAuthorized(request.conversationId, reference, false);
    }
    const handle = await (await this.getDurableAgentRuntime()).sendMessage({
      ...request,
      requestPeerId,
      ...(request.userMessage === undefined
        ? {}
        : {
          userMessage: {
            ...request.userMessage,
            messageId: request.turnId,
            turnId: request.turnId,
            originNodeId: requestPeerId,
          },
        }),
    });
    for (const reference of request.userMessage?.attachments ?? []) {
      this.getAttachmentUploadStore().consumeCommittedScope(request.conversationId, reference);
    }
    return handle;
  }

  public async executeAgentRunForRenderer(
    request: AgentDeviceRpcRunTurnRequest,
  ): Promise<RendererAgentRunResult<MemeLoopRunHandle>> {
    return this.rendererAgentRunResult(() => this.executeAgentRun(request));
  }

  public async prepareAgentDeviceRpcRunTurn(request: RemoteAgentExecuteRequest): Promise<AgentDeviceRpcRunTurnRequest> {
    const { provenance } = request;
    const agent = await this.getAgentMetadata(provenance.conversationId);
    if (!agent || agent.closed || agent.agentDefId !== provenance.definitionId) {
      throw new Error('agent conversation definition mismatch');
    }
    if (request.attachment?.kind === 'source') {
      throw new TypeError('attachment source must be committed before crossing the Desktop host boundary');
    }
    if (request.attachment?.kind === 'committed') {
      await this.assertAgentAttachmentAuthorized(provenance.conversationId, request.attachment.reference, false);
    }
    const modelConfig = request.modelConfig ?? (request.target.kind === 'remote' ? await this.pinConversationModelConfig(provenance.conversationId) : undefined);
    if (modelConfig) assertAgentModelConfig(modelConfig);
    return { ...await this.createAgentDeviceRpcRunTurn(request), ...(modelConfig && { modelConfig }) };
  }

  public async prepareAgentDeviceRpcRunTurnForRenderer(
    request: RemoteAgentExecuteRequest,
  ): Promise<RendererAgentRunResult<AgentDeviceRpcRunTurnRequest>> {
    return this.rendererAgentRunResult(() => this.prepareAgentDeviceRpcRunTurn(request));
  }

  private async rendererAgentRunResult<T>(operation: () => Promise<T>): Promise<RendererAgentRunResult<T>> {
    try {
      return { kind: 'success', value: await operation() };
    } catch (error) {
      const agentRunError = extractAgentRunError(error);
      if (agentRunError) return { kind: 'agent-run-error', error: agentRunError };
      throw error;
    }
  }

  public async getActiveAgentRun(conversationId: string): Promise<MemeLoopRunHandle | undefined> {
    const localPeerId = await this.getLocalNodeId();
    const meta = await this.getAgentConversationMeta(localPeerId, conversationId);
    if (
      !meta?.definitionId || meta.conversationId !== conversationId || (meta.lifecycle && meta.lifecycle.state !== 'active') ||
      (meta.executionPeerId && meta.executionPeerId !== localPeerId)
    ) return undefined;
    const store = new DesktopAgentRunStateStore(this.dataSource!);
    const select = () => store.getActiveRunHandle(conversationId, meta.definitionId, localPeerId);
    const candidate = await select();
    if (!candidate) return undefined;
    // Core's status read waits for startup recovery, which can retire or promote queued work.
    const status = await (await this.getDurableAgentRuntime()).getRunStatus(candidate.runId);
    return status?.state === 'running' ? candidate : select();
  }

  public async getAgentRunStatus(runId: string): Promise<MemeLoopRunStatus | undefined> {
    const status = await (await this.getDurableAgentRuntime()).getRunStatus(runId);
    if (status?.state === 'failed') await this.persistDurableRunError(status);
    return status;
  }

  public async cancelAgentRun(runId: string): Promise<boolean> {
    const runtime = await this.getDurableAgentRuntime();
    const run = await runtime.getRunStatus(runId);
    const goal = run ? await this.goalCoordinator?.pauseConversation(run.conversationId) : undefined;
    const cancelled = await runtime.cancelRun(runId);
    return cancelled || (goal?.status === 'paused' && goal.pendingRound?.runId === runId);
  }

  private async assertAgentAttachmentAuthorized(
    conversationId: string,
    reference: AttachmentReference,
    consumeCommittedScope: boolean,
  ): Promise<void> {
    this.ensureRepositories();
    const storedReference = await this.getAttachmentUploadStore().getReference(reference.contentHash);
    if (
      !storedReference || storedReference.contentHash !== reference.contentHash ||
      storedReference.size !== reference.size
    ) throw new Error('attachment blob does not match its event-scoped reference');
    const hasCommittedScope = consumeCommittedScope
      ? this.getAttachmentUploadStore().consumeCommittedScope(conversationId, reference)
      : this.getAttachmentUploadStore().hasCommittedScope(conversationId, reference);
    const alreadyReferenced = hasCommittedScope
      ? false
      : await conversationEventQueries.conversationReferencesAttachment(this.dataSource!, conversationId, reference.contentHash, reference);
    if (!hasCommittedScope && !alreadyReferenced) {
      throw new Error('attachment is not authorized for this conversation');
    }
  }

  private async createAgentDeviceRpcRunTurn(
    request: RemoteAgentExecuteRequest,
    beforeCommitMap?: Record<string, { wikiFolderLocation: string; commitHash: string }>,
    metadata?: Readonly<Record<string, unknown>>,
  ): Promise<AgentDeviceRpcRunTurnRequest> {
    const { provenance } = request;
    const userMessage = await createAgentDeviceRpcPendingUserMessage({
      request,
      beforeCommitMap,
      metadata: request.target.kind === 'remote' ? { ...metadata, replyFormat: this.preferenceService.getPreferences().agentMessageFormat } : metadata,
    });
    const fork = await this.dataSource!.getRepository(ConversationForkEntity).findOne({
      where: { targetConversationId: provenance.conversationId, replacementMessageId: provenance.turnId },
    });
    if (fork) {
      if (request.message !== fork.replacementText) throw new Error('conversation_fork_content_mismatch');
      const { beforeCommitMap: _beforeCommitMap, wikiContextPrefixLength: _wikiContextPrefixLength, ...sourceMetadata } = fork.source.metadata ?? {};
      userMessage.parts = [
        { type: 'text', text: request.message },
        ...fork.source.parts.filter(part => part.type === 'attachment'),
      ];
      if (fork.source.attachments !== undefined) userMessage.attachments = fork.source.attachments;
      userMessage.metadata = {
        ...sourceMetadata,
        ...userMessage.metadata,
        memeloopBranch: {
          ...conversationBranchIdentity(fork.source),
          variantConversationId: provenance.conversationId,
          variantMessageId: provenance.turnId,
        },
      };
    }
    return {
      conversationId: provenance.conversationId,
      definitionId: provenance.definitionId,
      requestId: provenance.requestId,
      turnId: provenance.turnId,
      message: userMessage.content ?? request.message,
      ...(request.sendMode === undefined ? {} : { sendMode: request.sendMode }),
      userMessage,
    };
  }

  public async cancelAgent(agentId: string): Promise<void> {
    stopHeartbeat(agentId);
    await this.goalCoordinator?.pauseConversation(agentId);
    const durableRunIds = [...(this.activeDurableRunIds.get(agentId) ?? [])];
    await (await this.getDurableAgentRuntime()).cancelAgent(agentId);
    if (durableRunIds.length > 0) {
      try {
        await this.updateAgent(agentId, {
          status: {
            state: 'canceled',
            modified: new Date(),
          },
        });
        logger.info('Canceled agent instance', {
          function: 'cancelAgent',
          agentId,
        });
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error('Failed to cancel agent instance', {
          function: 'cancelAgent',
          error: errorMessage,
        });
        throw error;
      }
    } else {
      logger.warn(`No active operation found for agent: ${agentId}`);
    }
  }

  public closeAgent(agentId: string): Promise<void> {
    return this.deleteAgent(agentId);
  }

  public async resolveToolApproval(resolution: ToolApprovalResolution): Promise<boolean> {
    return this.getMemeLoopRuntime().resolveToolApproval(resolution);
  }

  public async resolveAskQuestion(agentId: string, questionId: string, answer: string): Promise<void> {
    try {
      const agent = await this.getAgentMetadata(agentId);
      if (!agent) throw new Error(`Agent instance not found: ${agentId}`);
      await this.executeLocalAgentMessage({
        target: { kind: 'local' },
        provenance: {
          conversationId: agentId,
          definitionId: agent.agentDefId,
          requestId: `ask-question:${questionId}:request`,
          turnId: `ask-question:${questionId}:turn`,
        },
        message: answer,
      });
      logger.debug('Ask-question resolved via durable local run', { questionId, agentId });
    } catch (error) {
      logger.error('Failed to resolve ask-question', { questionId, error });
      throw error;
    }
  }

  public async getTurnChangedFiles(agentId: string, userMessageId: string): Promise<Array<{ path: string; status: string }>> {
    const userMessage = await this.getAgentMessage(userMessageId);
    if (!userMessage || userMessage.conversationId !== agentId) {
      throw new Error(`User message not found: ${userMessageId}`);
    }

    const beforeCommitMap = userMessage.metadata?.beforeCommitMap as Record<string, { wikiFolderLocation: string; commitHash: string }> | undefined;
    if (!beforeCommitMap || Object.keys(beforeCommitMap).length === 0) {
      return [];
    }

    const allChangedFiles: Array<{ path: string; status: string }> = [];
    for (const [workspaceId, { wikiFolderLocation, commitHash }] of Object.entries(beforeCommitMap)) {
      try {
        const changedFiles = await this.gitService.callGitOpForWorkspace(workspaceId, 'getChangedFilesBetweenCommits', wikiFolderLocation, commitHash);
        for (const file of changedFiles) {
          allChangedFiles.push({ path: file.path, status: file.status });
        }
      } catch (error) {
        logger.warn('Failed to get changed files for workspace', { wikiFolderLocation, error });
      }
    }

    return allChangedFiles;
  }

  public async rollbackTurn(agentId: string, userMessageId: string): Promise<{ rolledBack: number; errors: string[] }> {
    const userMessage = await this.getAgentMessage(userMessageId);
    if (!userMessage || userMessage.conversationId !== agentId) {
      throw new Error(`User message not found: ${userMessageId}`);
    }

    const beforeCommitMap = userMessage.metadata?.beforeCommitMap as Record<string, { wikiFolderLocation: string; commitHash: string }> | undefined;
    if (!beforeCommitMap || Object.keys(beforeCommitMap).length === 0) {
      return { rolledBack: 0, errors: ['No commit snapshot recorded for this turn'] };
    }

    let rolledBack = 0;
    const errors: string[] = [];
    for (const [workspaceId, { wikiFolderLocation, commitHash }] of Object.entries(beforeCommitMap)) {
      try {
        // Get the list of files that changed since the beforeCommitHash
        const changedFiles = await this.gitService.callGitOpForWorkspace(workspaceId, 'getChangedFilesBetweenCommits', wikiFolderLocation, commitHash);

        if (changedFiles.length === 0) continue;

        // Restore each file to its state at the beforeCommitHash
        for (const file of changedFiles) {
          try {
            await this.gitService.callGitOpForWorkspace(workspaceId, 'restoreFileFromCommit', wikiFolderLocation, commitHash, file.path);
            rolledBack++;
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            errors.push(`Failed to restore ${file.path}: ${errorMessage}`);
          }
        }

        logger.info('Rolled back files for workspace', { wikiFolderLocation, fileCount: changedFiles.length, rolledBack });
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        errors.push(`Failed to get changed files for ${wikiFolderLocation}: ${errorMessage}`);
      }
    }

    // Mark the turn as rolled back in user message metadata.
    // Note: rollback restores files to working tree + staging area but does NOT create a new commit.
    // The next scheduled commitAndSync will commit the restored state as a new change.
    // Message events are immutable. A future annotation event can expose the
    // rollback marker without rewriting the canonical user message.

    return { rolledBack, errors };
  }

  public async setAgentHeartbeat(agentId: string, heartbeat: AgentHeartbeatConfig): Promise<void> {
    this.ensureRepositories();

    const entity = await this.agentInstanceRepository!.findOne({ where: { id: agentId } });
    if (!entity) {
      throw new Error(`Agent instance not found: ${agentId}`);
    }
    if (!entity.agentDefId) {
      throw new Error(`Agent definition not found for instance: ${agentId}`);
    }

    const agentDefinition = await this.agentDefinitionService.getAgentDef(entity.agentDefId);
    if (!agentDefinition) {
      throw new Error(`Agent definition not found: ${entity.agentDefId}`);
    }

    if (!Number.isSafeInteger(heartbeat.intervalSeconds) || heartbeat.intervalSeconds < 60 || heartbeat.message.trim().length === 0) {
      throw new TypeError('invalid agent heartbeat configuration');
    }

    await this.agentDefinitionService.updateAgentDef({
      id: agentDefinition.id,
      heartbeat,
    });

    if (heartbeat.enabled && !entity.volatile) {
      startHeartbeat(agentId, agentDefinition.id, heartbeat, this, { createdBy: 'settings-ui' });
    } else {
      stopHeartbeat(agentId);
    }

    logger.info('Background heartbeat upserted from UI', {
      agentId,
      enabled: heartbeat.enabled,
      intervalSeconds: heartbeat.intervalSeconds,
      activeHoursStart: heartbeat.activeHoursStart,
      activeHoursEnd: heartbeat.activeHoursEnd,
    });
  }

  // ── ScheduledTask CRUD ────────────────────────────────────────────────────

  public async createScheduledTask(input: CreateScheduledTaskInput, options?: AgentManagementCallOptions): Promise<ScheduledTask> {
    return stmAddTask(input, options);
  }

  public async updateScheduledTask(taskId: string, patch: ScheduledTaskRpcUpdatePatch, options?: AgentManagementCallOptions): Promise<ScheduledTask> {
    return stmUpdateTask(taskId, patch, options);
  }

  public async updateScheduledTaskScoped(
    scope: ScheduledTaskRpcScopedTaskRequest,
    patch: ScheduledTaskRpcUpdatePatch,
    options?: AgentManagementCallOptions,
  ): Promise<ScheduledTask> {
    return stmUpdateTaskScoped(scope, patch, options);
  }

  public async deleteScheduledTask(taskId: string): Promise<void> {
    return stmRemoveTask(taskId);
  }

  public async deleteScheduledTaskScoped(scope: ScheduledTaskRpcScopedTaskRequest, options?: AgentManagementCallOptions): Promise<void> {
    return stmRemoveTaskScoped(scope, options);
  }

  public async getScheduledTaskByScope(scope: ScheduledTaskRpcScopedTaskRequest, options?: AgentManagementCallOptions): Promise<ScheduledTask | undefined> {
    return stmGetTaskByScope(scope, options);
  }

  public async listScheduledTasks(options?: ListScheduledTasksOptions): Promise<ScheduledTask[]> {
    return stmGetActiveTasks(options);
  }

  public async listScheduledTasksForAgent(agentInstanceId: string, options?: ListScheduledTasksOptions): Promise<ScheduledTaskPage> {
    return stmGetScheduledTaskPageForAgent(agentInstanceId, options);
  }

  public async getCronPreviewDates(expression: string, timezone?: string, count = 3): Promise<string[]> {
    return stmGetCronPreviewDates(expression, timezone, count);
  }

  public subscribeToAgentUpdates(agentId: string): Observable<AgentRuntimeView | undefined>;
  /**
   * Subscribe to agent instance message status updates
   */
  public subscribeToAgentUpdates(agentId: string, messageId: string): Observable<AgentInstanceLatestStatus | undefined>;
  public subscribeToAgentUpdates(agentId: string, messageId?: string): Observable<AgentRuntimeView | AgentInstanceLatestStatus | undefined> {
    // If messageId provided, subscribe to specific message status updates
    if (messageId) {
      const statusKey = `${agentId}:${messageId}`;
      if (!this.statusSubjects.has(statusKey)) {
        this.statusSubjects.set(statusKey, new BehaviorSubject<AgentInstanceLatestStatus | undefined>(undefined));

        // Try to get initial status
        Promise.all([this.getAgentMetadata(agentId), this.getAgentMessage(messageId)]).then(([agent, message]) => {
          if (agent && message?.conversationId === agentId) {
            const status: AgentInstanceLatestStatus = {
              state: agent.status.state,
              message,
              modified: new Date(message.timestamp),
            };
            this.statusSubjects.get(statusKey)?.next(status);
          }
        }).catch((error: unknown) => {
          logger.error('Failed to get initial status for message', { function: 'subscribeToAgentUpdates', error });
        });
      }

      return this.statusSubjects.get(statusKey)!.asObservable();
    }

    // If no messageId is provided, emit metadata plus message deltas. The
    // renderer loads its initial bounded page explicitly; an observable must
    // never replay a complete or 200-message snapshot on every token update.
    if (!this.agentInstanceSubjects.has(agentId)) {
      this.agentInstanceSubjects.set(agentId, new BehaviorSubject<AgentRuntimeView | undefined>(undefined));

      // Try to get initial data
      this.getAgentMetadata(agentId).then(agent => {
        this.agentInstanceSubjects.get(agentId)?.next(agent);
      }).catch((error: unknown) => {
        logger.error('Failed to get initial agent data', { function: 'subscribeToAgentUpdates', error });
      });
    }

    return this.agentInstanceSubjects.get(agentId)!.asObservable();
  }

  public subscribeToConversationListUpdates(): Observable<null> {
    this.ensureRepositories();
    return observeConversationListUpdates(this.dataSource!);
  }

  public subscribeToConversationUpdates(conversationId: string): Observable<AgentConversationUpdate> {
    let subject = this.conversationSubjects.get(conversationId);
    if (!subject) {
      subject = new Subject<AgentConversationUpdate>();
      this.conversationSubjects.set(conversationId, subject);
    }
    return subject.asObservable();
  }

  private async getConversationState(conversationId: string): Promise<{ revision: string; totalMessages: number }> {
    this.ensureRepositories();
    const state = await this.dataSource!.getRepository(ConversationTimelineStateEntity).findOne({
      where: { conversationId },
      select: { revision: true, totalMessages: true },
    });
    return { revision: String(state?.revision ?? 0), totalMessages: state?.totalMessages ?? 0 };
  }

  private async getConversationRevision(conversationId: string): Promise<string> {
    return (await this.getConversationState(conversationId)).revision;
  }

  private toConversationProjection(message: ChatMessage, streaming = false): AgentConversationMessageProjection {
    return streaming
      ? projectTransientConversationMessageForList(message, 256 * 1024)
      : projectConversationMessageForList(message, 256 * 1024);
  }

  private async serializeConversationPublication(
    conversationId: string,
    operation: () => Promise<void>,
  ): Promise<void> {
    const previousQueue = this.conversationInvalidationQueues.get(conversationId) ?? Promise.resolve();
    const nextQueue = previousQueue.catch((error: unknown) => {
      logger.error('Previous conversation publication failed before the queue recovered', {
        conversationId,
        error,
        function: 'serializeConversationPublication',
      });
    }).then(operation);
    this.conversationInvalidationQueues.set(conversationId, nextQueue);
    try {
      await nextQueue;
    } finally {
      if (this.conversationInvalidationQueues.get(conversationId) === nextQueue) {
        this.conversationInvalidationQueues.delete(conversationId);
      }
    }
  }

  private async publishConversationMessage(
    message: ChatMessage,
    streaming: boolean,
    previousState?: { revision: string; totalMessages: number },
  ): Promise<void> {
    if (message.hidden === true || !this.conversationSubjects.has(message.conversationId)) return;
    const projection = this.toConversationProjection(message, streaming);
    if (streaming) {
      const subject = this.conversationSubjects.get(message.conversationId);
      if (!subject) return;
      subject.next({
        kind: 'projection',
        conversationId: message.conversationId,
        revision: await this.getConversationRevision(message.conversationId),
        streaming: true,
        message: projection,
      });
      return;
    }
    await this.serializeConversationPublication(message.conversationId, async () => {
      const subject = this.conversationSubjects.get(message.conversationId);
      if (!subject) return;
      const currentState = await this.getConversationState(message.conversationId);
      const baseline = this.conversationInvalidationWatermarks.get(message.conversationId) ?? previousState ?? currentState;
      if (Buffer.byteLength(JSON.stringify(projection), 'utf8') > 256 * 1024) {
        logger.warn('Skipped oversized live conversation projection; durable paging remains available', {
          conversationId: message.conversationId,
          messageId: message.messageId,
          streaming,
        });
        this.publishConversationInvalidationAtState(
          subject,
          message.conversationId,
          baseline,
          currentState,
          'append',
        );
        return;
      }
      subject.next({
        kind: 'projection',
        conversationId: message.conversationId,
        revision: currentState.revision,
        streaming: false,
        message: projection,
      });
      // A durable projection advances the same revision chain as an
      // invalidation. Without this watermark, the next invalidation would
      // advertise a stale previousRevision and force an avoidable reset.
      this.conversationInvalidationWatermarks.set(message.conversationId, currentState);
    });
  }

  private publishConversationInvalidationAtState(
    subject: Subject<AgentConversationUpdate>,
    conversationId: string,
    baseline: { revision: string; totalMessages: number },
    currentState: { revision: string; totalMessages: number },
    reason: Extract<AgentConversationUpdate, { kind: 'invalidated' }>['reason'],
  ): void {
    if (currentState.revision === baseline.revision) return;
    this.conversationInvalidationWatermarks.set(conversationId, currentState);
    if (reason === 'append') {
      const appendedMessageCount = currentState.totalMessages - baseline.totalMessages;
      const baselineRevision = Number(baseline.revision);
      const currentRevision = Number(currentState.revision);
      const revisionDelta = currentRevision - baselineRevision;
      if (
        Number.isSafeInteger(appendedMessageCount) && appendedMessageCount > 0 && appendedMessageCount <= 1_000_000 &&
        Number.isSafeInteger(baselineRevision) && Number.isSafeInteger(currentRevision) &&
        revisionDelta === appendedMessageCount
      ) {
        subject.next({
          kind: 'invalidated',
          conversationId,
          previousRevision: baseline.revision,
          revision: currentState.revision,
          reason,
          appendedMessageCount,
        });
        return;
      }
      reason = 'reset';
    }
    subject.next({
      kind: 'invalidated',
      conversationId,
      previousRevision: baseline.revision,
      revision: currentState.revision,
      reason,
    });
  }

  private async publishConversationInvalidation(
    conversationId: string,
    previousState: { revision: string; totalMessages: number },
    reason: Extract<AgentConversationUpdate, { kind: 'invalidated' }>['reason'],
  ): Promise<void> {
    if (reason === 'tombstone' || reason === 'reset') this.memeLoopRuntime?.clearRequestHistory(conversationId);
    if (!this.conversationSubjects.has(conversationId)) return;
    await this.serializeConversationPublication(conversationId, async () => {
      const subject = this.conversationSubjects.get(conversationId);
      if (!subject) return;
      const currentState = await this.getConversationState(conversationId);
      const baseline = this.conversationInvalidationWatermarks.get(conversationId) ?? previousState;
      this.publishConversationInvalidationAtState(subject, conversationId, baseline, currentState, reason);
    });
  }

  /**
   * Notify agent subscription of updates
   * @param agentId Agent ID
   * @param agentData Agent data to use for notification
   */
  private notifyAgentUpdate(agentId: string, agentData: AgentRuntimeView): void {
    try {
      // Only notify if there are active subscriptions
      if (this.agentInstanceSubjects.has(agentId)) {
        // Metadata subscriptions never carry transcript content. Conversation
        // projections use subscribeToConversationUpdates with revision checks.
        // Select the exact Core view instead of trusting TypeScript's erased
        // structural type: callers can otherwise leak an AgentInstanceModel's
        // unbounded `messages` array through this renderer IPC boundary.
        this.agentInstanceSubjects.get(agentId)?.next(projectAgentRuntimeView(agentData));
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Failed to notify agent update: ${errorMessage}`);
    }
  }

  public async saveUserMessage(userMessage: ChatMessage): Promise<void> {
    this.ensureRepositories();
    try {
      await this.insertConversationEventsIfAbsent([messageToConversationEvent(userMessage)]);
    } catch (error) {
      logger.error('Failed to save user message', {
        error,
        messageId: userMessage.messageId,
        agentId: userMessage.conversationId,
      });
      throw error;
    }
  }

  public debounceUpdateMessage(
    message: ChatMessage,
    agentId?: string,
    _debounceMs = 300,
  ): void {
    const messageId = message.messageId;

    // Update status subscribers for specific message if available
    if (agentId) {
      const statusKey = `${agentId}:${messageId}`;
      if (this.statusSubjects.has(statusKey)) {
        this.statusSubjects.get(statusKey)?.next({
          state: 'working',
          message,
          modified: new Date(message.timestamp),
        });
      }
    }

    // Streaming/interactive updates are transient renderer deltas. Completed
    // immutable messages are persisted only by appendLocalEvent.
    if (agentId) {
      void this.publishConversationMessage(message, true)
        .catch((error: unknown) => logger.warn('Failed to publish transient conversation projection', { agentId, messageId, error }));
    }
  }

  public async dispose(): Promise<void> {
    this.attachmentPreferences?.unsubscribe();
    this.conversationInbox?.dispose();
    this.conversationInbox = undefined;
    for (const save of this.attachmentSaves.values()) save.abort();
    // Stop scheduling turns immediately, even if a network download is still unwinding.
    await Promise.all([this.goalCoordinator?.suspend(), this.prefetch.dispose()]);
    this.goalCoordinator = undefined;
    await this.backgroundTasks?.shutdown();
    this.backgroundTasks = undefined;
    this.backgroundNode = undefined;
    await this.memeLoopRuntime?.dispose();
    this.memeLoopRuntime = null;
    for (const subject of this.agentInstanceSubjects.values()) subject.complete();
    for (const subject of this.statusSubjects.values()) subject.complete();
    for (const subject of this.conversationSubjects.values()) subject.complete();
    this.agentInstanceSubjects.clear();
    this.statusSubjects.clear();
    this.conversationSubjects.clear();
    this.conversationInvalidationWatermarks.clear();
    this.conversationInvalidationQueues.clear();
    this.durableErrorPersistence.clear();
    await this.attachmentUploadStore?.dispose();
    this.attachmentUploadStore = null;
  }
}
