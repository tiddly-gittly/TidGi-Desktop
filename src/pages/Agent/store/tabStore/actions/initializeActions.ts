import { TabState } from '@/pages/Agent/types/tab';
import { StateCreator } from 'zustand';
import { TabsState } from '../types';

/**
 * Initialize tab store actions
 * Loads tabs data from the backend service
 */
export const initializeActionsMiddleware: StateCreator<
  TabsState,
  [],
  [],
  Pick<TabsState, 'initialize'>
> = (set, get) => ({
  /**
   * Initialize the tab store by loading data from the backend service
   * This should be called when the application starts
   */
  initialize: async () => {
    // A failed read isn't an empty workspace. Let the initializer log and skip activation.
    const closedTabs = await window.service.agentBrowser.getClosedTabs();
    await window.service.agentBrowser.updateTabsObservable();
    const tabs = await window.service.agentBrowser.getAllTabs();
    const activeId = (items: TabsState['tabs']) => items.find(tab => tab.state === TabState.ACTIVE)?.id ?? null;
    get()._tabsSubscription$?.unsubscribe();
    set({ tabs, activeTabId: activeId(tabs), closedTabs, initialized: true });
    const subscription = window.observables.agentBrowser.tabs$.subscribe(items => {
      set({ tabs: items, activeTabId: activeId(items) });
    });
    set({ _tabsSubscription$: subscription });
  },
});
