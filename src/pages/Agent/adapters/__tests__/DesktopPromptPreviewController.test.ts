import { PromptPreviewAuditSessionStore, type PromptPreviewClient, type PromptPreviewPreparedExecution } from 'memeloop';
import { AGENT_DEVICE_RPC_METHODS, encodePromptPreviewRpcDetail } from 'memeloop/device-network';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDesktopPromptPreviewController, type DesktopPromptPreviewBridge } from '../DesktopPromptPreviewController';

describe('createDesktopPromptPreviewController', () => {
  it('sends only the requested source, never the current draft, and does not retry a missing historical request as live', async () => {
    const bridge = bridgeFixture(async input => {
      if (input.source) throw new Error('prompt_preview_last_request_unavailable');
      return auditExecution();
    });
    const controller = createDesktopPromptPreviewController({
      bridge,
      previewClient: previewClient(),
      createRequestId: () => 'request-source-1',
    });
    const config = { prompts: [], plugins: [] };
    await expect(controller.generate(config, 'conversation', 'unsent draft', 'last-request')).resolves.toBeNull();
    expect(bridge.preparePromptPreviewExecutionModelRequest).toHaveBeenCalledExactlyOnceWith({
      requestId: 'request-source-1',
      conversationId: 'conversation',
      source: 'last-request',
    });
    expect(controller.getState()).toMatchObject({ currentStep: 'error', result: null, lastRequestUnavailable: true });
    await controller.generate(config, 'conversation', 'unsent draft');
    expect(controller.getState().lastRequestUnavailable).toBe(false);
    expect(bridge.preparePromptPreviewExecutionModelRequest).toHaveBeenLastCalledWith({
      requestId: 'request-source-1',
      conversationId: 'conversation',
      inputText: 'unsent draft',
    });
  });

  it('uses only the bounded opaque audit session and retains the exact route', async () => {
    const execution = auditExecution();
    const bridge = bridgeFixture(async () => execution);
    const client = previewClient();
    const controller = createDesktopPromptPreviewController({
      bridge,
      previewClient: client,
      createRequestId: () => 'request-scale-1',
    });

    const result = await controller.generate({ prompts: [], plugins: [] }, 'conversation-long');

    expect(client.generatePreview).not.toHaveBeenCalled();
    expect(result?.audit.route).toEqual({
      providerId: 'provider-exact',
      logicalModelId: 'logical-exact',
      wireModelId: 'wire-exact',
      apiMode: 'responses',
    });
    expect(result?.audit.initialPage.items.length).toBeLessThanOrEqual(50);
    expect(result).not.toHaveProperty('modelRequest');
    expect(result).not.toHaveProperty('messages');
  });

  it('cancels, releases, and ignores a superseded generation', async () => {
    let resolveFirst: ((value: PromptPreviewPreparedExecution) => void) | undefined;
    const first = new Promise<PromptPreviewPreparedExecution>(resolve => {
      resolveFirst = resolve;
    });
    const oldExecution = auditExecution('old');
    const currentExecution = auditExecution('current');
    const prepare = vi.fn<DesktopPromptPreviewBridge['preparePromptPreviewExecutionModelRequest']>()
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce(currentExecution);
    const bridge = bridgeFixture(prepare);
    const client = previewClient();
    const identifiers = ['request-old-1', 'request-new-2'];
    const controller = createDesktopPromptPreviewController({
      bridge,
      previewClient: client,
      createRequestId: () => identifiers.shift()!,
    });

    const stale = controller.generate({ prompts: [], plugins: [] }, 'conversation-long');
    const current = controller.generate({ prompts: [], plugins: [] }, 'conversation-long');
    resolveFirst!(oldExecution);

    await expect(stale).resolves.toBeNull();
    await expect(current).resolves.toBeTruthy();
    expect(bridge.cancelPromptPreview).toHaveBeenCalledWith('request-old-1');
    expect(client.releaseAuditSession).toHaveBeenCalledWith({
      sessionId: oldExecution.sessionId,
      expectedRevision: oldExecution.revision,
    });
    expect(controller.getState().currentStep).toBe('complete');
  });

  it('cancels main preparation when the dialog closes', async () => {
    let signalObserved = false;
    let rejectPreparation: ((error: Error) => void) | undefined;
    const bridge: DesktopPromptPreviewBridge = {
      preparePromptPreviewExecutionModelRequest: vi.fn(async () =>
        await new Promise<PromptPreviewPreparedExecution>((_resolve, reject) => {
          signalObserved = true;
          rejectPreparation = reject;
        })
      ),
      cancelPromptPreview: vi.fn(async () => {
        rejectPreparation?.(new DOMException('cancelled', 'AbortError'));
      }),
    };
    const controller = createDesktopPromptPreviewController({
      bridge,
      previewClient: previewClient(),
      createRequestId: () => 'request-close-1',
    });
    controller.open();
    const pending = controller.generate({ prompts: [], plugins: [] }, 'conversation-long');
    await vi.waitFor(() => {
      expect(signalObserved).toBe(true);
    });

    controller.close();

    await expect(pending).resolves.toBeNull();
    expect(bridge.cancelPromptPreview).toHaveBeenCalledWith('request-close-1');
    expect(controller.getState().open).toBe(false);
  });
});

describe('default Desktop prompt preview routing', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps history, page, detail and release on the original executor even after the conversation moves', async () => {
    const { agentInstance, deviceNetwork } = desktopServices();
    const { execution, store } = auditSession('remote');
    const handle = { sessionId: execution.sessionId, expectedRevision: execution.revision };
    const page = { ...handle, mode: 'around' as const, entryIndex: 1, limit: 2, maxBytes: 4_096 };
    const detail = { ...handle, target: { kind: 'request' as const }, maxBytes: 4_096 };
    deviceNetwork.sendRpc
      .mockResolvedValueOnce(execution)
      .mockResolvedValueOnce(store.getPage(page))
      .mockResolvedValueOnce(encodePromptPreviewRpcDetail(store.getDetail(detail)))
      .mockResolvedValueOnce({ released: true });
    const controller = createDesktopPromptPreviewController();
    const config = { prompts: [], plugins: [] };
    const result = await controller.generate(config, 'conversation', 'unsent draft', 'last-request');
    expect(result?.audit).toEqual(execution);

    agentInstance.getAgentMetadata.mockResolvedValue({ id: 'conversation', executionPeerId: 'peer-local' });
    await expect(controller.getAuditPage(page)).resolves.toEqual(store.getPage(page));
    const chunk = await controller.getAuditDetail(detail);
    expect([...chunk.canonicalUtf8]).toEqual([...store.getDetail(detail).canonicalUtf8]);
    controller.close();

    const methods = AGENT_DEVICE_RPC_METHODS;
    const operation = { operationId: expect.stringMatching(/\S/u) };
    await vi.waitFor(() => {
      expect(deviceNetwork.finishOperation).toHaveBeenCalledTimes(4);
    });
    expect(deviceNetwork.sendRpc.mock.calls).toEqual([
      ['peer-remote', methods.preparePromptPreviewExecutionModelRequest, { conversationId: 'conversation', requestId: expect.any(String), source: 'last-request' }, operation],
      ['peer-remote', methods.getPromptPreviewAuditPage, { ...page, conversationId: 'conversation' }, operation],
      ['peer-remote', methods.getPromptPreviewAuditDetail, { ...detail, conversationId: 'conversation' }, operation],
      ['peer-remote', methods.releasePromptPreviewAuditSession, { ...handle, conversationId: 'conversation' }, operation],
    ]);
    const operationIds = deviceNetwork.sendRpc.mock.calls.map(call => call[3]?.operationId);
    expect(new Set(operationIds).size).toBe(4);
    expect(deviceNetwork.finishOperation.mock.calls).toEqual(operationIds.map(id => [id]));
    expect(agentInstance.preparePromptPreviewExecutionModelRequest).not.toHaveBeenCalled();
    expect(agentInstance.getPromptPreviewAuditPage).not.toHaveBeenCalled();
    expect(agentInstance.getPromptPreviewAuditDetail).not.toHaveBeenCalled();
    expect(agentInstance.releasePromptPreviewAuditSession).not.toHaveBeenCalled();

    controller.open();
    agentInstance.preparePromptPreviewExecutionModelRequest.mockResolvedValueOnce(auditExecution('local'));
    await controller.generate(config, 'conversation', 'draft');
    expect(agentInstance.preparePromptPreviewExecutionModelRequest).toHaveBeenCalledExactlyOnceWith({
      conversationId: 'conversation',
      requestId: expect.any(String),
      inputText: 'draft',
    });
    expect(deviceNetwork.sendRpc).toHaveBeenCalledTimes(4);
    controller.close();
  });

  it('aborts and finishes the same Desktop RPC operation when closing a remote preview', async () => {
    const { deviceNetwork } = desktopServices();
    const response = Promise.withResolvers<PromptPreviewPreparedExecution>();
    deviceNetwork.sendRpc.mockReturnValueOnce(response.promise);
    const controller = createDesktopPromptPreviewController();
    controller.open();
    const pending = controller.generate({ prompts: [], plugins: [] }, 'conversation', undefined, 'last-request');
    await vi.waitFor(() => {
      expect(deviceNetwork.sendRpc).toHaveBeenCalledOnce();
    });
    const operationId = deviceNetwork.sendRpc.mock.calls[0][3]?.operationId;
    expect(operationId).toEqual(expect.any(String));

    controller.close();
    expect(deviceNetwork.abortOperation).toHaveBeenCalledExactlyOnceWith(operationId);
    response.reject(new Error('prompt_preview_last_request_unavailable'));
    await expect(pending).resolves.toBeNull();
    expect(deviceNetwork.finishOperation).toHaveBeenCalledExactlyOnceWith(operationId);
    expect(controller.getState()).toMatchObject({ open: false, lastRequestUnavailable: false });
  });

  it.each(
    [
      ['prompt_preview_last_request_unavailable', true],
      ['rpc_permission_denied', false],
      ['connection closed', false],
    ] as const,
  )('handles remote %s without retrying locally or switching to a draft', async (code, missing) => {
    const { agentInstance, deviceNetwork } = desktopServices();
    deviceNetwork.sendRpc.mockRejectedValueOnce(new Error(`Error invoking remote method: ${code}`));
    const controller = createDesktopPromptPreviewController();

    await expect(controller.generate({ prompts: [], plugins: [] }, 'conversation', 'draft', 'last-request')).resolves.toBeNull();

    expect(controller.getState()).toMatchObject({ currentStep: 'error', result: null, lastRequestUnavailable: missing });
    expect(deviceNetwork.sendRpc).toHaveBeenCalledOnce();
    expect(agentInstance.preparePromptPreviewExecutionModelRequest).not.toHaveBeenCalled();
  });
});

function desktopServices() {
  const agentInstance = {
    getAgentMetadata: vi.fn().mockResolvedValue({ id: 'conversation', executionPeerId: 'peer-remote' }),
    preparePromptPreviewExecutionModelRequest: vi.fn(),
    getPromptPreviewAuditPage: vi.fn(),
    getPromptPreviewAuditDetail: vi.fn(),
    releasePromptPreviewAuditSession: vi.fn().mockResolvedValue(undefined),
  };
  const deviceNetwork = {
    getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'peer-local' }),
    sendRpc: vi.fn<typeof window.service.deviceNetwork.sendRpc>(),
    abortOperation: vi.fn().mockResolvedValue(undefined),
    finishOperation: vi.fn().mockResolvedValue(undefined),
  };
  vi.stubGlobal('window', { service: { agentInstance, deviceNetwork } });
  return { agentInstance, deviceNetwork };
}

function bridgeFixture(
  prepare: DesktopPromptPreviewBridge['preparePromptPreviewExecutionModelRequest'],
): DesktopPromptPreviewBridge {
  return {
    preparePromptPreviewExecutionModelRequest: vi.fn(prepare),
    cancelPromptPreview: vi.fn(async () => undefined),
  };
}

function previewClient(): PromptPreviewClient {
  return {
    generatePreview: vi.fn(async () => ({ flatPrompts: [], processedPrompts: [] })),
    getAuditPage: vi.fn(async () => {
      throw new Error('unused');
    }),
    getAuditDetail: vi.fn(async () => {
      throw new Error('unused');
    }),
    releaseAuditSession: vi.fn(),
  };
}

function auditExecution(label = 'default'): PromptPreviewPreparedExecution {
  return auditSession(label).execution;
}

function auditSession(label: string) {
  const store = new PromptPreviewAuditSessionStore({
    createSessionId: () => `session-${label}`,
    createRevision: () => `revision-${label}`,
  });
  const execution = store.createSession({
    request: {
      providerId: 'provider-exact',
      logicalModelId: 'logical-exact',
      wireModelId: 'wire-exact',
      apiMode: 'responses',
      messages: [
        { role: 'system', content: 'system exact' },
        { role: 'assistant', content: 'durable compaction' },
        { role: 'user', content: 'recent input' },
      ],
    },
    sources: ['system', 'context-compaction-summary', 'conversation-message'],
  });
  return { store, execution };
}
