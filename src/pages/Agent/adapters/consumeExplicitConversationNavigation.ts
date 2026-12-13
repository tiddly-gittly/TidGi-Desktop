import { useTabStore } from '../store/tabStore';

/** A replayable host intent takes priority over this device's default conversation. */
export async function consumeExplicitConversationNavigation(isCancelled: () => boolean): Promise<boolean> {
  const target = await window.service.deepLink?.consumeAgentConversationNavigation?.();
  if (!target) return false;
  if (!isCancelled()) useTabStore.getState().setActiveTab(target.tabId);
  return true;
}
