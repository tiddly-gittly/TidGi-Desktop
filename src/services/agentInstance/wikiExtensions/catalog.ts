import type { IWikiService } from '@services/wiki/interface';
import { isWikiWorkspace, type IWorkspaceService } from '@services/workspaces/interface';
import type { ConversationTool } from 'memeloop';
import { createHash } from 'node:crypto';
import type { IAgentInstanceService } from '../interface';
import type { WikiToolAccess, WikiToolConsent } from './consent';
import { executeWikiHook, executeWikiTool, listWikiHooks, listWikiTools } from './tools';

export type ScopedTool = ConversationTool & { revision: string };

export interface WikiToolServices {
  instances: Pick<IAgentInstanceService, 'getConversationWorkspace' | 'getAgentMetadata'>;
  workspaces: Pick<IWorkspaceService, 'get'>;
  wiki: Pick<IWikiService, 'getWorker' | 'wikiOperationInServer'>;
  consent: WikiToolConsent;
  discover?: typeof listWikiTools;
  execute?: typeof executeWikiTool;
  discoverHooks?: typeof listWikiHooks;
  executeHook?: typeof executeWikiHook;
}

/** Both tools and hooks are bound to a running Wiki, not the currently visible tab. */
async function bindWorkspace(
  { instances, workspaces, wiki, consent }: WikiToolServices,
  conversationId: string,
  peerId: string,
  verifyRequest?: (signal?: AbortSignal) => Promise<boolean>,
) {
  const workspaceId = await instances.getConversationWorkspace(conversationId);
  if (!workspaceId) return;
  const activeWorkspace = async () => {
    const current = await workspaces.get(workspaceId);
    if (current && isWikiWorkspace(current) && !current.isSubWiki && !current.hibernated && wiki.getWorker(workspaceId)) return current;
  };
  const workspace = await activeWorkspace();
  if (!workspace) return;
  const checkBinding = async (signal?: AbortSignal, writable = false) => {
    signal?.throwIfAborted();
    const agent = await instances.getAgentMetadata(conversationId);
    if (
      !agent || agent.closed || agent.volatile || agent.preview ||
      ((verifyRequest || agent.executionPeerId) && agent.executionPeerId !== peerId) ||
      await instances.getConversationWorkspace(conversationId) !== workspaceId
    ) throw new Error('rpc_permission_denied');
    const current = await activeWorkspace();
    if (!current || (writable && current.readOnlyMode)) throw new Error('rpc_permission_denied');
    signal?.throwIfAborted();
    return current;
  };
  const approve = async (tool: WikiToolAccess['tool'], signal?: AbortSignal) => {
    await checkBinding(signal, true);
    await consent.require({ workspaceId, workspaceName: workspace.name, peerId, conversationId, tool }, signal);
    if (verifyRequest && !await verifyRequest(signal)) throw new Error('rpc_permission_denied');
    await checkBinding(signal, true);
  };
  return { workspaceId, workspace, checkBinding, approve };
}

export async function conversationHooks(
  services: WikiToolServices,
  conversationId: string,
  peerId: string,
  verifyRequest?: (signal?: AbortSignal) => Promise<boolean>,
) {
  const binding = await bindWorkspace(services, conversationId, peerId, verifyRequest);
  if (!binding || binding.workspace.readOnlyMode) return [];
  const hooks = await (services.discoverHooks ?? listWikiHooks)(binding.workspaceId);
  await binding.checkBinding(undefined, true);
  return hooks.map(descriptor => ({
    descriptor,
    invoke: async (input: unknown, signal?: AbortSignal) => {
      await binding.approve({ ...descriptor, name: descriptor.title, description: descriptor.point }, signal);
      return (services.executeHook ?? executeWikiHook)(binding.workspaceId, descriptor, input, signal);
    },
  }));
}

export async function conversationCatalog(
  services: WikiToolServices,
  conversationId: string,
  peerId: string,
  verifyRequest?: (signal?: AbortSignal) => Promise<boolean>,
): Promise<ScopedTool[]> {
  const binding = await bindWorkspace(services, conversationId, peerId, verifyRequest);
  if (!binding) return [];
  const { wiki, discover = listWikiTools, execute = executeWikiTool } = services;
  const { workspaceId, workspace, checkBinding, approve } = binding;
  const [items, guide] = await Promise.all([workspace.readOnlyMode ? [] : discover(workspaceId), wiki.wikiOperationInServer('listWikiGuides', workspaceId, [])]);
  const current = await checkBinding();
  const tools: ScopedTool[] = current.readOnlyMode ? [] : items.map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    revision: tool.revision,
    async execute(arguments_, invocation) {
      const { signal } = invocation;
      await approve(tool, signal);
      return execute(workspaceId, tool, arguments_, signal, invocation.tools);
    },
  }));
  if (guide.summary) {
    tools.push({
      name: 'wiki_plugin_guide',
      description: 'Read a Wiki plugin’s data filters and actions. Use its full identifier from the workspace reference as pluginTitle.',
      guide: guide.summary,
      parameters: { type: 'object', properties: { pluginTitle: { type: 'string' } }, required: ['pluginTitle'], additionalProperties: false },
      revision: createHash('sha256').update(JSON.stringify([workspaceId, guide.revision])).digest('hex'),
      async execute({ pluginTitle }, { signal }) {
        if (typeof pluginTitle !== 'string' || !pluginTitle.trim()) throw new TypeError('Expected a Wiki plugin identifier');
        await checkBinding(signal);
        return wiki.wikiOperationInServer('readWikiGuide', workspaceId, [pluginTitle, guide.revision], signal);
      },
    });
  }
  return tools;
}
