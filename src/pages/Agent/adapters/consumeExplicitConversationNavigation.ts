import { useTabStore } from '../store/tabStore';
import { useToolConversationNavigation } from './toolConversationNavigation';

/** A replayable host intent takes priority over this device's default conversation. */
export async function consumeExplicitConversationNavigation(isCancelled: () => boolean): Promise<boolean> {
  const target = await window.service.deepLink?.consumeAgentConversationNavigation?.();
  if (!target) return false;
  if (!isCancelled()) {
    if (target.messageId) useToolConversationNavigation.getState().request(target.conversationId, target.messageId);
    useTabStore.getState().setActiveTab(target.tabId);
  }
  return true;
}
