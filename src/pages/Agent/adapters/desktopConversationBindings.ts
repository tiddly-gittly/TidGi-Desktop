import { WikiChannel } from '@/constants/channels';
import type { RelatedChatChange } from '@/services/wiki/wikiOperations/executor/scripts/common';
import { isWikiWorkspace, type IWikiWorkspace, type IWorkspace } from '@/services/workspaces/interface';
import { isHtmlWikiWorkspace } from '@/services/workspaces/workspacePaths';
import type { ConversationBindingPort, ConversationBindingTarget } from '@memeloop/react-ui/chat/core';

function available(workspace: IWorkspace | undefined): workspace is IWikiWorkspace {
  return !!workspace && isWikiWorkspace(workspace) && !workspace.isSubWiki && !workspace.readOnlyMode;
}

export function createDesktopConversationBindings(preferredId?: string): ConversationBindingPort {
  const waking = new Map<string, Promise<void>>();
  async function getWorkspace(id: string) {
    const workspace = await window.service.workspace.get(id);
    if (!available(workspace)) throw new Error('wiki_workspace_unavailable');
    if (workspace.hibernated && !waking.has(id)) {
      waking.set(id, window.service.workspaceView.wakeUpWorkspaceView(id).finally(() => waking.delete(id)));
    }
    await waking.get(id);
    return workspace;
  }
  async function changeBinding(conversationId: string, target: ConversationBindingTarget, action: RelatedChatChange['action']) {
    const workspace = await getWorkspace(target.workspaceId);
    const arguments_: [string, RelatedChatChange] = [target.tiddlerTitle, { action, conversationId }];
    if (isHtmlWikiWorkspace(workspace)) await window.service.wiki.wikiOperationInBrowser(WikiChannel.relatedChats, workspace.id, arguments_);
    else await window.service.wiki.wikiOperationInServer(WikiChannel.relatedChats, workspace.id, arguments_);
  }
  return {
    async listWorkspaces() {
      const workspaces = (await window.service.workspace.getWorkspacesAsList()).filter(available);
      workspaces.sort((a, b) => Number(b.id === preferredId) - Number(a.id === preferredId) || Number(a.hibernated) - Number(b.hibernated));
      return workspaces.map(({ id: workspaceId, name: workspaceName }) => ({ workspaceId, workspaceName }));
    },
    isDeviceDefault: async conversationId => (await window.service.preference.get('mainAgentConversationId')) === conversationId,
    async listBindings(workspaceId, conversationId, options) {
      const workspace = await getWorkspace(workspaceId);
      options?.signal?.throwIfAborted();
      const entries = isHtmlWikiWorkspace(workspace)
        ? await window.service.wiki.wikiOperationInBrowser(WikiChannel.chatBoundNotes, workspaceId, [conversationId])
        : await window.service.wiki.wikiOperationInServer(WikiChannel.chatBoundNotes, workspaceId, [conversationId]);
      return (entries ?? []).map(entry => ({ ...entry, workspaceId, workspaceName: workspace.name }));
    },
    async searchTiddlers(workspaceId, query, options) {
      const workspace = await getWorkspace(workspaceId);
      options?.signal?.throwIfAborted();
      const arguments_: [string, number] = [query, 30];
      return isHtmlWikiWorkspace(workspace)
        ? await window.service.wiki.wikiOperationInBrowser(WikiChannel.searchNoteTitles, workspaceId, arguments_) ?? []
        : await window.service.wiki.wikiOperationInServer(WikiChannel.searchNoteTitles, workspaceId, arguments_);
    },
    setDeviceDefault: (id, enabled) => window.service.preference.set('mainAgentConversationId', enabled ? id : ''),
    addBinding: (id, target) => changeBinding(id, target, 'add'),
    setTiddlerDefault: (id, target) => changeBinding(id, target, 'first'),
    removeBinding: (id, target) => changeBinding(id, target, 'remove'),
  };
}
