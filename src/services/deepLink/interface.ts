import { ProxyPropertyType } from 'electron-ipc-cat/common';
import type { BehaviorSubject } from 'rxjs';
import type { ConversationTarget } from './conversationLink';

export interface AgentConversationNavigation extends ConversationTarget {
  tabId: string;
}

export interface IDeepLinkService {
  agentConversationNavigation$: BehaviorSubject<AgentConversationNavigation | undefined>;
  /** Claim the explicit target retained until the Agent renderer initializes. */
  consumeAgentConversationNavigation(): Promise<AgentConversationNavigation | undefined>;
  /**
   * Initialize deep link service.
   * @param protocol The protocol to be used for deep linking.
   */
  initializeDeepLink(protocol: string): void;
  /**
   * Open a deep link URL programmatically from within the app.
   * Supports:
   * - `tidgi://<workspaceId>/#:TiddlerName` — open a tiddler
   * - `tidgi://preferences/<sectionId>` — open preferences window at a specific section
   */
  openDeepLink(url: string): Promise<void>;
  /**
   * Process any pending deep link after workspaces are initialized.
   * Should be called after all workspaces are ready.
   */
  processPendingDeepLink(): Promise<void>;
}

export const DeepLinkServiceIPCDescriptor = {
  channel: 'DeepLinkChannel',
  properties: {
    initializeDeepLink: ProxyPropertyType.Function,
    openDeepLink: ProxyPropertyType.Function,
    consumeAgentConversationNavigation: ProxyPropertyType.Function,
    agentConversationNavigation$: ProxyPropertyType.Value$,
    processPendingDeepLink: ProxyPropertyType.Function,
  },
};
