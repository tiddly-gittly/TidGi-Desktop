import { createAgentRunLogDetailLoader, getDisplayTruncation, type MessageDetailLoader } from '@memeloop/react-ui/chat';

import { createAgentDeviceRpcClient } from 'memeloop/device-network';
import { createSecureBrowserUuid } from './createSecureBrowserUuid';
import { loadDesktopMessageDetail } from './DesktopMessageContent';

export function createDesktopMessageDetailLoader(): MessageDetailLoader {
  const runLogLoader = createAgentRunLogDetailLoader({
    pull: async ({ message, cursor, limit, maxBytes, signal }) => {
      const reference = message.detailRef;
      if (reference?.type !== 'agent-run' || !reference.conversationId || !reference.nodeId) {
        throw new Error('agent_run_detail_reference_required');
      }
      signal.throwIfAborted();
      const { peerId } = await window.service.deviceNetwork.getLocalIdentity();
      const options = { cursor, direction: 'forward' as const, limit, maxBytes };
      const response = reference.nodeId === peerId
        ? await window.service.agentInstance.getAgentMessagePage(reference.conversationId, options)
        : await createAgentDeviceRpcClient({
          peerId: reference.nodeId,
          createRequestId: createSecureBrowserUuid,
          sendRpc: (target, method, parameters, callOptions) => window.service.deviceNetwork.sendRpc(target, method, parameters, callOptions),
        }).getMessagePage({ conversationId: reference.conversationId, ...options }, { signal });
      signal.throwIfAborted();
      if (response.reset) throw new Error('agent_run_detail_revision_changed');
      return {
        items: response.items.map(item => ({ label: item.role, content: item.content })),
        truncated: response.hasMoreAfter || response.items.some(item => getDisplayTruncation(item)?.truncated === true),
        ...(response.nextCursor === undefined ? {} : { nextCursor: response.nextCursor }),
      };
    },
  });

  return async (message, request) => {
    if (request.toolInput || request.toolResult) return loadDesktopMessageDetail(message, request);
    if (message.detailRef?.type === 'agent-run') return runLogLoader(message, request);
    if (getDisplayTruncation(message)?.capability !== 'detail') return null;
    return loadDesktopMessageDetail(message, request);
  };
}
