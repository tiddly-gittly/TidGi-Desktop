import type {
  AgentDefinition,
  AgentLoopGenerator,
  AgentLoopRuntime,
  AgentModelConfig,
  BackgroundTaskService,
  BuiltinToolContext,
  ChatMessage,
  Device,
  LoopScriptCapabilities,
  MemeLoopRuntime,
  PromptPreviewAuditDetailChunk,
  PromptPreviewAuditDetailRequest,
  PromptPreviewAuditPage,
  PromptPreviewAuditPageRequest,
  PromptPreviewAuditReleaseRequest,
  PromptPreviewPreparedExecution,
  PromptPreviewPrepareRequest,
  RequestToolApprovalOptions,
  ToolApprovalRequest,
  ToolApprovalRequestInput,
  ToolApprovalResolution,
  WorkflowContext,
} from 'memeloop';
import {
  CONVERSATION_READ_TOOL_ID,
  CONVERSATION_SEND_TOOL_ID,
  createMemeLoopRuntime,
  createPromptInspectionHost,
  LatestModelRequests,
  materializeAgentInstanceModel,
  ProviderRegistry,
  resolveAgentLoopCapabilities,
  resolveAgentModelRoute,
  resolvePromptSource,
  resolveRegistryScriptTools,
  ToolApprovalBroker,
} from 'memeloop';
import { createScriptToolsRpcHandler, type DeviceRpcHandler, resolvePeerModelRoute } from 'memeloop/device-network';
import { initialConversationTitle } from '../conversationTitle';

import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import { resolveDesktopToolPolicy } from '@services/agentDefinition/toolPolicy';
import type { HostDeviceNetworkRuntimeOptions, IDeviceNetworkService } from '@services/deviceNetwork/interface';
import { resolveProviderCatalogModel } from '@services/externalAPI/callProviderAPI';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import { hasUsableProviderCredential, hasUsableProviderCredentialReference } from '@services/externalAPI/providerCredentials';
import { i18n } from '@services/libs/i18n';
import { logger } from '@services/libs/log';
import type { IPreferences } from '@services/preferences/interface';
import { dialog } from 'electron';
import { type Observable, skip, type Subscription } from 'rxjs';
import type { DataSource } from 'typeorm';
import type { IAgentInstanceService } from '../interface';
import { runDesktopChildTurn } from '../tools/spawnAgent';
import { registerWikiModelProviders } from '../wikiExtensions/providers';
import { isWikiModelProviderId } from '../wikiExtensions/providersDirectory';
import { DesktopAgentRunStateStore } from './agentRunStateStore';
import { registerDesktopTerminal } from './desktopTerminal';
import { createDesktopImageToolHost } from './imageTools';
import { MemeLoopDesktopLLMProvider } from './llmProvider';
import { DesktopLoopCheckpointStore } from './loopCheckpointStore';
import { desktopScriptDevices, pairedDesktopTools } from './pairedLocations';
import { bindDesktopTools, MemeLoopDesktopToolRegistry, normalizeDesktopToolPolicy } from './toolRegistry';

/**
 * Resolve one fresh execution definition for a Desktop conversation.
 *
 * Core invokes this port at every user-turn boundary and between self-directed
 * rounds. Definition data remains the base, while the conversation's persisted
 * instance prompt/model overrides are deliberately read on every invocation so
 * an editor save affects the next prompt build without rebuilding the runtime
 * or teaching loop scripts about host JSON.
 */
export async function resolveDesktopAgentDefinition(options: {
  agentId: string;
  definitionId: string;
  agentInstanceService: IAgentInstanceService;
  agentDefinitionService: IAgentDefinitionService;
  messageFormat?: IPreferences['agentMessageFormat'];
}): Promise<AgentDefinition | null> {
  const definition = await options.agentDefinitionService.getAgentDef(options.definitionId, options.agentId);
  if (!definition) return null;
  const instance = await options.agentInstanceService.getAgentMetadata(options.agentId);
  if (instance?.closed) return null;
  const overrides = instance?.agentDefId === options.definitionId ? instance : undefined;
  const { contributions: merged, workflowInputs } = resolvePromptSource(definition, overrides);
  const contributions = { ...merged };
  // Core applies contribution settings after host preferences. A Persona or chat
  // may opt out, but cannot grant a handoff or redirect it to another Wiki.
  const disableHandoff = !overrides || overrides.preview || overrides.volatile || definition.contributions?.settings?.noteHandoff === false;
  if (disableHandoff || contributions.settings) {
    const { knowledgeWorkspaceId: _target, noteHandoff, ...settings } = contributions.settings ?? {};
    contributions.settings = disableHandoff || noteHandoff === false ? { ...settings, noteHandoff: false } : settings;
  }
  if (options.messageFormat) {
    contributions.prompts = [
      ...contributions.prompts ?? [],
      {
        id: 'workflow:reply-format',
        caption: 'Reply format',
        source: [],
        role: 'system',
        text: options.messageFormat === 'wikitext'
          ? 'Write chat replies in TiddlyWiki WikiText. Use !! Heading for headings, two single quotes for bold, and |! Heading |! Heading |h for table headers. Write each table row as | cell | cell |.'
          : 'Write chat replies in Markdown. Use Markdown headings, emphasis, and Markdown table syntax.',
      },
    ];
  }
  const toolPolicy = bindDesktopTools(resolveDesktopToolPolicy(
    normalizeDesktopToolPolicy(definition.toolPolicy),
    normalizeDesktopToolPolicy(overrides?.toolPolicy),
  ));
  if (instance?.volatile) {
    // Wizard previews have local history only; the inbox belongs to saved conversations.
    toolPolicy.disabledTools = [...new Set([...toolPolicy.disabledTools ?? [], CONVERSATION_SEND_TOOL_ID, CONVERSATION_READ_TOOL_ID])];
  }
  return {
    ...definition,
    ...(merged || options.messageFormat || disableHandoff ? { contributions } : {}),
    toolPolicy,
    ...(workflowInputs && { workflowInputs }),
    ...(overrides?.modelConfig && { modelConfig: overrides.modelConfig }),
  };
}

/** Bind Desktop services while keeping Core's per-turn conversation identity authoritative. */
export function createDesktopAgentDefinitionResolver(options: {
  fallbackAgentId: string;
  agentInstanceService: IAgentInstanceService;
  agentDefinitionService: IAgentDefinitionService;
  getMessageFormat?: () => IPreferences['agentMessageFormat'];
}): NonNullable<WorkflowContext['resolveAgentDefinition']> {
  return async (definitionId, resolutionOptions) =>
    resolveDesktopAgentDefinition({
      agentId: resolutionOptions?.conversationId ?? options.fallbackAgentId,
      definitionId,
      agentInstanceService: options.agentInstanceService,
      agentDefinitionService: options.agentDefinitionService,
      messageFormat: options.getMessageFormat?.(),
    });
}

/** Keep approval details in the trusted main process, outside synced chat history. */
class DesktopToolApprovalBroker extends ToolApprovalBroker {
  private readonly dialogs = new Map<string, AbortController>();
  private queue = Promise.resolve();

  public constructor() {
    super({ runtimeId: crypto.randomUUID() });
    this.onApprovalRequest(request => {
      const controller = new AbortController();
      this.dialogs.set(request.approvalId, controller);
      this.queue = this.queue.then(() => this.confirm(request, controller.signal));
    });
  }

  public override requestApproval(request: ToolApprovalRequestInput, options?: RequestToolApprovalOptions) {
    const pending = super.requestApproval(request, options);
    const { approvalId } = request;
    const controller = this.dialogs.get(approvalId);
    // Cancellation, timeout, IPC resolution and disposal all settle the same promise.
    return pending.finally(() => {
      if (controller && this.dialogs.get(approvalId) === controller) this.dialogs.delete(approvalId);
      controller?.abort();
    });
  }

  private async confirm(request: ToolApprovalRequest, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    let decision: ToolApprovalResolution['decision'] = 'deny';
    try {
      const { toolName, agentId, conversationId, runId, parameters } = request;
      const display = (value: unknown) => JSON.stringify(value, null, 2).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, character => `\\u{${character.codePointAt(0)?.toString(16)}}`);
      const result = await dialog.showMessageBox({
        type: 'question',
        title: i18n.t('agent:ToolApproval.RequireApproval'),
        message: `${i18n.t('agent:ToolApproval.Tool')}: ${display(toolName)}`,
        detail: display({ agentId, conversationId, runId, parameters }),
        buttons: [i18n.t('agent:ToolApproval.Deny'), i18n.t('agent:ToolApproval.Allow')],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
      });
      if (result.response === 1) decision = 'allow';
    } catch {
      if (!signal.aborted) logger.warn('[agent] Tool approval dialog failed; denying request');
    }
    if (!signal.aborted) this.resolveApproval({ ...request, decision });
  }
}

export class MemeLoopDesktopRuntime {
  private readonly storage: IAgentInstanceService;
  private readonly toolRegistry = new MemeLoopDesktopToolRegistry();
  private readonly promptPreviewService: ReturnType<typeof createPromptInspectionHost>;
  private readonly recent = new LatestModelRequests();
  private readonly accountSubscription?: Subscription;
  private disposed = false;
  private readonly toolApprovals = new DesktopToolApprovalBroker();
  private coreRuntimePromise: Promise<MemeLoopRuntime> | undefined;
  private disposeTerminal?: () => void;
  private pairedTools?: DeviceRpcHandler;

  public readonly handlePairedTool: DeviceRpcHandler = async request => {
    await this.getCoreRuntime();
    if (this.disposed || !this.pairedTools) throw new Error('rpc_unavailable');
    return this.pairedTools(request);
  };

  public constructor(
    private readonly options: {
      agentInstanceService: IAgentInstanceService;
      accountChanges?: Observable<unknown>;
      agentDefinitionService: IAgentDefinitionService;
      getMessageFormat: () => IPreferences['agentMessageFormat'];
      getWorkflowSettings?: WorkflowContext['getWorkflowSettings'];
      importArtifact?: WorkflowContext['importArtifact'];
      resolveConversationTools?: WorkflowContext['resolveConversationTools'];
      resolveWorkflowHookHandlers?: WorkflowContext['resolveWorkflowHookHandlers'];
      externalAPIService: IExternalAPIService;
      deviceNetworkService: IDeviceNetworkService;
      notifyTransientMessage: (message: ChatMessage) => void | Promise<void>;
      loopScriptPolicy?: WorkflowContext['loopScriptPolicy'];
      goals?: WorkflowContext['goals'];
      conversationInbox?: WorkflowContext['conversationInbox'];
      backgroundTasks?: BackgroundTaskService;
      dataSource: DataSource;
    },
  ) {
    this.storage = options.agentInstanceService;
    this.promptPreviewService = createPromptInspectionHost({
      createId: () => crypto.randomUUID(),
      prepareExecutionModelRequest: async input => (await this.getCoreRuntime()).preparePromptPreview(input),
      recent: {
        get: async conversationId => {
          const agent = await this.storage.getAgentMetadata(conversationId);
          if (!agent || agent.id !== conversationId || agent.closed) throw new Error('rpc_permission_denied');
          return this.recent.get(conversationId);
        },
      },
    });
    // Authentication also publishes on logout/reset. Never carry a request across accounts.
    this.accountSubscription = options.accountChanges?.pipe(skip(1)).subscribe(() => {
      this.clearRequestHistory();
    });
  }

  /**
   * One process-local Core coordinator shared by local UI and authenticated
   * Device RPC. Its run records and script checkpoints are host-durable, but
   * the coordinator and active loop generators are not resumable objects.
   */
  public getCoreRuntime(): Promise<MemeLoopRuntime> {
    if (this.coreRuntimePromise) return this.coreRuntimePromise;
    const pending = (async () => {
      const context = await this.createContext('__memeloop_runtime__');
      this.disposeTerminal = registerDesktopTerminal(this.toolRegistry, context);
      const network = this.options.deviceNetworkService;
      const pairedContext = { ...context, tools: pairedDesktopTools(context.tools) };
      this.pairedTools = createScriptToolsRpcHandler({
        getTrustedDevice: peerId => network.getTrustedDevice(peerId),
        resolveTools: ({ remotePeerId, signal, conversationId }) =>
          resolveRegistryScriptTools({
            context: pairedContext,
            conversationId,
            invocation: { conversationId: conversationId ?? `paired:${remotePeerId}`, toolCallId: crypto.randomUUID(), signal },
            permits: name => this.toolRegistry.canCallFromScript(name),
            check: () => {
              signal.throwIfAborted();
              if (!network.getTrustedDevice(remotePeerId)) throw new Error('rpc_permission_denied');
            },
          }),
      });
      const runtime = createMemeLoopRuntime(context, { runStateStore: new DesktopAgentRunStateStore(this.options.dataSource) });
      return {
        ...runtime,
        // The settings catalog is shared by local IPC and paired RPC. A user must be able to
        // re-check a group, but never see an option-only entry as a grant from the executor.
        getConversationToolGroups: async (conversationId: string) => {
          const groups = await runtime.getConversationToolGroups(conversationId);
          const agent = await this.storage.getAgentMetadata(conversationId);
          if (!agent || agent.closed) return [];
          const definition = await this.options.agentDefinitionService.getAgentDef(agent.agentDefId, conversationId);
          if (!definition) return [];
          const policy = resolveDesktopToolPolicy(
            normalizeDesktopToolPolicy(definition.toolPolicy),
            normalizeDesktopToolPolicy({ allowedTools: agent.toolPolicy?.allowedTools }),
          );
          const desktop = Object.keys(bindDesktopTools(policy).options ?? {});
          return [...new Set([...groups, ...desktop])].filter(id => !policy.disabledTools?.includes(id) && (policy.allowedTools === undefined || policy.allowedTools.includes(id)));
        },
      };
    })();
    this.coreRuntimePromise = pending;
    void pending.catch(() => {
      if (this.coreRuntimePromise !== pending) return;
      this.coreRuntimePromise = undefined;
      this.disposeTerminal?.();
      this.disposeTerminal = undefined;
    });
    return pending;
  }

  public getLoopCapabilities(conversationId: string, definitionId: string): Promise<LoopScriptCapabilities> {
    return resolveAgentLoopCapabilities({
      storage: this.storage,
      loopScriptPolicy: this.options.loopScriptPolicy,
      resolveAgentDefinition: this.definitionResolver(conversationId),
    }, { conversationId, definitionId });
  }

  public preparePromptPreviewExecutionModelRequest(
    input: PromptPreviewPrepareRequest,
  ): Promise<PromptPreviewPreparedExecution> {
    return this.promptPreviewService.prepare(input);
  }

  public cancelPromptPreview(requestId: string, conversationId?: string): void {
    this.promptPreviewService.cancel({ requestId, conversationId });
  }

  public getPromptPreviewSessionConversationId(sessionId: string, expectedRevision: string): string {
    return this.promptPreviewService.getSessionConversationId(sessionId, expectedRevision);
  }

  public getPromptPreviewAuditPage(request: PromptPreviewAuditPageRequest): PromptPreviewAuditPage {
    return this.promptPreviewService.getAuditPage(request);
  }

  public getPromptPreviewAuditDetail(request: PromptPreviewAuditDetailRequest): PromptPreviewAuditDetailChunk {
    return this.promptPreviewService.getAuditDetail(request);
  }

  public releasePromptPreviewAuditSession(request: PromptPreviewAuditReleaseRequest): void {
    this.promptPreviewService.release(request);
  }

  public resolveToolApproval(resolution: ToolApprovalResolution): boolean {
    return this.toolApprovals.resolveApproval(resolution);
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    this.accountSubscription?.unsubscribe();
    this.clearRequestHistory();
    const runtime = this.coreRuntimePromise ? await this.coreRuntimePromise.catch(() => undefined) : undefined;
    try {
      await runtime?.dispose();
    } finally {
      this.coreRuntimePromise = undefined;
      this.disposeTerminal?.();
      this.disposeTerminal = undefined;
      this.toolRegistry.dispose();
      this.toolApprovals.dispose();
    }
  }

  public clearRequestHistory(conversationId?: string): void {
    this.recent.clear(conversationId);
    this.promptPreviewService.clear(conversationId);
  }

  private readonly captureRequest: NonNullable<WorkflowContext['onModelRequest']> = event => {
    if (this.disposed) return;
    this.recent.capture(event);
  };

  private async *runChildAgent(input: Parameters<AgentLoopRuntime['runChildAgent']>[0]): AgentLoopGenerator {
    input.signal?.throwIfAborted();
    const existingChild = await this.options.agentInstanceService.getAgentMetadata(input.conversationId);
    if (existingChild && existingChild.agentDefId !== input.profileId) {
      throw new Error(`child conversation '${input.conversationId}' is bound to another profile`);
    }
    const childAgent = existingChild ?? await this.options.agentInstanceService.createAgent(input.profileId, {
      id: input.conversationId,
      isUserInitiated: false,
      initialTitle: initialConversationTitle(input.prompt),
    });
    input.signal?.throwIfAborted();

    const { answer } = await runDesktopChildTurn(this.options.agentInstanceService, { ...input, conversationId: childAgent.id });
    yield { type: 'message', data: answer.content };
  }

  private async createContext(
    agentId: string,
  ): Promise<WorkflowContext & DesktopRemoteAgentNetworkContext & { imageTools: ReturnType<typeof createDesktopImageToolHost> }> {
    const remoteNetworkContext = await createDesktopRemoteAgentNetworkContext(this.options.deviceNetworkService);
    return {
      storage: this.storage,
      imageTools: createDesktopImageToolHost(this.options),
      importArtifact: this.options.importArtifact,
      resolvePeerModelRoute: (selection, conversationId) => resolvePeerModelRoute(this.options.deviceNetworkService, selection, conversationId),
      resolveModelBindings: async (conversationId, selection) => {
        const { registry: modelProviderRegistry, defaultModelConfig } = await this.createModelBindings();
        if (conversationId && selection && isWikiModelProviderId(selection.providerId)) {
          await registerWikiModelProviders(modelProviderRegistry, this.options.externalAPIService, conversationId);
        }
        return { modelProviderRegistry, defaultModelConfig };
      },
      tools: this.toolRegistry,
      resolveConversationTools: this.options.resolveConversationTools,
      resolveWorkflowHookHandlers: this.options.resolveWorkflowHookHandlers,
      runtimeId: this.toolApprovals.runtimeId,
      toolApprovals: this.toolApprovals,
      ...remoteNetworkContext,
      scriptDevices: desktopScriptDevices(this.options.deviceNetworkService, remoteNetworkContext.localNodeId!),
      logger,
      loopCheckpoints: new DesktopLoopCheckpointStore(
        this.options.dataSource,
        async () => (await this.options.deviceNetworkService.getLocalIdentity()).peerId,
      ),
      loopScriptPolicy: this.options.loopScriptPolicy,
      getWorkflowSettings: this.options.getWorkflowSettings,
      resolveSmallModelRoute: () => resolveDesktopSmallModelRoute(this.options.externalAPIService, this.options.deviceNetworkService),
      goals: this.options.goals,
      conversationInbox: this.options.conversationInbox,
      backgroundTasks: this.options.backgroundTasks,
      runChildAgent: input => this.runChildAgent(input),
      onModelRequest: this.captureRequest,
      onTransientMessage: async (message) => {
        // Streaming partials are deliberately UI-only. The MemeLoop core
        // persists one immutable message with the same ID after completion.
        await this.options.notifyTransientMessage(message);
      },
      resolveAgentRuntimeView: async (agentId: string, messages: ChatMessage[]) => {
        const metadata = await this.options.agentInstanceService.getAgentMetadata(agentId);
        if (!metadata) throw new Error(`agent instance not found: ${agentId}`);
        const definition = await this.definitionResolver(agentId)(metadata.agentDefId);
        if (!definition) throw new Error(`agent definition not found: ${metadata.agentDefId}`);
        // These overrides have already been merged with host restrictions by the resolver.
        const { contributions: _contributions, toolPolicy: _toolPolicy, workflowInputs: _workflowInputs, ...identity } = metadata;
        return materializeAgentInstanceModel(identity, definition, messages);
      },
      agentToolLoop: {
        // Prompt plugins own their dynamic tools, while Core built-ins use
        // the runtime registry. Unhandled calls must receive a result before
        // another model request; a plugin's presence cannot disable Core.
        fallbackRegistryTools: true,
      },
      resolveAgentDefinition: this.definitionResolver(agentId),
    };
  }

  private createModelBindings(): Promise<DesktopModelBindings> {
    return createDesktopModelBindings(this.options.externalAPIService);
  }

  private definitionResolver(conversationId: string): NonNullable<WorkflowContext['resolveAgentDefinition']> {
    return createDesktopAgentDefinitionResolver({
      fallbackAgentId: conversationId,
      agentInstanceService: this.options.agentInstanceService,
      agentDefinitionService: this.options.agentDefinitionService,
      getMessageFormat: this.options.getMessageFormat,
    });
  }
}

export interface DesktopModelBindings {
  registry: ProviderRegistry;
  defaultModelConfig?: AgentModelConfig;
  smallModelConfig?: AgentModelConfig;
}

/** Never consult a peer directory when serving inference for another device. */
export function createDesktopModelSource(externalAPIService: IExternalAPIService): NonNullable<HostDeviceNetworkRuntimeOptions['modelSource']> {
  const available = async () => {
    const accounts = (await externalAPIService.getProviderAccounts()).filter(account =>
      account.enabled !== false && account.models.length > 0 && hasUsableProviderCredentialReference(account)
    );
    const usable = await Promise.all(
      accounts.map(async account => hasUsableProviderCredential(account, account.secretRef ? await externalAPIService.getProviderApiKey(account.providerId) : undefined)),
    );
    return accounts.filter((_, index) => usable[index]);
  };
  return {
    listAccounts: available,
    resolveLocal: async selection => {
      if (selection.ownerPeerId !== undefined) throw new Error('device_model_not_local');
      const { registry } = await createDesktopModelBindings(externalAPIService, await available());
      return resolveAgentModelRoute(registry, selection);
    },
  };
}

export async function resolveDesktopSmallModelRoute(externalAPIService: IExternalAPIService, network?: IDeviceNetworkService) {
  const { registry, smallModelConfig, defaultModelConfig } = await createDesktopModelBindings(externalAPIService);
  const config = smallModelConfig ?? defaultModelConfig;
  if (!config) throw new Error('workflow_title_model_unconfigured');
  if (config.ownerPeerId) {
    if (!network) throw new Error('peer_model_route_unavailable');
    const remote = await resolvePeerModelRoute(network, config);
    if (remote) return remote;
  }
  return resolveAgentModelRoute(registry, config);
}

/** Build one immutable model-route snapshot for an execution context. */
export async function createDesktopModelBindings(
  externalAPIService: IExternalAPIService,
  localAccounts?: Awaited<ReturnType<IExternalAPIService['getProviderAccounts']>>,
): Promise<DesktopModelBindings> {
  const [accounts, globalConfig] = await Promise.all([
    localAccounts ?? externalAPIService.getProviderAccounts(),
    externalAPIService.getAIConfig(),
  ]);
  const registry = new ProviderRegistry();
  for (const account of accounts) {
    if (
      account.enabled === false || account.models.length === 0 ||
      !hasUsableProviderCredentialReference(account)
    ) continue;
    const adapter = new MemeLoopDesktopLLMProvider({
      providerId: account.providerId,
      externalAPIService,
      sharedInference: localAccounts !== undefined,
    });
    registry.register(
      { ownerId: 'tidgi-desktop', kind: 'host' },
      adapter,
      {
        models: account.models.map(route => {
          const limits = resolveProviderCatalogModel(account, route)?.limit;
          return limits ? { ...route, limit: { ...limits, ...route.limit } } : route;
        }),
      },
    );
  }

  const defaultModelConfig: AgentModelConfig | undefined = globalConfig.default?.ownerPeerId || (globalConfig.default &&
      registry.getConfig(globalConfig.default.providerId)
        ?.models.some(route => route.modelId === globalConfig.default?.modelId))
    ? globalConfig.default
    : undefined;
  return {
    registry,
    ...(defaultModelConfig === undefined ? {} : { defaultModelConfig }),
    ...(globalConfig.free && { smallModelConfig: globalConfig.free }),
  };
}

export type DesktopRemoteAgentNetworkContext = Pick<BuiltinToolContext, 'getPeers' | 'sendRpcToNode' | 'localNodeId'>;

/** Host bridge used by remoteAgent and MCP proxy tools. */
export async function createDesktopRemoteAgentNetworkContext(
  deviceNetworkService: IDeviceNetworkService,
): Promise<DesktopRemoteAgentNetworkContext> {
  const identity = await deviceNetworkService.getLocalIdentity();
  return {
    localNodeId: identity.peerId,
    getPeers: async (): Promise<Device[]> => {
      const devices = await deviceNetworkService.listDevices();
      return devices.filter(device => device.trusted === true);
    },
    sendRpcToNode: (nodeId, method, parameters) => deviceNetworkService.sendRpc(nodeId, method, parameters),
  };
}
