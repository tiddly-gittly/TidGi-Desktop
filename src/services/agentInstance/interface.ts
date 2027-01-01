import { ProxyPropertyType } from 'electron-ipc-cat/common';
import type {
  AgentCommittedAttachment,
  AgentConversationMessagePage,
  AgentConversationMessagePageOptions,
  AgentConversationMessageWindowRequest,
  AgentConversationMessageWindowResult,
  AgentConversationUpdate,
  AgentDeviceRpcDeleteTurnRequest,
  AgentDeviceRpcDeleteTurnResponse,
  AgentDeviceRpcGetTurnDetailRequest,
  AgentDeviceRpcGetTurnDetailResponse,
  AgentDeviceRpcRetryTurnRequest,
  AgentDeviceRpcRetryTurnResponse,
  AgentDeviceRpcRunTurnRequest,
  AgentHeartbeatConfig,
  AgentInstanceLatestStatus,
  AgentInstanceMetadata,
  AgentInstanceMetadataUpdate,
  AgentManagementCallOptions,
  AgentModelConfig,
  AgentRunError,
  AgentRuntimeRpcStorage,
  AgentRuntimeView,
  AttachmentReference,
  ChatMessage,
  CompactionCandidatePage,
  ConversationEvent,
  ConversationEventDraft,
  ConversationEventPage,
  ConversationFullContentMessagePage,
  ConversationListPage,
  ConversationMessageDetailRange,
  ConversationMessageIdentity,
  ConversationMessagePage,
  ConversationMeta,
  ConversationTimelinePage,
  CreateScheduledTaskInput,
  GetCompactionCandidatePageOptions,
  GetConversationEventPageOptions,
  GetConversationListPageOptions,
  GetConversationMessageWindowAroundOptions,
  GetConversationTimelinePageOptions,
  GetFullContentMessagePageOptions,
  GetMessagePageOptions,
  GetRetainedCompactionControlsOptions,
  GoalClient,
  ListScheduledTasksOptions,
  MemeLoopRunHandle,
  MemeLoopRunStatus,
  MemeLoopRuntime,
  MessageVersionFrontier,
  MessageVersionFrontierCursor,
  MessageVersionFrontierPage,
  PromptPreviewAuditDetailChunk,
  PromptPreviewAuditDetailRequest,
  PromptPreviewAuditPage,
  PromptPreviewAuditPageRequest,
  PromptPreviewAuditReleaseRequest,
  PromptPreviewPreparedExecution,
  PromptPreviewPrepareRequest,
  RemoteAgentExecuteRequest,
  RetainedCompactionControlPage,
  ScheduledTask,
  ScheduledTaskPage,
  ScheduledTaskRpcScopedTaskRequest,
  ScheduledTaskRpcUpdatePatch,
  ToolApprovalResolution,
} from 'memeloop';
import type { MessageDetailPageRequest, MessageDetailTextPage } from 'memeloop/conversation';
import type { Observable } from 'rxjs';

import { AgentChannel } from '@/constants/channels';
import type {
  BeginDesktopAttachmentUploadInput,
  DesktopAttachmentUploadScope,
  ReadDesktopAgentAttachmentChunkInput,
  SaveDesktopAgentAttachmentInput,
  WriteDesktopAttachmentChunkInput,
} from './attachmentUploadProtocol';
import type { ConversationIdentityPatch, ConversationIdentityResult } from './conversationIdentity';
import type { DesktopConversationWorkflow, DesktopWorkflow } from './workflowSettings';

/** Device-relative UI filter; never used to limit the paired sync directory. */
export type DesktopConversationListOptions = GetConversationListPageOptions & {
  query?: { createdOnOtherDevice?: boolean };
};

export type DesktopAgentConfig = Pick<AgentInstanceMetadataUpdate, 'contributions' | 'toolPolicy' | 'workflowInputs'>;

export interface ConversationFolderPage {
  path: string;
  parent: string | null;
  folders: string[];
  offset: number;
  total: number;
  nextOffset?: number;
}

export type ConversationResource = NonNullable<ConversationMeta['resources']>[number];
export type ConversationLocations = Pick<ConversationMeta, 'folder' | 'wiki' | 'resources'>;

/** Clone-safe renderer IPC outcome for a typed agent submission failure. */
export type RendererAgentRunResult<T> =
  | { kind: 'success'; value: T }
  | { kind: 'agent-run-error'; error: AgentRunError };

/**
 * Agent instance service to manage chat instances and messages
 */
export interface IAgentInstanceService extends AgentRuntimeRpcStorage {
  loadConversationEditSource(conversationId: string, messageId: string): Promise<import('memeloop').ConversationEditSource>;
  getPendingConversationBranchReplacement(conversationId: string): Promise<import('memeloop').PendingLocalChatMessage | null>;
  saveConversationEditDraft(input: import('memeloop').ConversationDraftWrite): Promise<number>;
  forkConversation(input: import('memeloop').ConversationForkRequest): Promise<string>;
  stageWikiBranch(input: import('memeloop').ConversationForkRequest, draftRevision: number): Promise<string>;
  preparePendingWikiBranch(conversationId: string): Promise<import('./wikiBranchSubmission').WikiBranchSubmission | null>;
  acknowledgeWikiBranch(handle: MemeLoopRunHandle, finished?: boolean): Promise<void>;
  getConversationBranches(conversationId: string, messageIds: readonly string[]): Promise<import('memeloop').ConversationBranchState[]>;
  conversationWorkspaceChanged$: Observable<{ conversationId: string; workspaceId: string | null }>;
  conversationFolderChanged$: Observable<{ conversationId: string; folder: string | null }>;
  conversationLocationsChanged$: Observable<string>;
  getConversationLocations(conversationId: string): Promise<ConversationLocations>;
  setConversationResources(conversationId: string, resources: ConversationResource[]): Promise<void>;
  setConversationLocation(conversationId: string, peerId: string, change: { folder?: string | null; wiki?: string | null }): Promise<void>;
  listConversationFolders(conversationId: string, peerId: string, path?: string, offset?: number): Promise<ConversationFolderPage>;
  listConversationWikis(conversationId: string, peerId: string): Promise<Array<{ workspaceId: string; title: string }>>;
  openConversationWiki(conversationId: string, peerId: string | null, workspaceId: string): Promise<string>;
  closeConversationWiki(url: string): Promise<void>;
  renderConversationWiki(peerId: string | null, workspaceId: string, text: string): Promise<string>;
  getConversationFolder(conversationId: string): Promise<string | null>;
  setConversationFolder(conversationId: string, folder: string | null): Promise<void>;
  getConversationWorkspace(conversationId: string): Promise<string | null | undefined>;
  setConversationWorkspace(conversationId: string, workspaceId: string | null, source?: 'manual' | 'initial' | 'landing'): Promise<string | null>;
  /** Canonical repository point read used by retry and on-demand detail paths. */
  getMessageById(
    conversationId: string,
    messageId: string,
    callOptions?: { signal?: AbortSignal },
  ): Promise<ChatMessage | null>;
  /** Trusted bounded attachment assembly used by model requests. */
  readAttachmentData(contentHash: string, options?: { signal?: AbortSignal }): Promise<Uint8Array | null>;
  /**
   * Initialize the service on application startup
   */
  initialize(): Promise<void>;

  /**
   * Create a new agent instance from a definition
   * @param agentDefinitionID Agent definition ID, if not provided, will use the default agent
   * @param options Additional options for creating the agent instance
   */
  createAgent(
    agentDefinitionID?: string,
    options?: { id?: string; preview?: boolean; volatile?: boolean; isUserInitiated?: boolean; initialTitle?: string },
  ): Promise<AgentRuntimeView>;
  getOrCreateStartupDraft(sourceWikiId?: string): Promise<AgentRuntimeView>;
  /** Main-process only; deliberately omitted from the renderer IPC descriptor. */
  getDurableAgentRuntime(): Promise<MemeLoopRuntime>;
  getWikiToolRpcHandler(): import('memeloop/device-network').DeviceRpcHandler;
  getPairedToolRpcHandler(): import('memeloop/device-network').DeviceRpcHandler;
  /** Main-process coordinator used by authenticated device RPC. */
  getGoalClient(): GoalClient;
  restoreGoals(): Promise<void>;
  getGoal: GoalClient['get'];
  supportsConversationGoal(conversationId: string): Promise<boolean>;
  getConversationWorkflowCapabilities(conversationId: string): Promise<DesktopConversationWorkflow>;
  getConversationToolGroups(conversationId: string): Promise<DesktopToolCatalog>;
  listAgentWorkflows(): Promise<DesktopWorkflow[]>;
  /** Local-user inbox access; recipient identity is never resolved from a title. */
  searchMentionableConversations(query: string, limit?: number): Promise<Array<{ conversationId: string; title: string }>>;
  deliverConversationMention(input: { requestId: string; sourceConversationId: string; recipientConversationIds: readonly string[]; text: string }): Promise<void>;
  /** Authenticated paired-host RPC uses the same inbox as local tools and UI mentions. */
  sendConversationInbox(input: import('memeloop').ConversationInboxSend): Promise<import('memeloop').ConversationInboxDelivery>;
  startGoal: GoalClient['start'];
  pauseGoal: GoalClient['pause'];
  resumeGoal: GoalClient['resume'];
  completeGoal: GoalClient['complete'];
  /** Main-process only exact-id materialization for authenticated Device RPC. */
  ensureAgentConversation(definitionId: string, conversationId?: string): Promise<{ conversationId: string }>;

  /**
   * Main-process-only durable local execution port. It accepts an idempotent run,
   * waits for its persisted terminal state, and is intentionally omitted from IPC.
   */
  executeLocalAgentMessage(request: RemoteAgentExecuteRequest, options?: AgentManagementCallOptions): Promise<MemeLoopRunStatus>;

  /** Accept one exact-identity durable local run for the shared execution coordinator. */
  executeAgentRun(request: AgentDeviceRpcRunTurnRequest): Promise<MemeLoopRunHandle>;
  continueAgentConversation(conversationId: string, requestId: string): Promise<MemeLoopRunHandle>;
  /** Renderer-facing clone-safe counterpart of executeAgentRun. */
  executeAgentRunForRenderer(request: AgentDeviceRpcRunTurnRequest): Promise<RendererAgentRunResult<MemeLoopRunHandle>>;
  /** Reattach to local work after reopening a view. Observe the handle for its live state. */
  getActiveAgentRun(conversationId: string): Promise<MemeLoopRunHandle | undefined>;
  /** Read the restart-safe terminal/progress state of one durable local run. */
  getAgentRunStatus(runId: string): Promise<MemeLoopRunStatus | undefined>;
  subscribeToAgentRunStatus(conversationId: string, runId: string): Observable<MemeLoopRunStatus | undefined>;
  /** Cancel one exact durable run without cancelling unrelated conversation work. */
  cancelAgentRun(runId: string): Promise<boolean>;

  uploadAgentAvatar(conversationId: string, dataUrl: string): Promise<{ avatarUrl: string }>;
  setAgentAvatarFromAttachment(conversationId: string, contentHash: string | null): Promise<{ avatarUrl: string }>;

  beginAgentAttachmentUpload(input: BeginDesktopAttachmentUploadInput): Promise<{ uploadId: string }>;
  writeAgentAttachmentChunk(input: WriteDesktopAttachmentChunkInput): Promise<{ nextOffset: number }>;
  commitAgentAttachmentUpload(input: DesktopAttachmentUploadScope): Promise<AgentCommittedAttachment>;
  abortAgentAttachmentUpload(input: DesktopAttachmentUploadScope): Promise<void>;
  /** Prepare host-rendered wiki/attachment metadata without persisting a local turn. */
  prepareAgentDeviceRpcRunTurn(request: RemoteAgentExecuteRequest): Promise<AgentDeviceRpcRunTurnRequest>;
  /** Renderer-facing clone-safe counterpart of prepareAgentDeviceRpcRunTurn. */
  prepareAgentDeviceRpcRunTurnForRenderer(request: RemoteAgentExecuteRequest): Promise<RendererAgentRunResult<AgentDeviceRpcRunTurnRequest>>;
  /** Read only an attachment authorized for this exact conversation. */
  readAgentAttachmentChunk(input: ReadDesktopAgentAttachmentChunkInput): Promise<Uint8Array | null>;
  saveAgentAttachmentAs(input: SaveDesktopAgentAttachmentInput): Promise<void>;
  cancelAgentAttachmentSave(requestId: string): Promise<void>;
  clearAgentAttachmentCache(): Promise<{ removedCount: number; removedBytes: number }>;
  preparePromptPreviewExecutionModelRequest(input: PromptPreviewPrepareRequest): Promise<PromptPreviewPreparedExecution>;
  getPromptPreviewAuditPage(input: PromptPreviewAuditPageRequest): Promise<PromptPreviewAuditPage>;
  getPromptPreviewAuditDetail(input: PromptPreviewAuditDetailRequest): Promise<PromptPreviewAuditDetailChunk>;
  releasePromptPreviewAuditSession(input: PromptPreviewAuditReleaseRequest): Promise<void>;
  cancelPromptPreview(requestId: string, conversationId?: string): Promise<void>;
  getPromptPreviewSessionConversationId(sessionId: string, expectedRevision: string): Promise<string>;

  /** Main-process blob-store bindings used by sync; deliberately absent from renderer IPC. */
  getAgentAttachmentReference(contentHash: string, options?: { signal?: AbortSignal }): Promise<AttachmentReference | null>;
  /** Host-only path resolution; intentionally omitted from renderer IPC and sync metadata. */
  getAgentAttachmentLocalPath(contentHash: string, options?: { signal?: AbortSignal }): Promise<string | null>;
  saveAgentAttachment(reference: AttachmentReference, data: Uint8Array, options?: { signal?: AbortSignal }): Promise<void>;
  readAgentAttachmentRange(contentHash: string, offset: number, maxBytes: number, options?: { signal?: AbortSignal }): Promise<Uint8Array | null>;
  stageAttachmentChunk(reference: AttachmentReference, offset: number, data: Uint8Array, options?: { signal?: AbortSignal }): Promise<number>;
  commitStagedAttachment(contentHash: string, options?: { signal?: AbortSignal }): Promise<void>;
  verifyAttachment(contentHash: string, options?: { signal?: AbortSignal }): Promise<boolean>;

  /** Publish metadata committed by another main-process service. */
  refreshConversationMetadata(conversationIds: readonly string[]): Promise<void>;

  /**
   * Subscribe to agent instance updates
   * @param agentId Agent instance ID
   */
  subscribeToAgentUpdates(agentId: string): Observable<AgentRuntimeView | undefined>;
  /**
   * Subscribe to agent instance message status updates
   * @param agentId Agent instance ID
   * @param messageId Message ID
   */
  subscribeToAgentUpdates(agentId: string, messageId: string): Observable<AgentInstanceLatestStatus | undefined>;

  /** Revision-aware bounded conversation projection/invalidation stream. */
  subscribeToConversationListUpdates(): Observable<null>;
  subscribeToConversationUpdates(conversationId: string): Observable<AgentConversationUpdate>;

  /**
   * Get agent instance data by ID
   * @param agentId Agent instance ID
   */
  /** Metadata-only agent read for renderer views. */
  getAgentMetadata(agentId: string): Promise<AgentRuntimeView | undefined>;
  setConversationExecutionPeer(conversationId: string, executionPeerId: string): Promise<void>;
  getBackgroundTaskHost(): import('memeloop').BackgroundTaskRpcHost;
  listBackgroundTasks(conversationId: string, options?: {
    cursor?: string;
    limit?: number;
  }): Promise<{ items: import('memeloop').BackgroundTaskView[]; nextCursor?: string }>;
  cancelBackgroundTask(conversationId: string, taskId: string, revision: number): Promise<import('memeloop').BackgroundTaskView>;
  pinConversationModelConfig(conversationId: string): Promise<AgentModelConfig | undefined>;

  /** Exact renderer/management projection with opaque Core-owned cursors. */
  getAgentMessagePage(agentId: string, options: AgentConversationMessagePageOptions): Promise<AgentConversationMessagePage>;
  /** Main-process storage port; deliberately absent from renderer IPC. */
  getAgentStorageMessagePage(agentId: string, options: GetMessagePageOptions): Promise<ConversationMessagePage>;
  /** Trusted main-process model-context/export port; deliberately absent from renderer IPC. */
  getAgentStorageFullContentMessagePage(
    agentId: string,
    options: GetFullContentMessagePageOptions,
  ): Promise<ConversationFullContentMessagePage>;
  /** Indexed identity-only read; never materializes message content. */
  getAgentMessageIdentity(
    agentId: string,
    messageId: string,
  ): Promise<(ConversationMessageIdentity & { turnId: string }) | null>;
  /** One host-bounded presentation field page; never hydrates the canonical message. */
  readAgentMessageDetailPage(request: MessageDetailPageRequest): Promise<MessageDetailTextPage | null>;
  /** Bounded canonical ChatMessage byte range for detail/export streaming. */
  readAgentMessageDetailRange(
    agentId: string,
    messageId: string,
    offset: number,
    maxBytes: number,
  ): Promise<ConversationMessageDetailRange>;
  /** Bounded UTF-8 reasoning range, independent from answer and generic detail JSON. */
  readAgentMessageReasoningRange(
    agentId: string,
    messageId: string,
    offset: number,
    maxBytes: number,
  ): Promise<ConversationMessageDetailRange>;
  /** Single-transaction absolute seek around a turn/timeline focus. */
  getAgentMessageWindowAround(request: AgentConversationMessageWindowRequest): Promise<AgentConversationMessageWindowResult>;
  /** Main-process storage port; deliberately absent from renderer IPC. */
  getAgentStorageMessageWindowAround(
    agentId: string,
    options: GetConversationMessageWindowAroundOptions,
  ): Promise<import('memeloop').ConversationMessageWindowResult>;
  getAgentConversationListPage(localNodeId: string, options: DesktopConversationListOptions): Promise<ConversationListPage>;
  getAgentConversationMeta(localNodeId: string, conversationId: string): Promise<ConversationMeta | null>;

  /** Bounded absolute-index page for long-conversation timeline navigation. */
  getAgentConversationTimelinePage(agentId: string, options: GetConversationTimelinePageOptions): Promise<ConversationTimelinePage>;
  getMaxAgentLamportClock(agentId: string): Promise<number>;
  getExistingAgentMessageIds(agentId: string, messageIds: string[]): Promise<string[]>;
  getAgentMessage(messageId: string): Promise<ChatMessage | undefined>;
  getAgentTurnDetail(request: AgentDeviceRpcGetTurnDetailRequest): Promise<AgentDeviceRpcGetTurnDetailResponse>;
  deleteConversationTurn(request: AgentDeviceRpcDeleteTurnRequest): Promise<AgentDeviceRpcDeleteTurnResponse>;
  retryConversationTurn(request: AgentDeviceRpcRetryTurnRequest): Promise<AgentDeviceRpcRetryTurnResponse>;
  /** Most recent durable compaction summary, without loading the transcript. */
  getLatestContextCompactionSummary(agentId: string): Promise<ChatMessage | undefined>;
  conversationReferencesAttachment(agentId: string, contentHash: string): Promise<boolean>;
  getAgentCompactionCandidatePage(agentId: string, options: GetCompactionCandidatePageOptions): Promise<CompactionCandidatePage>;
  getAgentRetainedCompactionControls(agentId: string, options: GetRetainedCompactionControlsOptions): Promise<RetainedCompactionControlPage>;
  appendLocalConversationEvent(draft: ConversationEventDraft): Promise<ConversationEvent>;
  appendLocalConversationEventsAtomic(drafts: readonly ConversationEventDraft[]): Promise<ConversationEvent[]>;
  insertConversationEventsIfAbsent(events: readonly ConversationEvent[]): Promise<void>;
  getConversationEventPage(agentId: string, options: GetConversationEventPageOptions): Promise<ConversationEventPage>;
  getConversationEventVersionFrontiers(agentIds?: readonly string[]): Promise<MessageVersionFrontier[]>;
  getConversationEventVersionFrontierPage(options: {
    limit: number;
    after?: MessageVersionFrontierCursor;
    conversationIds?: readonly string[];
  }): Promise<MessageVersionFrontierPage>;
  getConversationEventVersionFrontiersForKeys(keys: readonly MessageVersionFrontierCursor[]): Promise<MessageVersionFrontier[]>;
  /**
   * Update agent instance data
   * @param agentId Agent instance ID
   * @param data Updated data
   */
  updateAgent(agentId: string, data: AgentInstanceMetadataUpdate): Promise<AgentRuntimeView>;
  compactAndUpdateAgentConfig(id: string, expectedDefinitionId: string, config: DesktopAgentConfig): Promise<void>;
  /** Main-process tool only; the current conversation comes from the running agent. */
  updateConversationIdentity(conversationId: string, input: ConversationIdentityPatch, signal: AbortSignal): Promise<ConversationIdentityResult>;
  regenerateConversationTitle(conversationId: string): Promise<void>;

  /**
   * Delete agent instance and all its messages
   * @param agentId Agent instance ID
   */
  deleteAgent(agentId: string): Promise<void>;
  restoreConversation(agentId: string): Promise<void>;
  purgeConversation(agentId: string): Promise<void>;

  /**
   * Irreversibly discard one renderer preview and its disposable conversation
   * rows. The main process validates that the instance is volatile before any
   * data is removed. A temporary definition is deleted only when its exact ID
   * is supplied and it is no longer referenced by another instance.
   */
  discardVolatileAgentPreview(input: {
    agentId?: string;
    temporaryDefinitionId?: string;
  }): Promise<void>;

  /**
   * Cancel current operations for agent instance
   * @param agentId Agent instance ID
   */
  cancelAgent(agentId: string): Promise<void>;

  /**
   * Get all agent instances with pagination and optional filters
   * Only return light-weight instance data without messages to avoid unnecessary payload.
   * @param page Page number
   * @param pageSize Number of items per page
   * @param options Filter options
   */
  getAgents(page: number, pageSize: number, options?: { closed?: boolean; searchName?: string }): Promise<AgentInstanceMetadata[]>;

  /**
   * Close agent instance without deleting it
   * @param agentId Agent instance ID
   */
  closeAgent(agentId: string): Promise<void>;

  /** Schema for portable prompt trees and settings, independent of the workflow host. */
  getPersonaContributionsSchema(): Record<string, unknown>;

  /**
   * Resolve a pending tool approval request from the UI
   * @param approvalId The approval request ID
   * @param decision 'allow' or 'deny'
   */
  resolveToolApproval(resolution: ToolApprovalResolution): Promise<boolean>;

  /**
   * Resolve an ask-question request from the UI through one idempotent durable
   * answer turn. The promise settles only after that answer run is terminal.
   * @param agentId The agent instance ID
   * @param questionId The question ID embedded in the ask-question tool result
   * @param answer The user's answer text
   */
  resolveAskQuestion(agentId: string, questionId: string, answer: string): Promise<void>;

  /**
   * Rollback file changes made during an agent turn.
   * Uses the beforeCommitHash stored in the user message metadata to restore files
   * to their state before the agent turn started.
   * @param agentId Agent instance ID
   * @param userMessageId The user message that started the turn
   * @returns Object with rollback results
   */
  rollbackTurn(agentId: string, userMessageId: string): Promise<{ rolledBack: number; errors: string[] }>;

  /**
   * Get the list of files changed during an agent turn by comparing
   * the beforeCommitHash (stored in user message metadata) with current HEAD.
   * @param agentId Agent instance ID
   * @param userMessageId The user message that started the turn
   * @returns Array of changed files with their status
   */
  getTurnChangedFiles(agentId: string, userMessageId: string): Promise<Array<{ path: string; status: string }>>;

  /** Main-process heartbeat binding using the exact canonical definition field. */
  setAgentHeartbeat(agentId: string, heartbeat: AgentHeartbeatConfig): Promise<void>;

  // ── ScheduledTask CRUD (Phase 2) ──────────────────────────────────────────

  /**
   * Create a new scheduled task and start its timer.
   */
  createScheduledTask(input: CreateScheduledTaskInput, options?: AgentManagementCallOptions): Promise<ScheduledTask>;

  /**
   * Update an existing scheduled task (restarts timer with new config).
   */
  updateScheduledTask(taskId: string, patch: ScheduledTaskRpcUpdatePatch, options?: AgentManagementCallOptions): Promise<ScheduledTask>;

  /** Main-process-only atomic full-scope mutation used by authenticated RPC. */
  updateScheduledTaskScoped(scope: ScheduledTaskRpcScopedTaskRequest, patch: ScheduledTaskRpcUpdatePatch, options?: AgentManagementCallOptions): Promise<ScheduledTask>;

  /**
   * Delete a scheduled task and stop its timer.
   */
  deleteScheduledTask(taskId: string): Promise<void>;

  /** Main-process-only atomic full-scope soft delete used by authenticated RPC. */
  deleteScheduledTaskScoped(scope: ScheduledTaskRpcScopedTaskRequest, options?: AgentManagementCallOptions): Promise<void>;

  /** Main-process-only full-scope lookup used by authenticated RPC. */
  getScheduledTaskByScope(scope: ScheduledTaskRpcScopedTaskRequest, options?: AgentManagementCallOptions): Promise<ScheduledTask | undefined>;

  /**
   * List all active scheduled tasks (from in-memory registry).
   */
  listScheduledTasks(options?: ListScheduledTasksOptions): Promise<ScheduledTask[]>;

  /**
   * List active scheduled tasks for a specific agent instance.
   * Used by TabItem to show the clock indicator.
   */
  listScheduledTasksForAgent(agentInstanceId: string, options?: ListScheduledTasksOptions): Promise<ScheduledTaskPage>;

  /**
   * Return next N run times for a cron expression (for UI preview).
   */
  getCronPreviewDates(expression: string, timezone?: string, count?: number): Promise<string[]>;
}

export interface DesktopToolCatalog {
  remote: boolean;
  groups: string[];
  /** Model-facing call IDs for grouped handlers. No schemas or handler settings cross IPC. */
  callsByGroup?: Record<string, string[]>;
}

/** Main-process-only lifecycle; deliberately absent from the renderer IPC descriptor. */
export interface IAgentInstanceLifecycle {
  dispose(): Promise<void>;
}

export const AgentInstanceServiceIPCDescriptor = {
  channel: AgentChannel.instance,
  properties: {
    getGoal: ProxyPropertyType.Function,
    supportsConversationGoal: ProxyPropertyType.Function,
    getConversationWorkflowCapabilities: ProxyPropertyType.Function,
    getConversationToolGroups: ProxyPropertyType.Function,
    listAgentWorkflows: ProxyPropertyType.Function,
    searchMentionableConversations: ProxyPropertyType.Function,
    deliverConversationMention: ProxyPropertyType.Function,
    startGoal: ProxyPropertyType.Function,
    pauseGoal: ProxyPropertyType.Function,
    resumeGoal: ProxyPropertyType.Function,
    completeGoal: ProxyPropertyType.Function,
    cancelAgent: ProxyPropertyType.Function,
    cancelAgentRun: ProxyPropertyType.Function,
    cancelPromptPreview: ProxyPropertyType.Function,
    abortAgentAttachmentUpload: ProxyPropertyType.Function,
    beginAgentAttachmentUpload: ProxyPropertyType.Function,
    uploadAgentAvatar: ProxyPropertyType.Function,
    setAgentAvatarFromAttachment: ProxyPropertyType.Function,
    closeAgent: ProxyPropertyType.Function,
    createAgent: ProxyPropertyType.Function,
    getOrCreateStartupDraft: ProxyPropertyType.Function,
    deleteAgent: ProxyPropertyType.Function,
    restoreConversation: ProxyPropertyType.Function,
    purgeConversation: ProxyPropertyType.Function,
    discardVolatileAgentPreview: ProxyPropertyType.Function,
    commitAgentAttachmentUpload: ProxyPropertyType.Function,
    getAgentMetadata: ProxyPropertyType.Function,
    pinConversationModelConfig: ProxyPropertyType.Function,
    setConversationExecutionPeer: ProxyPropertyType.Function,
    listBackgroundTasks: ProxyPropertyType.Function,
    cancelBackgroundTask: ProxyPropertyType.Function,
    regenerateConversationTitle: ProxyPropertyType.Function,
    getActiveAgentRun: ProxyPropertyType.Function,
    getAgentRunStatus: ProxyPropertyType.Function,
    getAgentMessagePage: ProxyPropertyType.Function,
    getAgentMessageIdentity: ProxyPropertyType.Function,
    readAgentMessageDetailRange: ProxyPropertyType.Function,
    readAgentMessageDetailPage: ProxyPropertyType.Function,
    readAgentMessageReasoningRange: ProxyPropertyType.Function,
    getAgentMessageWindowAround: ProxyPropertyType.Function,
    getAgentConversationListPage: ProxyPropertyType.Function,
    getAgentConversationTimelinePage: ProxyPropertyType.Function,
    getMaxAgentLamportClock: ProxyPropertyType.Function,
    getExistingAgentMessageIds: ProxyPropertyType.Function,
    getAgentMessage: ProxyPropertyType.Function,
    getAgentTurnDetail: ProxyPropertyType.Function,
    deleteConversationTurn: ProxyPropertyType.Function,
    retryConversationTurn: ProxyPropertyType.Function,
    continueAgentConversation: ProxyPropertyType.Function,
    getLatestContextCompactionSummary: ProxyPropertyType.Function,
    getAgents: ProxyPropertyType.Function,
    getPersonaContributionsSchema: ProxyPropertyType.Function,
    getPromptPreviewAuditDetail: ProxyPropertyType.Function,
    getPromptPreviewAuditPage: ProxyPropertyType.Function,
    getPromptPreviewSessionConversationId: ProxyPropertyType.Function,
    resolveToolApproval: ProxyPropertyType.Function,
    resolveAskQuestion: ProxyPropertyType.Function,
    rollbackTurn: ProxyPropertyType.Function,
    executeAgentRun: ProxyPropertyType.Function,
    executeAgentRunForRenderer: ProxyPropertyType.Function,
    prepareAgentDeviceRpcRunTurnForRenderer: ProxyPropertyType.Function,
    releasePromptPreviewAuditSession: ProxyPropertyType.Function,
    subscribeToAgentUpdates: ProxyPropertyType.Function$,
    subscribeToAgentRunStatus: ProxyPropertyType.Function$,
    subscribeToConversationUpdates: ProxyPropertyType.Function$,
    subscribeToConversationListUpdates: ProxyPropertyType.Function$,
    getTurnChangedFiles: ProxyPropertyType.Function,
    createScheduledTask: ProxyPropertyType.Function,
    updateScheduledTask: ProxyPropertyType.Function,
    deleteScheduledTask: ProxyPropertyType.Function,
    listScheduledTasks: ProxyPropertyType.Function,
    listScheduledTasksForAgent: ProxyPropertyType.Function,
    preparePromptPreviewExecutionModelRequest: ProxyPropertyType.Function,
    getCronPreviewDates: ProxyPropertyType.Function,
    updateAgent: ProxyPropertyType.Function,
    compactAndUpdateAgentConfig: ProxyPropertyType.Function,
    loadConversationEditSource: ProxyPropertyType.Function,
    saveConversationEditDraft: ProxyPropertyType.Function,
    forkConversation: ProxyPropertyType.Function,
    stageWikiBranch: ProxyPropertyType.Function,
    preparePendingWikiBranch: ProxyPropertyType.Function,
    acknowledgeWikiBranch: ProxyPropertyType.Function,
    getConversationBranches: ProxyPropertyType.Function,
    conversationWorkspaceChanged$: ProxyPropertyType.Value$,
    conversationFolderChanged$: ProxyPropertyType.Value$,
    conversationLocationsChanged$: ProxyPropertyType.Value$,
    getConversationLocations: ProxyPropertyType.Function,
    setConversationResources: ProxyPropertyType.Function,
    setConversationLocation: ProxyPropertyType.Function,
    listConversationFolders: ProxyPropertyType.Function,
    listConversationWikis: ProxyPropertyType.Function,
    openConversationWiki: ProxyPropertyType.Function,
    closeConversationWiki: ProxyPropertyType.Function,
    renderConversationWiki: ProxyPropertyType.Function,
    getConversationFolder: ProxyPropertyType.Function,
    setConversationFolder: ProxyPropertyType.Function,
    getConversationWorkspace: ProxyPropertyType.Function,
    setConversationWorkspace: ProxyPropertyType.Function,
    writeAgentAttachmentChunk: ProxyPropertyType.Function,
    prepareAgentDeviceRpcRunTurn: ProxyPropertyType.Function,
    readAgentAttachmentChunk: ProxyPropertyType.Function,
    saveAgentAttachmentAs: ProxyPropertyType.Function,
    cancelAgentAttachmentSave: ProxyPropertyType.Function,
    clearAgentAttachmentCache: ProxyPropertyType.Function,
  },
};
