import type { PromptPreviewClient, PromptPreviewPreparedExecution, PromptPreviewPrepareRequest } from 'memeloop';
import { createDevicePromptPreviewEndpoint, PromptPreviewController } from 'memeloop';
import { createAgentDeviceRpcClient } from 'memeloop/device-network';

import { createSecureBrowserUuid } from './createSecureBrowserUuid';
import { createDesktopPromptPreviewClient } from './DesktopPromptPreviewClient';
import { sendDesktopDeviceRpc } from './sendDesktopDeviceRpc';

export interface DesktopPromptPreviewBridge {
  preparePromptPreviewExecutionModelRequest(input: PromptPreviewPrepareRequest): Promise<PromptPreviewPreparedExecution>;
  cancelPromptPreview(requestId: string): Promise<void>;
}

export interface CreateDesktopPromptPreviewControllerOptions {
  bridge?: DesktopPromptPreviewBridge;
  previewClient?: PromptPreviewClient;
  createRequestId?: () => string;
}

/** Create one controller per visible conversation tab. */
export function createDesktopPromptPreviewController(
  options: CreateDesktopPromptPreviewControllerOptions = {},
): PromptPreviewController {
  const bridge = options.bridge ?? defaultBridge();
  const createRequestId = options.createRequestId ?? createSecureBrowserUuid;
  const previewClient = options.previewClient ?? createDesktopPromptPreviewClient();

  return new PromptPreviewController({
    previewClient,
    resolveExecutor: options.bridge ? undefined : async (conversationId, signal) => {
      const agent = await window.service.agentInstance.getAgentMetadata(conversationId);
      signal.throwIfAborted();
      if (agent?.id !== conversationId || agent.closed) throw new Error('prompt_preview_conversation_invalid');
      const peerId = agent.executionPeerId;
      if (!peerId || peerId === (await window.service.deviceNetwork.getLocalIdentity()).peerId) return;
      const peer = createAgentDeviceRpcClient({ peerId, createRequestId, sendRpc: sendDesktopDeviceRpc });
      return createDevicePromptPreviewEndpoint(peer, conversationId, createRequestId);
    },
    prepareExecutionModelRequest: async (conversationId, _agentFrameworkConfig, callOptions) => {
      const requestId = createRequestId();
      const cancel = () => {
        void bridge.cancelPromptPreview(requestId).catch(() => undefined);
      };
      callOptions.signal.addEventListener('abort', cancel, { once: true });
      try {
        callOptions.signal.throwIfAborted();
        const execution = await bridge.preparePromptPreviewExecutionModelRequest({
          requestId,
          conversationId,
          ...(callOptions.source ? { source: callOptions.source } : callOptions.inputText === undefined ? {} : { inputText: callOptions.inputText }),
        });
        if (callOptions.signal.aborted) {
          await Promise.resolve(previewClient.releaseAuditSession({
            sessionId: execution.sessionId,
            expectedRevision: execution.revision,
          })).catch(() => undefined);
        }
        callOptions.signal.throwIfAborted();
        return execution;
      } finally {
        callOptions.signal.removeEventListener('abort', cancel);
      }
    },
  });
}

function defaultBridge(): DesktopPromptPreviewBridge {
  return window.service.agentInstance;
}
