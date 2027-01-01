import type { AgentInstanceState, AgentLoopStep, MemeLoopRunStatus, MemeLoopRuntimeUpdate } from 'memeloop';
import { resolveAgentToolLoopTerminalState } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';

import { AgentInstanceService } from '../index';
import { observeRun, waitForTerminalRun } from '../runtime/observeRun';
import * as scheduledTaskManager from '../tools/scheduledTaskManager';

describe('AgentInstanceService durable execution IPC', () => {
  it('captures completion during the initial status read without querying each streamed step', async () => {
    const target = { conversationId: 'chat', runId: 'run' };
    let emit!: (update: MemeLoopRuntimeUpdate) => void;
    const release = vi.fn();
    const runtime = {
      subscribeToUpdates(_: string, listener: typeof emit) {
        emit = listener;
        return release;
      },
    };
    const status: MemeLoopRunStatus = {
      ...target,
      definitionId: 'agent',
      requestId: 'request',
      requestPeerId: 'self',
      turnId: 'root',
      state: 'running',
      acceptedAt: 0,
      updatedAt: 1,
      payloadDigest: 'a'.repeat(64),
    };
    const first = Promise.withResolvers<MemeLoopRunStatus>();
    const read = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(status).mockResolvedValue({ ...status, state: 'completed' });
    const result = waitForTerminalRun(observeRun(runtime, target, read));
    emit({ ...target, type: 'cancelled', runId: 'other' });
    for (let index = 0; index < 100; index++) emit({ ...target, type: 'agent-step', step: { type: 'thinking', data: {} } });
    emit({ ...target, type: 'agent-done' });
    first.resolve(status);
    expect((await result).state).toBe('completed');
    expect(read).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledOnce();
  });

  const attachmentReference = {
    contentHash: `sha256:${'a'.repeat(64)}`,
    filename: 'authorized.png',
    mimeType: 'image/png',
    size: 4,
  } as const;

  it.each([false, true])('does not publish hidden inbox receipts to live subscribers (streaming: %s)', async streaming => {
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    const next = vi.fn();
    const toConversationProjection = vi.fn();
    Object.assign(service, { conversationSubjects: new Map([['conversation-1', { next }]]), toConversationProjection });
    const publisher = service as unknown as { publishConversationMessage(message: { conversationId: string; hidden: boolean }, streaming: boolean): Promise<void> };
    await publisher.publishConversationMessage({ conversationId: 'conversation-1', hidden: true }, streaming);
    expect(next).not.toHaveBeenCalled();
    expect(toConversationProjection).not.toHaveBeenCalled();
  });

  it('observes cancellation during runtime preparation before sending a durable message', async () => {
    const controller = new AbortController();
    const reason = new Error('Stopped during runtime lookup');
    const ready = Promise.withResolvers<undefined>();
    const unsubscribe = vi.fn();
    const runtime = {
      subscribeToUpdates: vi.fn().mockReturnValue(unsubscribe),
      sendMessage: vi.fn(),
      cancelRun: vi.fn(),
    };
    const pending = Promise.withResolvers<typeof runtime>();
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    Object.assign(service, {
      deviceNetworkService: { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'peer-local' }) },
      agentDefinitionService: { getAgentDef: vi.fn().mockResolvedValue({ id: 'definition-1' }) },
      getAgentMetadata: vi.fn().mockResolvedValue({ id: 'conversation-1', agentDefId: 'definition-1' }),
      getAgentMessage: vi.fn().mockResolvedValue(undefined),
      createAgentDeviceRpcRunTurn: vi.fn().mockResolvedValue({
        conversationId: 'conversation-1',
        definitionId: 'definition-1',
        requestId: 'request-1',
        turnId: 'turn-1',
        message: 'hello',
      }),
      captureBeforeTurnCommitMap: vi.fn().mockResolvedValue({}),
      updateAgentStatusBestEffort: updateStatus,
      getDurableAgentRuntime: vi.fn(() => {
        ready.resolve(undefined);
        return pending.promise;
      }),
    });

    const execution = service.executeLocalAgentMessage({
      target: { kind: 'local' },
      provenance: { conversationId: 'conversation-1', definitionId: 'definition-1', requestId: 'request-1', turnId: 'turn-1' },
      message: 'hello',
    }, { signal: controller.signal });
    await ready.promise;
    controller.abort(reason);
    pending.resolve(runtime);

    await expect(execution).rejects.toBe(reason);
    expect(runtime.sendMessage).not.toHaveBeenCalled();
    expect(runtime.cancelRun).not.toHaveBeenCalled();
    expect(updateStatus).toHaveBeenLastCalledWith('conversation-1', expect.objectContaining({ state: 'canceled' }));
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it.each([
    { requestId: 'heartbeat:conversation-1:2026-11-04:request', enabledAfterRun: true, shouldStart: false },
    { requestId: 'user-request', enabledAfterRun: false, shouldStart: false },
    { requestId: 'user-request', enabledAfterRun: true, shouldStart: true },
  ])('preserves heartbeat lifecycle after $requestId (enabled=$enabledAfterRun)', async ({ requestId, enabledAfterRun, shouldStart }) => {
    const start = vi.spyOn(scheduledTaskManager, 'startHeartbeat').mockImplementation(() => {});
    const stop = vi.spyOn(scheduledTaskManager, 'stopHeartbeat').mockImplementation(() => {});
    const heartbeat = { enabled: true, intervalSeconds: 120, message: 'Review pending work' };
    const getAgentDef = vi.fn()
      .mockResolvedValueOnce({ id: 'definition-1', heartbeat })
      .mockResolvedValue({ id: 'definition-1', heartbeat: { ...heartbeat, enabled: enabledAfterRun } });
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    Object.assign(service, {
      deviceNetworkService: { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'peer-local' }) },
      agentDefinitionService: { getAgentDef },
      getAgentMetadata: vi.fn().mockResolvedValue({ id: 'conversation-1', agentDefId: 'definition-1', volatile: false }),
      getConversationMeta: vi.fn().mockResolvedValue({ isUserInitiated: true }),
      getAgentMessage: vi.fn().mockResolvedValue(undefined),
      createAgentDeviceRpcRunTurn: vi.fn().mockResolvedValue({
        conversationId: 'conversation-1',
        definitionId: 'definition-1',
        requestId,
        turnId: 'turn-1',
        message: 'hello',
      }),
      captureBeforeTurnCommitMap: vi.fn().mockResolvedValue({}),
      updateAgentStatusBestEffort: vi.fn().mockResolvedValue(undefined),
      getDurableAgentRuntime: vi.fn().mockResolvedValue({
        subscribeToUpdates: vi.fn().mockReturnValue(vi.fn()),
        sendMessage: vi.fn().mockResolvedValue({ runId: 'run-1' }),
      }),
      waitForDurableRun: vi.fn().mockResolvedValue({ state: 'completed' }),
      activeDurableRunIds: new Map(),
    });

    try {
      await service.executeLocalAgentMessage({
        target: { kind: 'local' },
        provenance: { conversationId: 'conversation-1', definitionId: 'definition-1', requestId, turnId: 'turn-1' },
        message: 'hello',
      });
      if (shouldStart) {
        expect(start).toHaveBeenCalledWith('conversation-1', 'definition-1', heartbeat, service, { createdBy: 'agent-definition' });
      } else {
        expect(start).not.toHaveBeenCalled();
      }
      if (enabledAfterRun) expect(stop).not.toHaveBeenCalled();
      else expect(stop).toHaveBeenCalledWith('conversation-1');
    } finally {
      start.mockRestore();
      stop.mockRestore();
    }
  });

  it.each(
    [
      ['input-required', 'input-required'],
      ['blocked', 'failed'],
      ['cancelled', 'canceled'],
    ] as const,
  )('uses Core terminal projection for %s', (status, expected) => {
    const step: AgentLoopStep = { type: 'thinking', data: { status } };
    expect(resolveAgentToolLoopTerminalState(step, 'completed')).toBe(expected satisfies AgentInstanceState);
  });

  it.each(
    [
      ['input-required', 'input-required'],
      ['calling-llm', 'completed'],
      ['blocked', 'failed'],
      ['cancelled', 'canceled'],
    ] as const,
  )('settles a completed durable run with final Core step %s as %s', async (stepStatus, expectedState) => {
    const statuses: string[] = [];
    let listener: ((update: MemeLoopRuntimeUpdate) => void) | undefined;
    const runtime = {
      subscribeToUpdates: vi.fn((_conversationId: string, next: (update: MemeLoopRuntimeUpdate) => void) => {
        listener = next;
        return vi.fn();
      }),
      sendMessage: vi.fn(async () => {
        listener?.({
          type: 'agent-step',
          conversationId: 'conversation-1',
          runId: 'run-1',
          step: { type: 'thinking', data: { status: stepStatus } },
        });
        return {
          runId: 'run-1',
          conversationId: 'conversation-1',
          turnId: 'turn-1',
          requestId: 'request-1',
          state: 'accepted' as const,
        };
      }),
    };
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    Object.assign(service as unknown as Record<string, unknown>, {
      deviceNetworkService: { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'peer-local' }) },
      agentDefinitionService: { getAgentDef: vi.fn().mockResolvedValue({ id: 'definition-1' }) },
      getAgentMetadata: vi.fn().mockResolvedValue({ id: 'conversation-1', agentDefId: 'definition-1' }),
      getAgentMessage: vi.fn().mockResolvedValue(undefined),
      createAgentDeviceRpcRunTurn: vi.fn().mockResolvedValue({
        conversationId: 'conversation-1',
        definitionId: 'definition-1',
        requestId: 'request-1',
        turnId: 'turn-1',
        message: 'hello',
      }),
      captureBeforeTurnCommitMap: vi.fn().mockResolvedValue({}),
      updateAgentStatusBestEffort: vi.fn(async (_agentId: string, status: { state: string }) => {
        statuses.push(status.state);
      }),
      getDurableAgentRuntime: vi.fn().mockResolvedValue(runtime),
      waitForDurableRun: vi.fn().mockResolvedValue({
        runId: 'run-1',
        conversationId: 'conversation-1',
        turnId: 'turn-1',
        requestId: 'request-1',
        state: 'completed',
      }),
      activeDurableRunIds: new Map(),
    });

    await service.executeLocalAgentMessage({
      target: { kind: 'local' },
      provenance: {
        conversationId: 'conversation-1',
        definitionId: 'definition-1',
        requestId: 'request-1',
        turnId: 'turn-1',
      },
      message: 'hello',
    });

    expect(statuses).toEqual(['working', expectedState]);
  });

  it('preserves caller provenance and materializes the exact local user-root message', async () => {
    const sendMessage = vi.fn().mockResolvedValue({
      runId: 'run-1',
      conversationId: 'conversation-1',
      turnId: 'turn-1',
      requestId: 'request-1',
      state: 'accepted',
    });
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    const mutable = service as unknown as Record<string, unknown>;
    mutable.deviceNetworkService = { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'peer-local' }) };
    mutable.agentDefinitionService = {
      getAgentDef: vi.fn().mockResolvedValue({
        id: 'definition-1',
        modelConfig: { providerId: 'test-provider', modelId: 'model-1' },
      }),
    };
    mutable.getAgentMetadata = vi.fn().mockResolvedValue({
      id: 'conversation-1',
      agentDefId: 'definition-1',
    });
    mutable.getDurableAgentRuntime = vi.fn().mockResolvedValue({ sendMessage });

    await expect(service.executeAgentRun({
      conversationId: 'conversation-1',
      definitionId: 'definition-1',
      message: 'hello',
      sendMode: 'compactFirst',
      requestId: 'request-1',
      turnId: 'turn-1',
      userMessage: { content: 'hello' },
    })).resolves.toEqual(expect.objectContaining({ runId: 'run-1' }));

    expect(sendMessage).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      definitionId: 'definition-1',
      message: 'hello',
      sendMode: 'compactFirst',
      requestId: 'request-1',
      turnId: 'turn-1',
      requestPeerId: 'peer-local',
      userMessage: expect.objectContaining({
        messageId: 'turn-1',
        turnId: 'turn-1',
        originNodeId: 'peer-local',
        content: 'hello',
      }),
    });
    const durableInput = sendMessage.mock.calls[0]?.[0];
    expect(JSON.parse(JSON.stringify(durableInput))).toStrictEqual(durableInput);
  });

  it('prepares a remote-only profile for MWC without resolving or running it locally', async () => {
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    const getAgentDef = vi.fn().mockResolvedValue(undefined);
    const getDurableAgentRuntime = vi.fn();
    const provenance = { conversationId: 'synced', definitionId: 'personal-mjs', requestId: 'continue', turnId: 'next' };
    Object.assign(service, {
      getAgentMetadata: vi.fn().mockResolvedValue({ id: 'synced', agentDefId: 'personal-mjs', executionPeerId: 'MWC' }),
      preferenceService: { getPreferences: () => ({ agentMessageFormat: 'wikitext' }) },
      agentDefinitionService: { getAgentDef },
      dataSource: { getRepository: () => ({ findOne: async () => null }) },
      getDurableAgentRuntime,
    });
    const modelConfig = { ownerPeerId: 'provider-host', providerId: 'shared', modelId: 'test' };
    const request = await service.prepareAgentDeviceRpcRunTurn({ target: { kind: 'remote', peerId: 'MWC' }, provenance, message: 'continue here', modelConfig });
    expect(request).toMatchObject({ ...provenance, modelConfig, message: 'continue here', userMessage: { content: 'continue here', metadata: { replyFormat: 'wikitext' } } });
    expect(getAgentDef).not.toHaveBeenCalled();
    await expect(service.executeAgentRun(request)).rejects.toThrow('agent definition not found');
    expect(getDurableAgentRuntime).not.toHaveBeenCalled();
  });

  it('pins a local default to the controller and never substitutes it for a selected remote owner', async () => {
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    const selection = { providerId: 'shared', modelId: 'model' };
    const getAgentMetadata = vi.fn().mockResolvedValue({ agentDefId: 'definition' });
    const getAIConfig = vi.fn().mockResolvedValue({ default: selection });
    const updateAgent = vi.fn();
    Object.assign(service, {
      getAgentMetadata,
      updateAgent,
      agentDefinitionService: { getAgentDef: vi.fn().mockResolvedValue(undefined) },
      externalAPIService: { getAIConfig },
      deviceNetworkService: { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'controller' }) },
    });
    const pinned = { ...selection, ownerPeerId: 'controller' };
    expect(await service.pinConversationModelConfig('chat')).toEqual(pinned);
    expect(updateAgent).toHaveBeenCalledWith('chat', { modelConfig: pinned });
    const remote = { ...selection, ownerPeerId: 'owner', parameters: { temperature: 0.3 } };
    getAgentMetadata.mockResolvedValue({ agentDefId: 'definition', modelConfig: remote });
    expect(await service.pinConversationModelConfig('chat')).toEqual(remote);
    expect(updateAgent).toHaveBeenCalledOnce();
    expect(getAIConfig).toHaveBeenCalledOnce();
  });

  it('admits a pinned peer model with no local model configuration', async () => {
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    const modelConfig = { ownerPeerId: 'owner', providerId: 'shared', modelId: 'model' };
    const sendMessage = vi.fn().mockResolvedValue({ runId: 'run' });
    Object.assign(service, {
      getAgentMetadata: vi.fn().mockResolvedValue({ agentDefId: 'definition' }),
      agentDefinitionService: { getAgentDef: vi.fn().mockResolvedValue({ id: 'definition' }) },
      deviceNetworkService: { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'execution-host' }) },
      getDurableAgentRuntime: vi.fn().mockResolvedValue({ sendMessage }),
    });
    await service.executeAgentRun({ conversationId: 'chat', definitionId: 'definition', requestId: 'request', turnId: 'turn', message: 'test', modelConfig });
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ modelConfig }));
  });

  it('rejects a renderer run whose conversation definition does not match', async () => {
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    const mutable = service as unknown as Record<string, unknown>;
    mutable.getAgentMetadata = vi.fn().mockResolvedValue({ id: 'conversation-1', agentDefId: 'other-definition' });

    await expect(service.executeAgentRun({
      conversationId: 'conversation-1',
      definitionId: 'definition-1',
      message: 'hello',
      requestId: 'request-1',
      turnId: 'turn-1',
    })).rejects.toThrow('agent conversation definition mismatch');
  });

  it('rejects attachment range reads when another conversation does not reference the blob', async () => {
    const readRange = vi.fn();
    const query = vi.fn().mockResolvedValue([{ found: 0 }]);
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    Object.assign(service as unknown as Record<string, unknown>, {
      agentInstanceRepository: {},
      agentMessageRepository: {},
      remoteScheduledTaskProjectionRepository: {},
      dataSource: { query },
      attachmentUploadStore: {
        getReference: vi.fn().mockResolvedValue(attachmentReference),
        hasCommittedScope: vi.fn().mockReturnValue(false),
        readRange,
      },
    });

    await expect(service.readAgentAttachmentChunk({
      conversationId: 'unrelated-conversation',
      reference: attachmentReference,
      offset: 0,
      maxBytes: 4,
    })).rejects.toThrow('attachment is not authorized for this conversation');

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('conversation_attachment_references'),
      ['unrelated-conversation', attachmentReference.contentHash, attachmentReference.filename, attachmentReference.mimeType, attachmentReference.size],
    );
    expect(readRange).not.toHaveBeenCalled();
  });

  it('rejects attachment aliases without an exact conversation-scoped reference', async () => {
    const query = vi.fn().mockResolvedValue([{ found: 0 }]);
    const readRange = vi.fn();
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    Object.assign(service as unknown as Record<string, unknown>, {
      agentInstanceRepository: {},
      agentMessageRepository: {},
      remoteScheduledTaskProjectionRepository: {},
      dataSource: { query },
      attachmentUploadStore: {
        getReference: vi.fn().mockResolvedValue(attachmentReference),
        hasCommittedScope: vi.fn(),
        readRange,
      },
    });

    await expect(service.readAgentAttachmentChunk({
      conversationId: 'conversation-1',
      reference: { ...attachmentReference, filename: 'substituted.png' },
      offset: 0,
      maxBytes: 4,
    })).rejects.toThrow('attachment is not authorized for this conversation');

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('conversation_attachment_references'),
      ['conversation-1', attachmentReference.contentHash, 'substituted.png', attachmentReference.mimeType, attachmentReference.size],
    );
    expect(readRange).not.toHaveBeenCalled();
  });

  it('throws the exact typed Core run error for a missing model before accepting a run', async () => {
    const sendMessage = vi.fn();
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    const mutable = service as unknown as Record<string, unknown>;
    mutable.agentDefinitionService = { getAgentDef: vi.fn().mockResolvedValue({ id: 'definition-1' }) };
    mutable.externalAPIService = { getAIConfig: vi.fn().mockResolvedValue({ default: undefined }) };
    mutable.getAgentMetadata = vi.fn().mockResolvedValue({
      id: 'conversation-1',
      agentDefId: 'definition-1',
    });
    mutable.getDurableAgentRuntime = vi.fn().mockResolvedValue({ sendMessage });

    await expect(service.executeAgentRun({
      conversationId: 'conversation-1',
      definitionId: 'definition-1',
      message: 'hello',
      requestId: 'request-1',
      turnId: 'turn-1',
    })).rejects.toMatchObject({
      name: 'AgentRunFailure',
      agentRunError: expect.objectContaining({
        code: 'PROVIDER_CONFIGURATION_MISSING',
        retryable: false,
        localizedParams: { settingField: 'model' },
        settingTarget: { kind: 'runtime', section: 'agent' },
      }),
    });
    await expect(service.executeAgentRunForRenderer({
      conversationId: 'conversation-1',
      definitionId: 'definition-1',
      message: 'hello',
      requestId: 'request-2',
      turnId: 'turn-2',
    })).resolves.toMatchObject({
      kind: 'agent-run-error',
      error: expect.objectContaining({
        code: 'PROVIDER_CONFIGURATION_MISSING',
        settingTarget: { kind: 'runtime', section: 'agent' },
      }),
    });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('awaits an ask-question answer turn and propagates its terminal failure to the UI', async () => {
    const terminalFailure = new Error('answer run failed');
    const executeLocalAgentMessage = vi.fn().mockRejectedValue(terminalFailure);
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    Object.assign(service as unknown as Record<string, unknown>, {
      executeLocalAgentMessage,
      getAgentMetadata: vi.fn().mockResolvedValue({
        id: 'conversation-1',
        agentDefId: 'definition-1',
      }),
    });

    await expect(service.resolveAskQuestion('conversation-1', 'question-1', 'Approach A')).rejects.toBe(terminalFailure);
    expect(executeLocalAgentMessage).toHaveBeenCalledWith(
      {
        target: { kind: 'local' },
        provenance: {
          conversationId: 'conversation-1',
          definitionId: 'definition-1',
          requestId: 'ask-question:question-1:request',
          turnId: 'ask-question:question-1:turn',
        },
        message: 'Approach A',
      },
    );
  });

  it('publishes one reset invalidation for the atomic retry pair', async () => {
    const retryResult = {
      handle: {
        runId: 'run-retry',
        conversationId: 'conversation-1',
        turnId: 'replacement-turn',
        requestId: 'retry-request',
        state: 'accepted' as const,
      },
      tombstone: { kind: 'tombstone' },
      userEvent: { kind: 'message' },
    };
    const retryTurn = vi.fn().mockResolvedValue(retryResult);
    const publishConversationInvalidation = vi.fn().mockResolvedValue(undefined);
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    Object.assign(service as unknown as Record<string, unknown>, {
      agentInstanceRepository: {},
      agentMessageRepository: {},
      remoteScheduledTaskProjectionRepository: {},
      conversationSubjects: new Map([['conversation-1', {}]]),
      deviceNetworkService: { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'peer-local' }) },
      getConversationState: vi.fn().mockResolvedValue({ revision: '4', totalMessages: 2 }),
      getDurableAgentRuntime: vi.fn().mockResolvedValue({ retryTurn }),
      publishConversationInvalidation,
    });

    await expect(service.retryConversationTurn({
      conversationId: 'conversation-1',
      definitionId: 'definition-1',
      newTurnId: 'replacement-turn',
      requestId: 'retry-request',
      turnId: 'source-turn',
    })).resolves.toEqual({ ok: true, ...retryResult.handle, tombstone: retryResult.tombstone, userEvent: retryResult.userEvent });
    expect(publishConversationInvalidation).toHaveBeenCalledWith(
      'conversation-1',
      { revision: '4', totalMessages: 2 },
      'reset',
    );
  });

  it('executes background work through a stable durable payload without volatile timestamps', async () => {
    const sent: unknown[] = [];
    const sendMessage = vi.fn(async input => {
      sent.push(structuredClone(input));
      return {
        runId: 'run-1',
        conversationId: 'conversation-1',
        turnId: 'scheduled:turn',
        requestId: 'scheduled:request',
        state: 'accepted',
      };
    });
    const getRunStatus = vi.fn().mockResolvedValue({
      runId: 'run-1',
      conversationId: 'conversation-1',
      definitionId: 'definition-1',
      turnId: 'scheduled:turn',
      requestPeerId: 'peer-local',
      requestId: 'scheduled:request',
      payloadDigest: 'digest',
      state: 'completed',
      acceptedAt: 1,
      updatedAt: 2,
      finishedAt: 2,
    });
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    const mutable = service as unknown as Record<string, unknown>;
    mutable.deviceNetworkService = { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'peer-local' }) };
    mutable.agentDefinitionService = { getAgentDef: vi.fn().mockResolvedValue({ id: 'definition-1' }) };
    mutable.workspaceService = { getWorkspacesAsList: vi.fn().mockResolvedValue([]) };
    mutable.getAgentMetadata = vi.fn().mockResolvedValue({ id: 'conversation-1', agentDefId: 'definition-1', volatile: false });
    mutable.getAgentMessage = vi.fn().mockResolvedValue(undefined);
    mutable.getDurableAgentRuntime = vi.fn().mockResolvedValue({
      sendMessage,
      getRunStatus,
      subscribeToUpdates: vi.fn(() => vi.fn()),
    });
    mutable.updateAgentStatusBestEffort = vi.fn().mockResolvedValue(undefined);
    mutable.activeDurableRunIds = new Map();
    mutable.dataSource = { getRepository: vi.fn(() => ({ findOne: vi.fn().mockResolvedValue(null) })) };

    const request = {
      target: { kind: 'local' as const },
      provenance: {
        conversationId: 'conversation-1',
        definitionId: 'definition-1',
        requestId: 'scheduled:request',
        turnId: 'scheduled:turn',
      },
      message: 'wake',
    };
    await service.executeLocalAgentMessage(request);
    await service.executeLocalAgentMessage(request);

    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(sent[1]);
    expect(sent[0]).toEqual(expect.objectContaining({
      requestId: 'scheduled:request',
      turnId: 'scheduled:turn',
      userMessage: expect.not.objectContaining({ timestamp: expect.anything() }),
    }));
  });
});
