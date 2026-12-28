import { assertWikiOperationInput, isWikiOperation, wikiOperations } from '@memeloop/tiddlywiki';
import type { IWikiService } from '@services/wiki/interface';
import { isWikiWorkspace, type IWorkspaceService } from '@services/workspaces/interface';
import type { ConversationTool, ToolPolicy } from 'memeloop';
import { createHash } from 'node:crypto';
import type { IAgentInstanceService } from '../interface';
import type { WikiToolAccess, WikiToolConsent } from './consent';
import type { GuideScope } from './guide';
import { executeWikiHook, executeWikiTool, listWikiHooks, listWikiTools } from './tools';

export type ScopedTool = ConversationTool & { revision: string };

export interface WikiToolServices {
  instances: Pick<IAgentInstanceService, 'getConversationWorkspace' | 'getAgentMetadata'>;
  getToolPolicy: (conversationId: string) => Promise<ToolPolicy | null>;
  workspaces: Pick<IWorkspaceService, 'get'>;
  wiki: Pick<IWikiService, 'getWorker'>;
  consent: WikiToolConsent;
  discover?: typeof listWikiTools;
  execute?: typeof executeWikiTool;
  discoverHooks?: typeof listWikiHooks;
  executeHook?: typeof executeWikiHook;
}

export function permitsWikiTool(policy: ToolPolicy | null, name: string): boolean {
  return policy !== null && !policy.disabledTools?.includes(name) &&
    (policy.allowedTools === undefined || policy.allowedTools.includes(name));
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
  const worker = wiki.getWorker(workspaceId);
  if (!worker) return;
  const activeWorkspace = async () => {
    const current = await workspaces.get(workspaceId);
    if (current?.id === workspaceId && isWikiWorkspace(current) && !current.isSubWiki && !current.hibernated && wiki.getWorker(workspaceId) === worker) return current;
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
  return { workspaceId, workspace, worker, checkBinding, approve };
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
  const { workspaceId, workspace, worker, checkBinding, approve } = binding;
  const items = workspace.readOnlyMode ? [] : await discover(workspaceId);
  const current = await checkBinding();
  const policy = await services.getToolPolicy(conversationId);
  const requireTool = async (name: string, signal?: AbortSignal, scope?: GuideScope) => {
    const latest = await services.getToolPolicy(conversationId);
    if (
      worker !== wiki.getWorker(workspaceId) || !permitsWikiTool(latest, name) ||
      scope?.modules.some(module => !permitsWikiTool(latest, module.name))
    ) throw new Error('rpc_permission_denied');
    signal?.throwIfAborted();
  };
  const permitted = current.readOnlyMode ? [] : items.filter(tool => !isWikiOperation(tool.name) && permitsWikiTool(policy, tool.name));
  const tools: ScopedTool[] = permitted.map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    revision: tool.revision,
    async execute(arguments_, invocation) {
      if (invocation.conversationId !== conversationId) throw new Error('rpc_permission_denied');
      const { signal } = invocation;
      await requireTool(tool.name, signal);
      await approve(tool, signal);
      await requireTool(tool.name, signal);
      return execute(workspaceId, tool, arguments_, signal, invocation.tools);
    },
  }));
  if (!Object.keys(wikiOperations).some(name => permitsWikiTool(policy, name))) return tools;
  const scope: GuideScope = {
    readOnly: current.readOnlyMode,
    modules: permitted.filter(tool => tool.language !== undefined).map(({ title, name, revision }) => ({ title, name, revision })),
  };
  const guide = await worker.listWikiGuides(scope);
  if ((await checkBinding()).readOnlyMode !== scope.readOnly) throw new Error('rpc_permission_denied');
  if (!guide) return tools;
  for (const name of guide.operations) {
    if (!permitsWikiTool(policy, name)) continue;
    const revision = createHash('sha256').update(JSON.stringify([workspaceId, name, guide.revision])).digest('hex');
    tools.push({
      name,
      ...wikiOperations[name],
      revision,
      ...(name === 'wiki-catalog' && guide.summary && { guide: guide.summary }),
      async execute(arguments_, invocation) {
        if (invocation.conversationId !== conversationId) throw new Error('rpc_permission_denied');
        const { signal } = invocation;
        // Pin the requested title and variables before any asynchronous checks or consent dialog.
        const input = structuredClone(arguments_);
        await requireTool(name, signal, scope);
        assertWikiOperationInput(name, input);
        if (name !== 'wiki-catalog') {
          const { title } = input;
          if (typeof title !== 'string' || !title.trim()) throw new TypeError('Expected a published tiddler title');
          await approve({
            name,
            title,
            description: wikiOperations[name].description,
            revision: createHash('sha256').update(JSON.stringify([revision, title])).digest('hex'),
          }, signal);
        }
        const active = await checkBinding(signal, !scope.readOnly);
        if (active.readOnlyMode !== scope.readOnly) throw new Error('rpc_permission_denied');
        await requireTool(name, signal, scope);
        return worker.runWikiGuide(scope, name, input, guide.revision);
      },
    });
  }
  return tools;
}
