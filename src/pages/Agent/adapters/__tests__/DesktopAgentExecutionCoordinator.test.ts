import { AGENT_RUN_ERROR_MESSAGE_KEYS, createAgentRunError, extractAgentRunError, type SyncResult } from 'memeloop';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDesktopAgentExecutionCoordinator, type DesktopAgentExecutionCoordinatorServices, listDesktopExecutionModels } from '../DesktopAgentExecutionCoordinator';

const modelConfig = { ownerPeerId: 'peer-windows', providerId: 'work', modelId: 'fast', parameters: { temperature: 0.2 } };

describe('DesktopAgentExecutionCoordinator', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('queries a remote-only definition with the conversation scope and cancels its IPC operation', async () => {
    const network = window.service.deviceNetwork;
    const response = Promise.withResolvers<{ accounts: [] }>();
    const send = vi.mocked(network.sendRpc).mockReturnValueOnce(response.promise);
    const controller = new AbortController();
    const directory = listDesktopExecutionModels('peer-mwc', 'synced-chat', 'mwc-only', controller.signal);
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith('peer-mwc', 'memeloop.agent.listExecutionModels', {
        conversationId: 'synced-chat',
        definitionId: 'mwc-only',
      }, { operationId: expect.any(String) });
    });
    const operationId = send.mock.calls.at(-1)?.[3]?.operationId;
    controller.abort();
    expect(network.abortOperation).toHaveBeenCalledWith(operationId);
    response.resolve({ accounts: [] });
    await expect(directory).resolves.toEqual([]);
    expect(network.finishOperation).toHaveBeenCalledWith(operationId);
  });

  it('admits the next draft while polling and stops only the running turn', async () => {
    const services = createServices();
    let cancelled = false;
    services.agentInstance.executeAgentRunForRenderer = vi.fn(async request => ({
      kind: 'success' as const,
      value: handle(request.requestId, request.turnId, request.requestId),
    }));
    services.agentInstance.getAgentRunStatus = vi.fn(async runId =>
      runId === 'first'
        ? { ...runStatus(cancelled ? 'cancelled' : 'running', 'first', 't1', 'first'), progress: { phase: 'tool' as const, outputTokens: 12 } }
        : runStatus(cancelled ? 'completed' : 'queued', 'second', 't2', 'second')
    );
    services.agentInstance.cancelAgentRun = vi.fn(async () => {
      cancelled = true;
      return true;
    });
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', { createId: sequentialIds(), pollIntervalMs: 1, services });
    const target = { kind: 'local' } as const;
    const first = coordinator.execute({ target, provenance: provenanceOf('t1', 'first'), message: 'working', sendMode: 'supplement' }).catch(() => undefined);
    const second = coordinator.execute({ target, provenance: provenanceOf('t2', 'second'), message: 'later', sendMode: 'queue' });
    try {
      await vi.waitFor(() => {
        expect(services.agentInstance.getAgentRunStatus).toHaveBeenCalledWith('second');
      });
      expect(services.agentInstance.executeAgentRunForRenderer).toHaveBeenCalledWith(expect.objectContaining({ sendMode: 'queue' }));
      expect(coordinator.getRunProgress('conversation-1', target)).toMatchObject({ state: 'running', phase: 'tool', outputTokens: 12 });
      await coordinator.cancel({ target, provenance: provenanceOf('t1', 'first') });
      expect(services.agentInstance.cancelAgentRun).toHaveBeenCalledExactlyOnceWith('first');
      await expect(second).resolves.toMatchObject({ runId: 'second' });
      await first;
    } finally {
      cancelled = true;
      await coordinator.dispose();
    }
  });

  it.each(['local', 'remote'] as const)('continues the selected %s target without preparing or sending user text', async kind => {
    const services = createServices();
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', { createId: sequentialIds(), pollIntervalMs: 1, services });
    const result = await coordinator.continueConversation({
      target: kind === 'local' ? { kind: 'local' } : { kind: 'remote', peerId: 'peer-remote' },
      modelConfig,
      provenance: provenanceOf('turn-1', 'request-1'),
    });
    expect(result.runId).toBe(kind === 'local' ? 'run-1' : 'remote-run');
    expect(services.agentInstance.executeAgentRunForRenderer).not.toHaveBeenCalled();
    expect(services.agentInstance.prepareAgentDeviceRpcRunTurnForRenderer).not.toHaveBeenCalled();
    expect(services.agentInstance.retryConversationTurn).not.toHaveBeenCalled();
    if (kind === 'local') expect(services.agentInstance.continueAgentConversation).toHaveBeenCalledWith('conversation-1', 'request-1');
    else {
      expect(services.agentInstance.continueAgentConversation).not.toHaveBeenCalled();
      expect(services.deviceNetwork.sendRpc).toHaveBeenCalledWith('peer-remote', 'memeloop.agent.continueConversation', {
        conversationId: 'conversation-1',
        modelConfig,
        requestId: 'request-1',
      }, expect.anything());
    }
    await coordinator.dispose();
  });

  it('does not admit remote execution with incomplete conversation history', async () => {
    const services = createServices();
    services.deviceNetwork.syncWithDevice = vi.fn().mockResolvedValue(
      {
        ok: true,
        peerId: 'peer-remote',
        complete: false,
        syncedAt: 1,
        progress: { passes: 8, elapsedMs: 1, peers: 1, frontierPages: 1, pages: 64, events: 128, bytes: 1024 },
        continuation: { reason: 'pass-limit', resumeFrom: 'durable-frontier' },
      } satisfies SyncResult,
    );
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
    });
    await expect(coordinator.execute({
      target: { kind: 'remote', peerId: 'peer-remote' },
      provenance: provenanceOf('turn-remote', 'request-remote'),
      message: 'hello',
    })).rejects.toMatchObject({ code: 'SYNC_FAILED', retryable: true });
    expect(services.deviceNetwork.sendRpc).not.toHaveBeenCalled();
    await coordinator.dispose();
  });

  it('cancels a run accepted after a target switch while admission is pending', async () => {
    const services = createServices();
    let accept!: () => void;
    services.agentInstance.executeAgentRunForRenderer = vi.fn<typeof services.agentInstance.executeAgentRunForRenderer>(request =>
      new Promise(resolve => {
        accept = () => {
          resolve({ kind: 'success', value: handle('run-late', request.turnId, request.requestId) });
        };
      })
    );
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
    });
    const running = coordinator.execute({
      target: { kind: 'local' },
      provenance: provenanceOf('turn-late', 'request-late'),
      message: 'hello',
    }).catch((error: unknown) => error);
    await vi.waitFor(() => {
      expect(accept).toBeTypeOf('function');
    });
    coordinator.switchTarget('conversation-1', { kind: 'remote', peerId: 'peer-remote' });
    accept();
    await running;
    expect(services.agentInstance.cancelAgentRun).toHaveBeenCalledWith('run-late');
    await coordinator.dispose();
  });

  it.each(['switch', 'local', 'remote'] as const)('does not dispatch after cancellation during preparation (%s)', async kind => {
    const services = createServices();
    const prepare = services.agentInstance.prepareAgentDeviceRpcRunTurnForRenderer;
    let finishPreparation!: () => void;
    services.agentInstance.prepareAgentDeviceRpcRunTurnForRenderer = vi.fn<typeof services.agentInstance.prepareAgentDeviceRpcRunTurnForRenderer>(request =>
      new Promise(resolve => {
        finishPreparation = () => {
          void prepare(request).then(resolve);
        };
      })
    );
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
    });
    const target = kind === 'remote' ? { kind: 'remote' as const, peerId: 'peer-remote' } : { kind: 'local' as const };
    const provenance = provenanceOf('turn-late', 'request-late');
    const running = coordinator.execute({ target, provenance, message: 'hello' });
    await vi.waitFor(() => {
      expect(finishPreparation).toBeTypeOf('function');
    });
    if (kind === 'switch') coordinator.switchTarget('conversation-1', { kind: 'remote', peerId: 'peer-remote' });
    else await coordinator.cancel({ target, provenance });
    finishPreparation();
    await expect(running).rejects.toMatchObject({ code: kind === 'switch' ? 'STALE_OPERATION' : 'CANCELLED' });
    expect(services.agentInstance.executeAgentRunForRenderer).not.toHaveBeenCalled();
    expect(services.deviceNetwork.sendRpc).not.toHaveBeenCalled();
    await coordinator.dispose();
  });

  it('cancels a late remote admission by run ID without acknowledging the draft', async () => {
    const services = createServices();
    const send = services.deviceNetwork.sendRpc;
    const admission = Promise.withResolvers<undefined>();
    const submitted = Promise.withResolvers<undefined>();
    services.deviceNetwork.sendRpc = vi.fn(async (...args: Parameters<typeof send>) => {
      if (args[1] === 'memeloop.agent.runTurn') {
        submitted.resolve(undefined);
        await admission.promise;
      }
      return send(...args);
    });
    const onRunAccepted = vi.fn();
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', { createId: sequentialIds(), services, onRunAccepted });
    const target = { kind: 'remote', peerId: 'peer-remote' } as const;
    const provenance = provenanceOf('turn-late', 'request-late');
    const running = coordinator.execute({ target, provenance, message: 'hello' });
    await submitted.promise;
    await coordinator.cancel({ target, provenance });
    admission.resolve(undefined);
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(onRunAccepted).not.toHaveBeenCalled();
    expect(services.deviceNetwork.sendRpc).toHaveBeenCalledWith('peer-remote', 'memeloop.agent.runTurn', expect.any(Object), undefined);
    expect(services.deviceNetwork.sendRpc).toHaveBeenCalledWith('peer-remote', 'memeloop.agent.cancel', expect.objectContaining({ runId: 'remote-run' }), expect.any(Object));
    await coordinator.dispose();
  });

  it('submits an exact local durable run and remains running until its terminal record', async () => {
    const services = createServices();
    const onRunAccepted = vi.fn(async () => undefined);
    services.agentInstance.getAgentRunStatus = vi.fn()
      .mockResolvedValueOnce(runStatus('running'))
      .mockResolvedValueOnce(runStatus('completed'));
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
      onRunAccepted,
    });
    const snapshots: string[] = [];
    coordinator.subscribe(snapshot => snapshots.push(snapshot.status));
    const provenance = provenanceOf('turn-1', 'request-1');

    await expect(coordinator.execute({
      target: { kind: 'local' },
      provenance,
      message: 'hello',
    })).resolves.toEqual({ runId: 'run-1', synchronization: 'not-required' });

    expect(services.agentInstance.prepareAgentDeviceRpcRunTurnForRenderer).toHaveBeenCalledWith({
      target: { kind: 'local' },
      provenance,
      message: 'hello',
    });
    expect(services.agentInstance.executeAgentRunForRenderer).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      definitionId: 'definition-1',
      message: 'rendered:hello',
      requestId: 'request-1',
      turnId: 'turn-1',
      userMessage: { content: 'rendered:hello' },
    });
    expect(services.agentInstance.getAgentRunStatus).toHaveBeenCalledTimes(2);
    expect(onRunAccepted).toHaveBeenCalledWith(provenance, expect.objectContaining({ runId: 'run-1' }));
    expect(onRunAccepted.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(services.agentInstance.getAgentRunStatus).mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
    expect(snapshots).toEqual(['queued', 'running', 'succeeded']);
    await coordinator.dispose();
  });

  it('preserves the structured failure from an accepted durable run', async () => {
    const services = createServices();
    const runError = createAgentRunError({
      code: 'PROVIDER_AUTH_MISSING',
      messageKey: AGENT_RUN_ERROR_MESSAGE_KEYS.PROVIDER_AUTH_MISSING,
      retryable: false,
      providerId: 'test-provider',
      modelId: 'model-1',
      localizedParams: { providerId: 'test-provider', modelId: 'model-1', settingField: 'apiKey' },
      settingTarget: { kind: 'provider', providerId: 'test-provider', field: 'apiKey' },
    });
    services.agentInstance.getAgentRunStatus = vi.fn().mockResolvedValue({
      ...runStatus('failed'),
      error: runError,
    });
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
    });

    let received: unknown;
    try {
      await coordinator.execute({
        target: { kind: 'local' },
        provenance: provenanceOf('turn-1', 'request-1'),
        message: 'hello',
      });
    } catch (error) {
      received = error;
    }

    expect(extractAgentRunError(received)).toEqual(runError);
    expect(extractAgentRunError(JSON.parse(JSON.stringify(received)))).toEqual(runError);
    expect(coordinator.getSnapshot('conversation-1').error).toBe(received);
    await coordinator.dispose();
  });

  it('maps a structured no-model rejection after a clone-safe service boundary', async () => {
    const services = createServices();
    const runError = createAgentRunError({
      code: 'PROVIDER_CONFIGURATION_MISSING',
      messageKey: AGENT_RUN_ERROR_MESSAGE_KEYS.PROVIDER_CONFIGURATION_MISSING,
      retryable: false,
      localizedParams: { settingField: 'model' },
      settingTarget: { kind: 'runtime', section: 'agent' },
    });
    const serviceError = new Error(runError.code);
    Object.defineProperty(serviceError, 'agentRunError', { value: structuredClone(runError) });
    services.agentInstance.executeAgentRunForRenderer = vi.fn().mockResolvedValue({ kind: 'agent-run-error', error: runError });
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
    });

    let received: unknown;
    try {
      await coordinator.execute({
        target: { kind: 'local' },
        provenance: provenanceOf('turn-1', 'request-1'),
        message: 'hello',
      });
    } catch (error) {
      received = error;
    }

    expect(extractAgentRunError(received)).toEqual(runError);
    expect(services.agentInstance.getAgentRunStatus).not.toHaveBeenCalled();
    await coordinator.dispose();
  });

  it.each([true, false])('reads progress on the existing remote poll and supports legacy peers (legacy: %s)', async legacy => {
    const services = createServices();
    const send = services.deviceNetwork.sendRpc;
    const reads: unknown[] = [];
    const done = Promise.withResolvers<undefined>();
    services.deviceNetwork.sendRpc = vi.fn(async (peerId, method, parameters, options) => {
      if (method !== 'memeloop.agent.getRunStatus') return send(peerId, method, parameters, options);
      reads.push(parameters);
      if (legacy && Object.hasOwn(parameters as object, 'includeProgress')) throw new Error('Invalid Agent device RPC request.includeProgress');
      if (reads.length === (legacy ? 2 : 1)) {
        const status = runStatus('running', 'remote-run', 'turn-1', 'request-1');
        return { status: legacy ? status : { ...status, progress: { phase: 'generating' } } };
      }
      await done.promise;
      return send(peerId, method, parameters, options);
    });
    const target = { kind: 'remote', peerId: 'peer-remote' } as const;
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', { createId: sequentialIds(), pollIntervalMs: 1, services });
    const completion = coordinator.execute({ target, provenance: provenanceOf('turn-1', 'request-1'), message: 'hello' });
    try {
      await vi.waitFor(() => {
        expect(reads).toHaveLength(legacy ? 3 : 2);
      });
      expect(reads[0]).toEqual({ runId: 'remote-run', includeProgress: true });
      expect(reads.at(-1)).toEqual(legacy ? { runId: 'remote-run' } : reads[0]);
      const run = coordinator.getRunProgress('conversation-1', target);
      expect(run?.state).toBe('running');
      expect(run?.phase).toBe(legacy ? undefined : 'generating');
      expect(run?.outputTokens).toBeUndefined();
      expect(coordinator.getRunProgress('conversation-1', { kind: 'local' })).toBeUndefined();
    } finally {
      done.resolve(undefined);
      await completion;
      await coordinator.dispose();
    }
    expect(coordinator.getRunProgress('conversation-1', target)).toBeUndefined();
  });

  it('synchronizes the original conversation before runTurn and fetches its terminal results', async () => {
    const services = createServices();
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
    });

    await expect(coordinator.execute({
      target: { kind: 'remote', peerId: 'peer-remote' },
      provenance: provenanceOf('turn-remote', 'request-remote'),
      message: 'remote hello',
      sendMode: 'compactFirst',
      wikiTiddlers: [{ workspaceName: 'Wiki', tiddlerTitle: 'Entry' }],
    })).resolves.toEqual({ runId: 'remote-run', synchronization: 'synchronized' });

    const calls = vi.mocked(services.deviceNetwork.sendRpc).mock.calls;
    expect(calls.map(call => call[1])).toEqual([
      'memeloop.agent.runTurn',
      'memeloop.agent.getRunStatus',
    ]);
    expect(calls[0]?.[2]).toEqual({
      conversationId: 'conversation-1',
      definitionId: 'definition-1',
      message: 'rendered:remote hello',
      sendMode: 'compactFirst',
      requestId: 'request-remote',
      turnId: 'turn-remote',
      userMessage: { content: 'rendered:remote hello' },
    });
    expect(services.deviceNetwork.syncWithDevice).toHaveBeenCalledWith('peer-remote', {
      conversationIds: ['conversation-1'],
      operationId: expect.any(String),
    });
    const syncOrder = vi.mocked(services.deviceNetwork.syncWithDevice).mock.invocationCallOrder;
    const rpcOrder = vi.mocked(services.deviceNetwork.sendRpc).mock.invocationCallOrder;
    expect(syncOrder).toHaveLength(2);
    expect(syncOrder[0]).toBeLessThan(rpcOrder[0]);
    expect(syncOrder[1]).toBeGreaterThan(rpcOrder[1]);
    expect(services.deviceNetwork.finishOperation).toHaveBeenCalledTimes(3);
    await coordinator.dispose();
  });

  it('streams one source through local staging and remote upload before referencing it in runTurn', async () => {
    const services = createServices();
    const bytes = new TextEncoder().encode('hello attachment');
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
    });
    const readChunk = vi.fn(async (offset: number, maxBytes: number) => offset >= bytes.byteLength ? null : bytes.slice(offset, Math.min(bytes.byteLength, offset + maxBytes)));

    await coordinator.execute({
      target: { kind: 'remote', peerId: 'peer-remote' },
      provenance: provenanceOf('turn-file', 'request-file'),
      message: 'inspect',
      attachment: {
        kind: 'source',
        filename: 'note.txt',
        mimeType: 'text/plain',
        totalBytes: bytes.byteLength,
        readChunk,
      },
    });

    expect(readChunk).toHaveBeenCalled();
    expect(services.agentInstance.beginAgentAttachmentUpload).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      filename: 'note.txt',
      mimeType: 'text/plain',
      totalBytes: bytes.byteLength,
    });
    expect(services.agentInstance.readAgentAttachmentChunk).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'conversation-1',
      reference: attachmentReference(),
    }));
    const rpcMethods = vi.mocked(services.deviceNetwork.sendRpc).mock.calls.map(call => call[1]);
    expect(rpcMethods).toEqual([
      'memeloop.chat.beginAttachmentUpload',
      'memeloop.chat.uploadAttachmentChunk',
      'memeloop.chat.commitAttachmentUpload',
      'memeloop.agent.runTurn',
      'memeloop.agent.getRunStatus',
    ]);
    expect(services.agentInstance.prepareAgentDeviceRpcRunTurnForRenderer).toHaveBeenCalledWith(expect.objectContaining({
      target: { kind: 'remote', peerId: 'peer-remote' },
      attachment: { kind: 'committed', reference: attachmentReference() },
    }));
    expect(services.agentInstance.abortAgentAttachmentUpload).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      uploadId: 'local-upload',
    });
    await coordinator.dispose();
  });

  it('aborts the accepted run and ignores its late completion after switching targets', async () => {
    const services = createServices();
    let resolveStatus!: (status: unknown) => void;
    services.agentInstance.getAgentRunStatus = vi.fn(() =>
      new Promise(resolve => {
        resolveStatus = resolve;
      })
    ) as never;
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
    });
    const execution = coordinator.execute({
      target: { kind: 'local' },
      provenance: provenanceOf('turn-switch', 'request-switch'),
      message: 'long run',
    });
    await vi.waitFor(() => {
      expect(services.agentInstance.getAgentRunStatus).toHaveBeenCalledOnce();
    });

    coordinator.switchTarget('conversation-1', { kind: 'remote', peerId: 'peer-next' });
    expect(services.agentInstance.cancelAgentRun).toHaveBeenCalledWith('run-1');
    resolveStatus(runStatus('completed'));
    await expect(execution).rejects.toEqual(expect.objectContaining({ code: 'STALE_OPERATION' }));
    expect(coordinator.getSnapshot('conversation-1')).toEqual(expect.objectContaining({
      status: 'idle',
      target: { kind: 'remote', peerId: 'peer-next' },
    }));
    await coordinator.dispose();
  });

  it('uploads attachments restored during branch preparation before remote admission', async () => {
    const services = createServices();
    const prepare = services.agentInstance.prepareAgentDeviceRpcRunTurnForRenderer;
    services.agentInstance.prepareAgentDeviceRpcRunTurnForRenderer = vi.fn(async request => {
      const result = await prepare(request);
      if (result.kind !== 'success') return result;
      return {
        ...result,
        value: {
          ...result.value,
          userMessage: {
            ...result.value.userMessage,
            attachments: [attachmentReference()],
          },
        },
      };
    });
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
    });
    await coordinator.execute({
      target: { kind: 'remote', peerId: 'peer-remote' },
      provenance: provenanceOf('edited-root', 'edited-request'),
      message: 'edited prompt',
    });
    const calls = vi.mocked(services.deviceNetwork.sendRpc).mock.calls;
    expect(calls.map(call => call[1])).toEqual([
      'memeloop.chat.beginAttachmentUpload',
      'memeloop.chat.uploadAttachmentChunk',
      'memeloop.chat.commitAttachmentUpload',
      'memeloop.agent.runTurn',
      'memeloop.agent.getRunStatus',
    ]);
    expect(calls[3][2]).toMatchObject({ userMessage: { attachments: [attachmentReference()] } });
    expect(services.agentInstance.beginAgentAttachmentUpload).not.toHaveBeenCalled();
    await coordinator.dispose();
  });

  it('cancels the tracked local run by runId and waits for its durable terminal state', async () => {
    const services = createServices();
    let resolveExecutionStatus!: (status: unknown) => void;
    services.agentInstance.getAgentRunStatus = vi.fn()
      .mockImplementationOnce(() =>
        new Promise(resolve => {
          resolveExecutionStatus = resolve;
        })
      )
      .mockResolvedValueOnce(runStatus('cancelled', 'run-1', 'turn-cancel', 'request-cancel'));
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
    });
    const provenance = provenanceOf('turn-cancel', 'request-cancel');
    const execution = coordinator.execute({ target: { kind: 'local' }, provenance, message: 'cancel me' });
    await vi.waitFor(() => {
      expect(services.agentInstance.getAgentRunStatus).toHaveBeenCalledOnce();
    });

    await coordinator.cancel({ target: { kind: 'local' }, provenance });
    expect(services.agentInstance.cancelAgentRun).toHaveBeenCalledWith('run-1');
    // Concurrent execution keeps pollers alive until each sees its own terminal state.
    resolveExecutionStatus(runStatus('cancelled', 'run-1', 'turn-cancel', 'request-cancel'));
    await expect(execution).rejects.toEqual(expect.objectContaining({ code: 'CANCELLED' }));
    expect(coordinator.getSnapshot('conversation-1')).toEqual(expect.objectContaining({ status: 'cancelled' }));
    await coordinator.dispose();
  });

  it('routes retry and delete through exact remote identities and treats sync failure as degraded', async () => {
    const services = createServices();
    const sync = services.deviceNetwork.syncWithDevice;
    const forwardSync = (...args: Parameters<typeof sync>) => sync(...args);
    services.deviceNetwork.syncWithDevice = vi.fn(forwardSync).mockImplementationOnce(forwardSync).mockRejectedValueOnce(new Error('offline'));
    const coordinator = createDesktopAgentExecutionCoordinator('peer-local', {
      createId: sequentialIds(),
      pollIntervalMs: 1,
      services,
    });
    await expect(coordinator.retry({
      target: { kind: 'remote', peerId: 'peer-remote' },
      modelConfig,
      provenance: provenanceOf('replacement-turn', 'retry-request'),
      sourceTurnId: 'source-turn',
    })).resolves.toEqual({ runId: 'remote-run', synchronization: 'degraded' });
    expect(coordinator.getSnapshot('conversation-1')).toEqual(expect.objectContaining({
      status: 'degraded',
      synchronization: 'degraded',
      error: expect.objectContaining({ code: 'SYNC_FAILED' }),
    }));
    await coordinator.delete({
      target: { kind: 'remote', peerId: 'peer-remote' },
      provenance: provenanceOf('source-turn', 'delete-request'),
    });
    const calls = vi.mocked(services.deviceNetwork.sendRpc).mock.calls;
    expect(calls.find(call => call[1] === 'memeloop.chat.retryTurn')?.[2]).toEqual({
      conversationId: 'conversation-1',
      modelConfig,
      definitionId: 'definition-1',
      newTurnId: 'replacement-turn',
      requestId: 'retry-request',
      turnId: 'source-turn',
    });
    expect(calls.find(call => call[1] === 'memeloop.chat.deleteTurn')?.[2]).toEqual({
      conversationId: 'conversation-1',
      requestId: 'delete-request',
      turnId: 'source-turn',
    });
    await coordinator.dispose();
  });
});

function createServices(): DesktopAgentExecutionCoordinatorServices {
  const reference = attachmentReference();
  let remoteTurnId = 'turn-remote';
  let remoteRequestId = 'request-remote';
  const sendRpc = vi.fn(async (_peerId: string, method: string, parameters: unknown) => {
    const request = parameters as Record<string, unknown>;
    switch (method) {
      case 'memeloop.chat.beginAttachmentUpload':
        return {
          ok: true,
          requestId: request.requestId,
          conversationId: request.conversationId,
          uploadId: 'remote-upload',
          totalBytes: request.totalBytes,
          maxChunkBytes: 256 * 1024,
        };
      case 'memeloop.chat.uploadAttachmentChunk':
        return {
          ok: true,
          requestId: request.requestId,
          conversationId: request.conversationId,
          uploadId: request.uploadId,
          offset: request.offset,
          byteLength: request.byteLength,
        };
      case 'memeloop.chat.commitAttachmentUpload':
        return {
          ok: true,
          requestId: request.requestId,
          conversationId: request.conversationId,
          uploadId: request.uploadId,
          attachment: reference,
        };
      case 'memeloop.agent.continueConversation':
        remoteTurnId = 'turn-1';
        remoteRequestId = String(request.requestId);
        return { ok: true, runId: 'remote-run', requestId: request.requestId, turnId: remoteTurnId, conversationId: request.conversationId, state: 'accepted' };
      case 'memeloop.agent.runTurn':
      case 'memeloop.chat.retryTurn':
        remoteTurnId = String(method === 'memeloop.chat.retryTurn' ? request.newTurnId : request.turnId);
        remoteRequestId = String(request.requestId);
        return {
          ok: true,
          runId: 'remote-run',
          requestId: request.requestId,
          turnId: method === 'memeloop.chat.retryTurn' ? request.newTurnId : request.turnId,
          conversationId: request.conversationId,
          state: 'accepted',
          ...(method === 'memeloop.chat.retryTurn'
            ? retryEvents({
              conversationId: request.conversationId,
              newTurnId: request.newTurnId,
              requestId: request.requestId,
              turnId: request.turnId,
            })
            : {}),
        };
      case 'memeloop.agent.getRunStatus':
        return { status: runStatus('completed', 'remote-run', remoteTurnId, remoteRequestId) };
      case 'memeloop.chat.deleteTurn':
        return {
          ok: true,
          conversationId: request.conversationId,
          turnId: request.turnId,
          requestId: request.requestId,
          tombstone: tombstone({
            conversationId: request.conversationId,
            requestId: request.requestId,
            turnId: request.turnId,
          }),
        };
      case 'memeloop.agent.cancel':
        return { ok: true, status: runStatus('cancelled', String(request.runId)) };
      default:
        throw new Error(`unexpected RPC ${method}`);
    }
  });
  return {
    agentInstance: {
      abortAgentAttachmentUpload: vi.fn().mockResolvedValue(undefined),
      beginAgentAttachmentUpload: vi.fn().mockResolvedValue({ uploadId: 'local-upload' }),
      cancelAgentRun: vi.fn().mockResolvedValue(true),
      commitAgentAttachmentUpload: vi.fn().mockResolvedValue({ kind: 'committed', reference }),
      continueAgentConversation: vi.fn(async (_conversationId, requestId) => handle('run-1', 'turn-1', requestId)),
      deleteConversationTurn: vi.fn().mockResolvedValue({ ok: true }),
      executeAgentRunForRenderer: vi.fn(async request => ({ kind: 'success' as const, value: handle('run-1', request.turnId, request.requestId) })),
      getAgentRunStatus: vi.fn().mockResolvedValue(runStatus('completed')),
      prepareAgentDeviceRpcRunTurnForRenderer: vi.fn(async request => ({
        kind: 'success' as const,
        value: {
          conversationId: request.provenance.conversationId,
          definitionId: request.provenance.definitionId,
          message: `rendered:${request.message}`,
          ...(request.sendMode && { sendMode: request.sendMode }),
          requestId: request.provenance.requestId,
          turnId: request.provenance.turnId,
          userMessage: {
            content: `rendered:${request.message}`,
            ...(request.attachment === undefined ? {} : { attachments: [request.attachment.reference] }),
          },
        },
      })),
      readAgentAttachmentChunk: vi.fn().mockResolvedValue(new TextEncoder().encode('hello attachment')),
      retryConversationTurn: vi.fn(async request => ({
        ok: true as const,
        ...handle('run-retry', request.newTurnId, request.requestId),
        ...retryEvents(request),
      })),
      writeAgentAttachmentChunk: vi.fn(async (input: { offset: number; data: Uint8Array }) => ({ nextOffset: input.offset + input.data.byteLength })),
    },
    deviceNetwork: {
      abortOperation: vi.fn().mockResolvedValue(undefined),
      finishOperation: vi.fn().mockResolvedValue(undefined),
      sendRpc,
      syncWithDevice: vi.fn().mockResolvedValue(
        {
          ok: true,
          peerId: 'peer-remote',
          complete: true,
          syncedAt: 1,
          progress: { passes: 1, elapsedMs: 1, peers: 1, frontierPages: 1, pages: 1, events: 1, bytes: 128 },
        } satisfies SyncResult,
      ),
    },
    logWarning: vi.fn(),
  };
}

function attachmentReference() {
  return {
    contentHash: `sha256:${'a'.repeat(64)}`,
    filename: 'note.txt',
    mimeType: 'text/plain',
    size: new TextEncoder().encode('hello attachment').byteLength,
  };
}

function handle(runId = 'run-1', turnId = 'turn-1', requestId = 'request-1') {
  return {
    runId,
    conversationId: 'conversation-1',
    turnId,
    requestId,
    state: 'accepted' as const,
  };
}

function runStatus(
  state: 'accepted' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled',
  runId = 'run-1',
  turnId = 'turn-1',
  requestId = 'request-1',
) {
  return {
    runId,
    conversationId: 'conversation-1',
    definitionId: 'definition-1',
    turnId,
    requestPeerId: 'peer-caller',
    requestId,
    payloadDigest: 'payload-digest',
    state,
    acceptedAt: 1,
    updatedAt: 2,
    ...(state === 'completed' || state === 'failed' || state === 'cancelled' ? { finishedAt: 2 } : {}),
  };
}

function provenanceOf(turnId: string, requestId: string) {
  return {
    conversationId: 'conversation-1',
    definitionId: 'definition-1',
    turnId,
    requestId,
  };
}

function sequentialIds() {
  let id = 0;
  return () => `desktop-operation-${++id}`;
}

function tombstone(request: { conversationId: unknown; requestId: unknown; turnId: unknown }) {
  return {
    eventId: `delete:${String(request.requestId)}`,
    conversationId: String(request.conversationId),
    originNodeId: 'peer-remote',
    originSequence: 1,
    lamportClock: 1,
    timestamp: 1,
    kind: 'tombstone' as const,
    targetTurnId: String(request.turnId),
    reason: 'user-delete' as const,
  };
}

function retryEvents(request: {
  conversationId: unknown;
  newTurnId: unknown;
  requestId: unknown;
  turnId: unknown;
}) {
  return {
    tombstone: tombstone(request),
    userEvent: {
      eventId: String(request.newTurnId),
      conversationId: String(request.conversationId),
      originNodeId: 'peer-remote',
      originSequence: 2,
      lamportClock: 2,
      timestamp: 2,
      kind: 'message' as const,
      message: {
        messageId: String(request.newTurnId),
        turnId: String(request.newTurnId),
        role: 'user' as const,
        content: 'retry',
        parts: [{ type: 'text' as const, text: 'retry' }],
      },
    },
  };
}
