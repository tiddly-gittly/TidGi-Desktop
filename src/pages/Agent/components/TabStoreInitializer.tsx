import { useEffect } from 'react';
import { prepareAgentWorkspaceActivation } from '../adapters/agentWorkspaceActivation';
import { watchExplicitConversationNavigation } from '../adapters/watchExplicitConversationNavigation';
import { useTabStore } from '../store/tabStore';

/**
 * TabStoreInitializer component
 * This component initializes the tab store by loading data from the backend service.
 * It should be mounted near the root of your application.
 */
export function TabStoreInitializer() {
  const { initialize } = useTabStore();

  useEffect(() => {
    // Initialize the tab store when the component mounts
    let cancelled = false;
    const restoringWindow = !useTabStore.getState().initialized &&
      performance.getEntriesByType('navigation').some(entry => (entry as PerformanceNavigationTiming).type === 'reload');
    const activateAgentWorkspace = prepareAgentWorkspaceActivation();
    let navigationSubscription: ReturnType<typeof watchExplicitConversationNavigation>;
    initialize().then(async () => {
      if (cancelled) return;
      navigationSubscription = watchExplicitConversationNavigation(() => cancelled);
      if (restoringWindow && useTabStore.getState().activeTabId) return;
      await activateAgentWorkspace(() => cancelled);
    }).catch((error: unknown) => {
      void window.service.native.log('error', 'Failed to initialize tab store', { function: 'TabStoreInitializer.initialize', error });
    });
    return () => {
      cancelled = true;
      navigationSubscription?.unsubscribe();
    };
  }, [initialize]);

  // This component doesn't render anything
  return null;
}
