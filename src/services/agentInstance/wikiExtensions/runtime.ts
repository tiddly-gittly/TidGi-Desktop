import { WIKI_TOOL_CATALOG_RUNS } from '@/constants/agent';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import type { ConversationTool, WorkflowContext } from 'memeloop';
import {
  CONVERSATION_TOOLS_RPC_METHODS,
  type ConversationToolsRpcContext,
  createConversationToolsRpcHandler,
  createPairedConversationToolsBridge,
  createPairedConversationToolsResolver,
  type DeviceRpcHandler,
} from 'memeloop/device-network';
import type { DataSource } from 'typeorm';
import { DesktopAgentRunStateStore } from '../runtime/agentRunStateStore';
import { conversationCatalog, conversationHooks, permitsWikiTool, type WikiToolServices } from './catalog';
import { WikiToolConsent } from './consent';
import { executeOnce } from './receipts';
import { isOwnerRequestedRun } from './remoteRun';

type Host = Omit<WikiToolServices, 'consent'> & {
  database: DataSource;
  network: Pick<IDeviceNetworkService, 'authorizeAgentRpc' | 'getLocalIdentity' | 'getTrustedDevice' | 'sendRpc'>;
  confirm?: ConstructorParameters<typeof WikiToolConsent>[0];
};

export function createWikiToolRuntime(host: Host) {
  const services = { ...host, consent: new WikiToolConsent(host.confirm) };
  const { network, instances, database } = host;
  const runs = new DesktopAgentRunStateStore(database);
  const bridge = createPairedConversationToolsBridge(network);
  const catalogs = new Map<string, { conversationId: string; entries: ReturnType<typeof conversationCatalog> }>();
  async function authorize(context: ConversationToolsRpcContext) {
    const { conversationId, remotePeerId } = context;
    if (!await network.authorizeAgentRpc({ remotePeerId })) return false;
    const agent = await instances.getAgentMetadata(conversationId);
    if (!agent || agent.closed || agent.volatile || agent.preview || agent.executionPeerId !== remotePeerId) return false;
    return isOwnerRequestedRun(network, { ...context, definitionId: agent.agentDefId });
  }
  async function sourceFor(conversationId: string, runId?: string) {
    const agent = await instances.getAgentMetadata(conversationId);
    if (!agent || agent.volatile || agent.preview || agent.closed) return;
    const { peerId } = await network.getLocalIdentity();
    if (agent.executionPeerId && agent.executionPeerId !== peerId) return;
    if (runId === undefined) return { peerId };
    if (!runId.trim()) return;
    const run = await runs.get(runId);
    if (!run || run.conversationId !== conversationId || run.state !== 'running' || run.cancelRequestedAt !== undefined || run.finishedAt !== undefined) return;
    return run.requestPeerId === peerId ? { peerId } : { peerId, owner: createPairedConversationToolsResolver(runs, peerId, bridge) };
  }
  const resolveHooks: NonNullable<WorkflowContext['resolveWorkflowHookHandlers']> = async scope => {
    const source = await sourceFor(scope.conversationId, scope.runId);
    if (!source) return [];
    if (source.owner) return source.owner.resolveHooks(scope);
    const hooks = await conversationHooks(services, scope.conversationId, source.peerId);
    return hooks.filter(({ descriptor }) => scope.points.includes(descriptor.point))
      .map(({ descriptor, invoke }) => ({ point: descriptor.point, id: descriptor.title, invoke }));
  };
  function remoteCatalog({ remotePeerId, conversationId, runId }: ConversationToolsRpcContext, workspaceId: string, refresh = false) {
    const key = JSON.stringify([remotePeerId, conversationId, runId, workspaceId]);
    const cached = catalogs.get(key);
    // A new list request must reflect policy and directory edits. Calls still
    // resolve only the advertised revision and completed receipts stay replayable.
    if (cached && !refresh) return cached.entries;
    const entries = conversationCatalog(services, conversationId, remotePeerId, signal => authorize({ remotePeerId, conversationId, runId, signal }));
    catalogs.set(key, { conversationId, entries });
    if (catalogs.size > WIKI_TOOL_CATALOG_RUNS) catalogs.delete(catalogs.keys().next().value!);
    void entries.catch(() => {
      if (catalogs.get(key)?.entries === entries) catalogs.delete(key);
    });
    return entries;
  }
  const ownerRpc = createConversationToolsRpcHandler({
    authorize,
    sendRpc: bridge.sendRpc,
    async listHooks(context) {
      const hooks = await conversationHooks(services, context.conversationId, context.remotePeerId, () => authorize(context));
      if (!await authorize(context)) throw new Error('rpc_permission_denied');
      return hooks.map(({ descriptor }) => descriptor);
    },
    async invokeHook(call) {
      const { conversationId, remotePeerId, signal } = call;
      const workspaceId = await instances.getConversationWorkspace(conversationId);
      if (!workspaceId) throw new Error('rpc_permission_denied');
      return executeOnce(database, { ...call, name: `hook:${call.name}` }, workspaceId, async () => {
        const hooks = await conversationHooks(services, conversationId, remotePeerId, () => authorize(call));
        const hook = hooks.find(({ descriptor }) => descriptor.title === call.name && descriptor.point === call.args.point && descriptor.revision === call.expectedRevision);
        if (!hook) throw new Error('rpc_resource_not_found');
        if (await instances.getConversationWorkspace(conversationId) !== workspaceId) throw new Error('rpc_permission_denied');
        const value = await hook.invoke(call.args.input, signal);
        return value === undefined ? { kind: 'pass' } : { kind: 'value', value };
      });
    },
    async list(context) {
      const { conversationId, remotePeerId } = context;
      const workspaceId = await instances.getConversationWorkspace(conversationId);
      if (!workspaceId) return [];
      const tools = await remoteCatalog(context, workspaceId, true);
      const current = await instances.getAgentMetadata(conversationId);
      if (
        current?.executionPeerId !== remotePeerId || !await network.authorizeAgentRpc({ remotePeerId }) ||
        await instances.getConversationWorkspace(conversationId) !== workspaceId
      ) {
        throw new Error('rpc_permission_denied');
      }
      const policy = await services.getToolPolicy(conversationId);
      return tools.filter(tool => permitsWikiTool(policy, tool.name)).map(({ name, description, parameters, revision, guide, source }) => ({
        name,
        description,
        ...(source && { source }),
        parameters,
        revision,
        ...(guide === undefined ? {} : { guide }),
      }));
    },
    async execute(call) {
      const { conversationId, runId, callId, parentCallId, signal } = call;
      const workspaceId = await instances.getConversationWorkspace(conversationId);
      if (!workspaceId) throw new Error('rpc_permission_denied');
      signal?.throwIfAborted();
      if (!permitsWikiTool(await services.getToolPolicy(conversationId), call.name, call.args.title)) throw new Error('rpc_permission_denied');
      return executeOnce(database, call, workspaceId, async () => {
        const tools = await remoteCatalog(call, workspaceId);
        const tool = tools.find(item => item.name === call.name && item.revision === call.expectedRevision);
        if (!tool) throw new Error('rpc_resource_not_found');
        if (await instances.getConversationWorkspace(conversationId) !== workspaceId) throw new Error('rpc_permission_denied');
        return tool.execute(call.args, { conversationId, runId, toolCallId: callId, parentCallId, signal, tools: call.tools });
      });
    },
  });
  const rpc: DeviceRpcHandler = request => request.method === CONVERSATION_TOOLS_RPC_METHODS.child ? bridge.childRpc(request) : ownerRpc(request);
  return {
    rpc,
    resolveHooks,
    close(conversationId: string) {
      services.consent.close(conversationId);
      for (const [key, catalog] of catalogs) {
        if (catalog.conversationId === conversationId) catalogs.delete(key);
      }
    },
    async resolve(conversationId: string, runId?: string): Promise<readonly ConversationTool[]> {
      const source = await sourceFor(conversationId, runId);
      if (!source) return [];
      if (source.owner) {
        const tools = await source.owner(conversationId, runId);
        const policy = await services.getToolPolicy(conversationId);
        return tools.filter(tool => permitsWikiTool(policy, tool.name)).map(tool => ({
          ...tool,
          async execute(arguments_, invocation) {
            if (!permitsWikiTool(await services.getToolPolicy(conversationId), tool.name, arguments_.title)) throw new Error('rpc_permission_denied');
            return tool.execute(arguments_, invocation);
          },
        }));
      }
      return conversationCatalog(services, conversationId, source.peerId);
    },
  };
}
