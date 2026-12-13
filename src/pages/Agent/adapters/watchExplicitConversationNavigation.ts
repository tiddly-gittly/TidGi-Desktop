import { beginExplicitAgentNavigation } from './agentWorkspaceActivation';
import { consumeExplicitConversationNavigation } from './consumeExplicitConversationNavigation';

/** Keep a mounted Agent page consuming explicit host targets instead of replaying them on the next visit. */
export function watchExplicitConversationNavigation(isCancelled: () => boolean) {
  return window.observables.deepLink?.agentConversationNavigation$?.subscribe(target => {
    if (!target || isCancelled()) return;
    const finishNavigation = beginExplicitAgentNavigation();
    void consumeExplicitConversationNavigation(isCancelled).catch((error: unknown) => {
      void window.service.native.log('error', 'Failed to activate linked conversation', { error });
    }).finally(finishNavigation);
  });
}
