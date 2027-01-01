import { useTabStore } from '../store/tabStore';
import { tabsInDisplayOrder } from '../store/tabStore/tabOrder';
import { type IChatTab, type TabItem, TabState, TabType } from '../types/tab';
import { consumeExplicitConversationNavigation } from './consumeExplicitConversationNavigation';
let navigationRevision = 0;
let explicitNavigationCount = 0;
let openingTab: Promise<{ id: string }> | undefined;

/** The Wiki selection action creates a split tab with the source Wiki beside its initial message. */
export function initialChatWiki(tab: IChatTab, tabs: readonly TabItem[]): string | undefined {
  if (!tab.initialMessage || tab.initialEditSource) return;
  const parent = tabs.find(item => item.type === TabType.SPLIT_VIEW && item.childTabs.some(child => child.id === tab.id));
  if (parent?.type === TabType.SPLIT_VIEW) {
    const wiki = parent.childTabs.find(child => child.type === TabType.WIKI_EMBED);
    if (wiki && !wiki.peerId && !wiki.conversationId && wiki.workspaceId !== 'default') return wiki.workspaceId;
  }
}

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
  const store = useTabStore.getState();
  const first = tabsInDisplayOrder(store.tabs)[0];
  if (first) {
    if (first.type === TabType.CHAT && first.agentId && first.startupDraft) {
      const wiki = await window.service.workspaceView.getActiveWikiWorkspaceId();
      // The host only follows a wiki change for an untouched, unpinned landing draft.
      if (wiki && !cancelled()) {
        await window.service.agentInstance.setConversationWorkspace(first.agentId, wiki, 'landing');
      }
    }
    if (!cancelled() && first.id !== initialActiveTab) store.setActiveTab(first.id);
    return;
  }
  const superseded = () => cancelled() || useTabStore.getState().tabs.length > 0;
  const conversationId = await window.service.preference.get('mainAgentConversationId');
  if (cancelled()) return;
  const configured = conversationId ? await window.service.agentInstance.getAgentMetadata(conversationId) : undefined;
  if (cancelled()) return;
  if (await consumeExplicitConversationNavigation(cancelled)) return;
  if (superseded()) return;
  const preferred = configured && !configured.closed ? configured : undefined;
  const sourceWikiId = preferred ? undefined : await window.service.workspaceView.getActiveWikiWorkspaceId();
  if (superseded()) return;
  const conversation = preferred ?? await window.service.agentInstance.getOrCreateStartupDraft(sourceWikiId);
  if (superseded()) return;
  openingTab ??= store.addTab(TabType.CHAT, {
    state: TabState.INACTIVE,
    agentId: conversation.id,
    agentDefId: conversation.agentDefId,
    title: conversation.name,
  }).finally(() => {
    openingTab = undefined;
  });
  const tab = await openingTab;
  if (!cancelled()) useTabStore.getState().setActiveTab(tab.id);
}

/** Capture intent before asynchronous store initialization so explicit routing keeps priority. */
export function prepareAgentWorkspaceActivation(): (isCancelled?: () => boolean) => Promise<void> {
  const revision = navigationRevision;
  const explicit = explicitNavigationCount > 0;
  return (isCancelled = () => false) => activateAgentWorkspace(() => explicit || revision !== navigationRevision || isCancelled());
}
