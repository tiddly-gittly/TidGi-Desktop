import { useTabStore } from '@/pages/Agent/store/tabStore';
import { TabType } from '@/pages/Agent/types/tab';
import { beginExplicitAgentNavigation } from './agentWorkspaceActivation';
import { useToolConversationNavigation } from './toolConversationNavigation';

/** Open an explicit tool conversation reference through the host's normal chat tabs. */
export async function openDesktopToolConversation(reference: { conversationId: string; title?: string; messageId?: string }): Promise<void> {
  const finishNavigation = beginExplicitAgentNavigation();
  try {
    const store = useTabStore.getState();
    const existing = store.tabs.find(tab =>
      (tab.type === TabType.CHAT && tab.agentId === reference.conversationId) ||
      (tab.type === TabType.SPLIT_VIEW && tab.childTabs.some(child => child.type === TabType.CHAT && child.agentId === reference.conversationId))
    );
    if (existing) {
      if (reference.messageId) useToolConversationNavigation.getState().request(reference.conversationId, reference.messageId);
      store.setActiveTab(existing.id);
      return;
    }
    const conversation = await window.service.agentInstance.getAgentMetadata(reference.conversationId);
    if (!conversation) throw new Error('agent_conversation_not_found');
    const tab = await store.addTab(TabType.CHAT, {
      agentId: conversation.id,
      agentDefId: conversation.agentDefId,
      title: conversation.name || reference.title || conversation.id,
    });
    if (reference.messageId) useToolConversationNavigation.getState().request(reference.conversationId, reference.messageId);
    store.setActiveTab(tab.id);
  } finally {
    finishNavigation();
  }
}
