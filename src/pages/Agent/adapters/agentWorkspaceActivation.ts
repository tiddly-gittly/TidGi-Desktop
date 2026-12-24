import { useTabStore } from '../store/tabStore';
import { TabState, TabType } from '../types/tab';
import { consumeExplicitConversationNavigation } from './consumeExplicitConversationNavigation';
let navigationRevision = 0;
let explicitNavigationCount = 0;
/** Call before routing to Agent for a specific chat; release after the target is active. */
export function beginExplicitAgentNavigation(): () => void {
  navigationRevision++;
  explicitNavigationCount++;
  let released = false;
  return () => {
    if (!released) explicitNavigationCount--;
    released = true;
  };
}
/** Cancel default activation after explicit navigation, manual tab changes, or unmount. */
export async function activateAgentWorkspace(isCancelled: () => boolean = () => false): Promise<void> {
  const revision = navigationRevision;
  const initialActiveTab = useTabStore.getState().activeTabId;
  const cancelled = () => isCancelled() || explicitNavigationCount > 0 || navigationRevision !== revision || useTabStore.getState().activeTabId !== initialActiveTab;
  if (cancelled()) return;
  if (await consumeExplicitConversationNavigation(cancelled)) return;
  if (cancelled()) return;
  const conversationId = await window.service.preference.get('mainAgentConversationId');
  if (cancelled()) return;
  const configured = conversationId ? await window.service.agentInstance.getAgentMetadata(conversationId) : undefined;
  if (cancelled()) return;
  if (await consumeExplicitConversationNavigation(cancelled)) return;
  if (cancelled()) return;
  const preferred = configured && !configured.closed ? configured : undefined;
  const sourceWikiId = preferred ? undefined : await window.service.workspaceView.getActiveWikiWorkspaceId();
  if (cancelled()) return;
  const conversation = preferred ?? await window.service.agentInstance.getOrCreateStartupDraft(sourceWikiId);
  if (cancelled()) return;
  const store = useTabStore.getState();
  const existing = store.tabs.find(tab =>
    (tab.type === TabType.CHAT && tab.agentId === conversation.id) ||
    (tab.type === TabType.SPLIT_VIEW && tab.childTabs.some(child => child.type === TabType.CHAT && child.agentId === conversation.id))
  );
  if (existing) {
    store.setActiveTab(existing.id);
    return;
  }
  const tab = await store.addTab(TabType.CHAT, {
    state: TabState.INACTIVE,
    agentId: conversation.id,
    agentDefId: conversation.agentDefId,
    title: conversation.name,
  });
  if (!cancelled()) useTabStore.getState().setActiveTab(tab.id);
}

/** Capture intent before asynchronous store initialization so explicit routing keeps priority. */
export function prepareAgentWorkspaceActivation(): (isCancelled?: () => boolean) => Promise<void> {
  const revision = navigationRevision;
  const explicit = explicitNavigationCount > 0;
  return (isCancelled = () => false) => activateAgentWorkspace(() => explicit || revision !== navigationRevision || isCancelled());
}
