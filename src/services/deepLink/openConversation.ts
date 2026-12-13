import { type TabItem, TabState, TabType } from '@/pages/Agent/types/tab';
import type { IAgentBrowserService } from '@services/agentBrowser/interface';
import type { IAgentInstanceService } from '@services/agentInstance/interface';

type ConversationBrowser = Pick<IAgentBrowserService, 'getAllTabs' | 'addTab' | 'setActiveTab'>;
const pendingNavigation = new WeakMap<ConversationBrowser, Promise<string>>();

function containsConversation(tab: TabItem, conversationId: string): boolean {
  return tab.type === TabType.CHAT
    ? tab.agentId === conversationId
    : tab.type === TabType.SPLIT_VIEW && tab.childTabs.some(child => containsConversation(child, conversationId));
}

/** Open an existing durable conversation without invoking the new-chat/default-assistant flow. */
export async function openExistingConversation(
  conversationId: string,
  instances: Pick<IAgentInstanceService, 'getAgentMetadata'>,
  browser: ConversationBrowser,
): Promise<string> {
  if (
    !conversationId || conversationId.trim() !== conversationId || conversationId.length > 512 ||
    /\p{Cc}/u.test(conversationId)
  ) {
    throw new Error('agent_conversation_invalid_id');
  }
  const previous = pendingNavigation.get(browser) ?? Promise.resolve('');
  const navigation = previous.catch(() => {}).then(async () => {
    const conversation = await instances.getAgentMetadata(conversationId);
    if (!conversation || conversation.id !== conversationId || conversation.volatile) throw new Error('agent_conversation_not_found');
    const existing = (await browser.getAllTabs()).find(tab => containsConversation(tab, conversationId));
    if (existing) {
      await browser.setActiveTab(existing.id);
      return existing.id;
    }
    const timestamp = Date.now();
    const tab = await browser.addTab({
      id: `conversation:${conversationId}`,
      type: TabType.CHAT,
      state: TabState.INACTIVE,
      title: conversation.name || conversationId,
      agentId: conversation.id,
      agentDefId: conversation.agentDefId,
      isPinned: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    await browser.setActiveTab(tab.id);
    return tab.id;
  });
  pendingNavigation.set(browser, navigation);
  try {
    return await navigation;
  } finally {
    if (pendingNavigation.get(browser) === navigation) pendingNavigation.delete(browser);
  }
}
