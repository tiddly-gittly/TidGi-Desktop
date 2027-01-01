import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import type { IToolRegistry, ToolInvocationContext } from 'memeloop';
import { createPairedScriptDevices } from 'memeloop/device-network';
import type { ConversationFolderPage } from '../interface';
import { desktopBuiltinToolDefinitions } from '../tools/builtinToolDefinitions';

// Use the same definitions and parsers as local turns. A peer never needs a synthetic model reply.
export function pairedDesktopTools(registry: IToolRegistry): IToolRegistry {
  const actions = new Map<string, (input: Record<string, unknown>, invocation: ToolInvocationContext & { signal: AbortSignal }) => Promise<unknown>>();
  for (const { execute, llmToolSchemas } of desktopBuiltinToolDefinitions) {
    if (!execute) continue;
    for (const [name, schema] of Object.entries(llmToolSchemas ?? {})) {
      actions.set(name, async (input, invocation) => ({
        result: await execute(name, schema.parse(input) as Record<string, unknown>, invocation),
      }));
    }
  }
  const view = Object.create(registry) as IToolRegistry;
  view.getTool = id => registry.getTool(id) ?? actions.get(id);
  return view;
}

export function desktopScriptDevices(network: IDeviceNetworkService, localNodeId: string) {
  return createPairedScriptDevices({
    localNodeId,
    getTrustedDevice: peerId => network.getTrustedDevice(peerId),
    listDevices: () => network.listDevices(),
    sendRpc: (peerId, method, parameters, options) => network.sendRpc(peerId, method, parameters, options),
  });
}

/** Directory browsing and agent discovery ask the same host; no local filesystem fallback. */
export async function browsePeer(network: IDeviceNetworkService, conversationId: string, peerId: string) {
  const { peerId: local } = await network.getLocalIdentity();
  const tools = desktopScriptDevices(network, local).on(peerId, new AbortController().signal, {
    conversationId,
    allows: name => name === 'folder-list' || name === 'wiki-list',
  });
  return {
    async folders(path?: string, offset?: number) {
      const page = await tools.call('folder-list', { ...(path !== undefined && { path }), ...(offset !== undefined && { offset }) }) as ConversationFolderPage;
      if (!page || typeof page.path !== 'string' || !Array.isArray(page.folders) || !page.folders.every(entry => typeof entry === 'string')) {
        throw new Error('invalid_remote_folder_page');
      }
      return page;
    },
    async wikis() {
      const page = await tools.call('wiki-list') as { workspaces: Array<{ workspaceId: string; title: string }> };
      if (!Array.isArray(page?.workspaces) || !page.workspaces.every(entry => typeof entry?.workspaceId === 'string' && typeof entry.title === 'string')) {
        throw new Error('invalid_remote_wiki_list');
      }
      return page.workspaces;
    },
  };
}
