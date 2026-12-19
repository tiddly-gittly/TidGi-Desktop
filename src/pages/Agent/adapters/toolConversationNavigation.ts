import type { AgentSessionController } from 'memeloop';
import { create } from 'zustand';
import { createSecureBrowserUuid } from './createSecureBrowserUuid';

export interface ToolConversationNavigation {
  conversationId: string;
  messageId: string;
  requestId: string;
}
interface NavigationState {
  pending: Readonly<Record<string, ToolConversationNavigation | undefined>>;
  request: (conversationId: string, messageId: string) => void;
  consume: (request: ToolConversationNavigation) => void;
}
export const useToolConversationNavigation = create<NavigationState>(set => ({
  pending: {},
  request: (conversationId, messageId) => {
    set(state => ({
      pending: {
        ...state.pending,
        [conversationId]: { conversationId, messageId, requestId: createSecureBrowserUuid() },
      },
    }));
  },
  consume: request => {
    set(state => {
      if (state.pending[request.conversationId]?.requestId !== request.requestId) return state;
      const pending = { ...state.pending };
      delete pending[request.conversationId];
      return { pending };
    });
  },
}));

export async function seekDesktopToolConversation(
  controller: Pick<AgentSessionController, 'seekToMessage'>,
  request: ToolConversationNavigation,
  revision: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const message = await window.service.agentInstance.getAgentMessageIdentity(request.conversationId, request.messageId);
  signal.throwIfAborted();
  if (message?.messageId !== request.messageId || !message.turnId) throw new Error('agent_conversation_message_not_found');
  const result = await controller.seekToMessage(message.messageId, message.turnId, undefined, { expectedRevision: revision, signal });
  signal.throwIfAborted();
  if (result?.reset) {
    const retried = await controller.seekToMessage(message.messageId, message.turnId, undefined, { expectedRevision: result.revision, signal });
    signal.throwIfAborted();
    if (retried?.reset) throw new Error('agent_conversation_revision_changed');
  }
}
