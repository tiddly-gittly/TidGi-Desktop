import { WIKI_TOOL_CATALOG_RUNS } from '@/constants/agent';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import type { ConversationTool } from 'memeloop';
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
import { conversationCatalog, type WikiToolServices } from './catalog';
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
  function remoteCatalog({ remotePeerId, conversationId, runId }: ConversationToolsRpcContext, workspaceId: string) {
    const key = JSON.stringify([remotePeerId, conversationId, runId, workspaceId]);
    const cached = catalogs.get(key);
    if (cached) return cached.entries;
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
    async list(context) {
      const { conversationId, remotePeerId } = context;
      const workspaceId = await instances.getConversationWorkspace(conversationId);
      if (!workspaceId) return [];
      const tools = await remoteCatalog(context, workspaceId);
      const current = await instances.getAgentMetadata(conversationId);
      if (
        current?.executionPeerId !== remotePeerId || !await network.authorizeAgentRpc({ remotePeerId }) ||
        await instances.getConversationWorkspace(conversationId) !== workspaceId
      ) {
        throw new Error('rpc_permission_denied');
      }
      return tools.map(({ name, description, parameters, revision }) => ({ name, description, parameters, revision }));
    },
    async execute(call) {
      const { conversationId, runId, callId, parentCallId, signal } = call;
      const workspaceId = await instances.getConversationWorkspace(conversationId);
      if (!workspaceId) throw new Error('rpc_permission_denied');
      signal?.throwIfAborted();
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
    close(conversationId: string) {
      services.consent.close(conversationId);
      for (const [key, catalog] of catalogs) {
        if (catalog.conversationId === conversationId) catalogs.delete(key);
      }
    },
    async resolve(conversationId: string, runId?: string): Promise<readonly ConversationTool[]> {
      const agent = await instances.getAgentMetadata(conversationId);
      if (!agent || agent.volatile || agent.preview || agent.closed) return [];
      const { peerId } = await network.getLocalIdentity();
      if (agent.executionPeerId && agent.executionPeerId !== peerId) return [];
      if (runId !== undefined) {
        if (!runId.trim()) return [];
        const run = await runs.get(runId);
        if (!run || run.conversationId !== conversationId || run.state !== 'running' || run.cancelRequestedAt !== undefined || run.finishedAt !== undefined) return [];
        if (run.requestPeerId !== peerId) {
          const fromOwner = createPairedConversationToolsResolver(runs, peerId, bridge);
          return fromOwner(conversationId, runId);
        }
      }
      return conversationCatalog(services, conversationId, peerId);
    },
  };
}
