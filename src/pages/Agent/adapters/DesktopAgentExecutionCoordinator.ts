import { AGENT_RUN_POLL_INTERVAL_MS } from '@/constants/agent';
import type {
  AgentAttachmentInput,
  AgentCommittedAttachment,
  AgentDeviceRpcClient,
  AgentDeviceRpcRunStatus,
  AgentRunError,
  AttachmentReference,
  MemeLoopRunHandle,
  MemeLoopRunStatus,
  RemoteAgentCancelRequest,
  RemoteAgentContinueRequest,
  RemoteAgentDeleteRequest,
  RemoteAgentExecuteRequest,
  RemoteAgentExecutionCallOptions,
  RemoteAgentExecutionCoordinatorOptions,
  RemoteAgentExecutionProvenance,
  RemoteAgentExecutionResult,
  RemoteAgentExecutionTarget,
  RemoteAgentRetryRequest,
} from 'memeloop';
import {
  AGENT_DEVICE_RPC_METHODS,
  AgentRunFailure,
  ATTACHMENT_UPLOAD_LIMITS,
  buildAttachmentUploadChunkRequest,
  createAgentDeviceRpcClient,
  extractAgentRunError,
  RemoteAgentExecutionCoordinator,
  RemoteAgentExecutionError,
} from 'memeloop';

import { DESKTOP_ATTACHMENT_UPLOAD_LIMITS } from '@/constants/agentAttachments';
import type { IAgentInstanceService } from '@/services/agentInstance/interface';
import type { IDeviceNetworkService } from '@/services/deviceNetwork/interface';

import { createSecureBrowserUuid } from './createSecureBrowserUuid';

type DesktopAgentInstanceExecutionPort = Pick<
  IAgentInstanceService,
  | 'abortAgentAttachmentUpload'
  | 'beginAgentAttachmentUpload'
  | 'cancelAgentRun'
  | 'commitAgentAttachmentUpload'
  | 'continueAgentConversation'
  | 'deleteConversationTurn'
  | 'executeAgentRunForRenderer'
  | 'getAgentRunStatus'
  | 'prepareAgentDeviceRpcRunTurnForRenderer'
  | 'readAgentAttachmentChunk'
  | 'retryConversationTurn'
  | 'writeAgentAttachmentChunk'
>;

type DesktopDeviceNetworkExecutionPort =
  & Pick<
    IDeviceNetworkService,
    'abortOperation' | 'finishOperation' | 'syncWithDevice'
  >
  & {
    sendRpc(...arguments_: Parameters<IDeviceNetworkService['sendRpc']>): Promise<unknown>;
  };

export interface DesktopAgentExecutionCoordinatorServices {
  agentInstance: DesktopAgentInstanceExecutionPort;
  deviceNetwork: DesktopDeviceNetworkExecutionPort;
  logWarning(message: string, metadata: Record<string, unknown>): void;
}

export interface DesktopAgentExecutionCoordinatorFactoryOptions {
  createId?: () => string;
  /** Host checkpoint invoked immediately after the exact durable run is accepted. */
  onRunAccepted?: (provenance: RemoteAgentExecutionProvenance, handle: MemeLoopRunHandle) => void | Promise<void>;
  pollIntervalMs?: number;
  services?: DesktopAgentExecutionCoordinatorServices;
}

interface PreparedAttachment {
  attachment: AgentCommittedAttachment;
  scope?: Parameters<IAgentInstanceService['abortAgentAttachmentUpload']>[0];
}

interface ActiveRun {
  conversationId: string;
  runId: string;
  target: RemoteAgentExecutionTarget;
  state: MemeLoopRunStatus['state'];
  startedAt: number;
  progress?: { phase: 'waiting' | 'generating' | 'tool'; outputTokens?: number };
}

// The local IPC and installed Core may predate the optional wire projection.
// Only copy the fields the renderer can display, never the provider payload.
function readProgress(status: MemeLoopRunStatus): ActiveRun['progress'] {
  if (status.state !== 'running' || !('progress' in status)) return;
  const value = status.progress;
  if (!value || typeof value !== 'object' || !('phase' in value)) return;
  const { phase } = value;
  if (phase !== 'waiting' && phase !== 'generating' && phase !== 'tool') return;
  const count = 'outputTokens' in value ? value.outputTokens : undefined;
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? { phase, outputTokens: count } : { phase };
}

function remoteRunReader(client: AgentDeviceRpcClient, runId: string, signal: AbortSignal) {
  // Old peers reject unknown request keys. Probe only on the first read,
  // then use the legacy request for the rest of this run if necessary.
  const request = { runId, includeProgress: true as const };
  let mode: 'probe' | 'progress' | 'legacy' = 'probe';
  return async () => {
    if (mode !== 'legacy') {
      try {
        const response = await client.getRunStatus(request);
        mode = 'progress';
        return response.status ?? undefined;
      } catch (error) {
        if (mode !== 'probe' || signal.aborted || (error instanceof Error && error.message.includes('Invalid Agent device RPC response'))) throw error;
        mode = 'legacy';
      }
    }
    return (await client.getRunStatus({ runId })).status ?? undefined;
  };
}

// Concurrent sends are admitted independently. Never let a later queued
// draft replace the run addressed by the conversation's stop button.
function currentRun(activeRuns: Map<string, ActiveRun>, conversationId: string, target: RemoteAgentExecutionTarget) {
  const candidates = [...activeRuns.values()].filter(run => run.conversationId === conversationId && targetsEqual(run.target, target));
  return candidates.find(run => run.state === 'running') ?? candidates[0];
}

/** Wrap a browser File without materializing it in renderer memory. */
export function createDesktopFileAttachmentSource(file: File): AgentAttachmentInput {
  return {
    kind: 'source',
    filename: file.name,
    mimeType: file.type || 'application/octet-stream',
    totalBytes: file.size,
    async readChunk(offset, maxBytes, options) {
      options?.signal?.throwIfAborted();
      if (offset >= file.size) return null;
      const end = Math.min(file.size, offset + maxBytes);
      const data = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      options?.signal?.throwIfAborted();
      return data;
    },
  };
}

/** Connect renderer IPC services to MemeLoop's shared execution coordinator. */
export function createDesktopAgentExecutionCoordinator(
  localPeerId: string,
  options: DesktopAgentExecutionCoordinatorFactoryOptions = {},
) {
  const services = options.services ?? browserServices();
  const createId = options.createId ?? createSecureBrowserUuid;
  const pollIntervalMs = options.pollIntervalMs ?? AGENT_RUN_POLL_INTERVAL_MS;
  const activeRuns = new Map<string, ActiveRun>();

  const remoteClient = (peerId: string, operationId: string): AgentDeviceRpcClient =>
    createAgentDeviceRpcClient({
      peerId,
      createRequestId: createId,
      // Once submitted, keep the admission reply so a late handle can be cancelled by runId.
      sendRpc: (targetPeerId, method, parameters) =>
        services.deviceNetwork.sendRpc(targetPeerId, method, parameters, method === AGENT_DEVICE_RPC_METHODS.runTurn ? undefined : { operationId }),
    });

  const runLocal = async (
    request: RemoteAgentExecuteRequest,
    callOptions: RemoteAgentExecutionCallOptions,
  ): Promise<RemoteAgentExecutionResult> => {
    const preparedAttachment = await prepareLocalAttachment(request.attachment, request.provenance.conversationId, callOptions.signal, services);
    try {
      const runTurnRequest = unwrapRendererAgentRunResult(
        await services.agentInstance.prepareAgentDeviceRpcRunTurnForRenderer({
          ...request,
          ...(preparedAttachment === undefined ? {} : { attachment: preparedAttachment.attachment }),
        }),
      );
      callOptions.signal.throwIfAborted();
      const handle = unwrapRendererAgentRunResult(await services.agentInstance.executeAgentRunForRenderer(runTurnRequest));
      assertRunHandleCorrelation(handle, request.provenance);
      await waitForAcceptedRun({
        activeRuns,
        conversationId: request.provenance.conversationId,
        handle,
        onAccepted: () => {
          callOptions.onRunAccepted?.();
          return notifyRunAccepted(options, request.provenance, handle, services);
        },
        load: () => services.agentInstance.getAgentRunStatus(handle.runId),
        pollIntervalMs,
        signal: callOptions.signal,
        target: request.target,
        cancelOnAbort: () => services.agentInstance.cancelAgentRun(handle.runId).then(() => undefined),
      });
      return { runId: handle.runId };
    } catch (error) {
      services.logWarning('Local agent execution port failed', {
        conversationId: request.provenance.conversationId,
        requestId: request.provenance.requestId,
        error,
      });
      const runError = extractAgentRunError(error);
      if (runError) throw createRemoteExecutionFailure('PORT_FAILURE', runError.retryable, runError);
      throw error;
    } finally {
      await releaseAttachmentUpload(preparedAttachment, services);
    }
  };

  const runRemote = async (
    request: RemoteAgentExecuteRequest,
    callOptions: RemoteAgentExecutionCallOptions,
  ): Promise<RemoteAgentExecutionResult> => {
    if (request.target.kind !== 'remote') throw new RemoteAgentExecutionError('INVALID_TARGET', false);
    const target = request.target;
    const preparedAttachment = await prepareLocalAttachment(request.attachment, request.provenance.conversationId, callOptions.signal, services);
    try {
      return await withRemoteOperation(services, createId, callOptions.signal, async operationId => {
        const client = remoteClient(target.peerId, operationId);
        const runTurnRequest = unwrapRendererAgentRunResult(
          await services.agentInstance.prepareAgentDeviceRpcRunTurnForRenderer({
            ...request,
            ...(preparedAttachment === undefined ? {} : { attachment: preparedAttachment.attachment }),
          }),
        );
        // Preparation also restores attachments retained by an edited branch.
        // Authorize every final reference in the target conversation before admission.
        for (const reference of runTurnRequest.userMessage?.attachments ?? []) {
          await uploadAttachmentToRemote(client, reference, request.provenance.conversationId, services, createId, callOptions.signal);
        }
        callOptions.signal.throwIfAborted();
        const handle = await client.runTurn(runTurnRequest);
        assertRunHandleCorrelation(handle, request.provenance);
        await waitForAcceptedRun({
          activeRuns,
          conversationId: request.provenance.conversationId,
          handle,
          onAccepted: () => {
            callOptions.onRunAccepted?.();
            return notifyRunAccepted(options, request.provenance, handle, services);
          },
          load: remoteRunReader(client, handle.runId, callOptions.signal),
          pollIntervalMs,
          signal: callOptions.signal,
          target,
          cancelOnAbort: () => cancelRemoteRunBestEffort(target.peerId, handle.runId, services, createId),
        });
        return { runId: handle.runId };
      });
    } finally {
      await releaseAttachmentUpload(preparedAttachment, services);
    }
  };

  const retryLocal = async (
    request: RemoteAgentRetryRequest,
    callOptions: RemoteAgentExecutionCallOptions,
  ): Promise<RemoteAgentExecutionResult> => {
    try {
      callOptions.signal.throwIfAborted();
      const handle = await services.agentInstance.retryConversationTurn({
        conversationId: request.provenance.conversationId,
        definitionId: request.provenance.definitionId,
        newTurnId: request.provenance.turnId,
        requestId: request.provenance.requestId,
        turnId: request.sourceTurnId,
      });
      assertRunHandleCorrelation(handle, request.provenance);
      await waitForAcceptedRun({
        activeRuns,
        conversationId: request.provenance.conversationId,
        handle,
        load: () => services.agentInstance.getAgentRunStatus(handle.runId),
        pollIntervalMs,
        signal: callOptions.signal,
        target: request.target,
        cancelOnAbort: () => services.agentInstance.cancelAgentRun(handle.runId).then(() => undefined),
      });
      return { runId: handle.runId };
    } catch (error) {
      services.logWarning('Local agent retry port failed', {
        conversationId: request.provenance.conversationId,
        requestId: request.provenance.requestId,
        sourceTurnId: request.sourceTurnId,
        error,
      });
      throw error;
    }
  };

  const retryRemote = async (
    request: RemoteAgentRetryRequest,
    callOptions: RemoteAgentExecutionCallOptions,
  ): Promise<RemoteAgentExecutionResult> => {
    if (request.target.kind !== 'remote') throw new RemoteAgentExecutionError('INVALID_TARGET', false);
    const target = request.target;
    return withRemoteOperation(services, createId, callOptions.signal, async operationId => {
      const client = remoteClient(target.peerId, operationId);
      const handle = await client.retryTurn({
        conversationId: request.provenance.conversationId,
        modelConfig: request.modelConfig,
        definitionId: request.provenance.definitionId,
        newTurnId: request.provenance.turnId,
        requestId: request.provenance.requestId,
        turnId: request.sourceTurnId,
      });
      await waitForAcceptedRun({
        activeRuns,
        conversationId: request.provenance.conversationId,
        handle,
        load: remoteRunReader(client, handle.runId, callOptions.signal),
        pollIntervalMs,
        signal: callOptions.signal,
        target,
        cancelOnAbort: () => cancelRemoteRunBestEffort(target.peerId, handle.runId, services, createId),
      });
      return { runId: handle.runId };
    });
  };

  const continueLocal = async (request: RemoteAgentDeleteRequest, callOptions: RemoteAgentExecutionCallOptions): Promise<RemoteAgentExecutionResult> => {
    callOptions.signal.throwIfAborted();
    const handle = await services.agentInstance.continueAgentConversation(request.provenance.conversationId, request.provenance.requestId);
    assertRunHandleCorrelation(handle, request.provenance);
    await waitForAcceptedRun({
      activeRuns,
      conversationId: request.provenance.conversationId,
      handle,
      load: () => services.agentInstance.getAgentRunStatus(handle.runId),
      pollIntervalMs,
      signal: callOptions.signal,
      target: request.target,
      cancelOnAbort: () => services.agentInstance.cancelAgentRun(handle.runId).then(() => undefined),
    });
    return { runId: handle.runId };
  };

  const continueRemote = async (request: RemoteAgentContinueRequest, callOptions: RemoteAgentExecutionCallOptions): Promise<RemoteAgentExecutionResult> => {
    if (request.target.kind !== 'remote') throw new RemoteAgentExecutionError('INVALID_TARGET', false);
    const target = request.target;
    return withRemoteOperation(services, createId, callOptions.signal, async operationId => {
      const client = remoteClient(target.peerId, operationId);
      const handle = await client.continueConversation({
        conversationId: request.provenance.conversationId,
        requestId: request.provenance.requestId,
        modelConfig: request.modelConfig,
      });
      assertRunHandleCorrelation(handle, request.provenance);
      await waitForAcceptedRun({
        activeRuns,
        conversationId: request.provenance.conversationId,
        handle,
        load: remoteRunReader(client, handle.runId, callOptions.signal),
        pollIntervalMs,
        signal: callOptions.signal,
        target,
        cancelOnAbort: () => cancelRemoteRunBestEffort(target.peerId, handle.runId, services, createId),
      });
      return { runId: handle.runId };
    });
  };

  const deleteLocal = async (request: RemoteAgentDeleteRequest, callOptions: RemoteAgentExecutionCallOptions) => {
    callOptions.signal.throwIfAborted();
    await services.agentInstance.deleteConversationTurn({
      conversationId: request.provenance.conversationId,
      requestId: request.provenance.requestId,
      turnId: request.provenance.turnId,
    });
    callOptions.signal.throwIfAborted();
    return { ok: true as const };
  };

  const deleteRemote = async (request: RemoteAgentDeleteRequest, callOptions: RemoteAgentExecutionCallOptions) => {
    if (request.target.kind !== 'remote') throw new RemoteAgentExecutionError('INVALID_TARGET', false);
    const target = request.target;
    return withRemoteOperation(services, createId, callOptions.signal, async operationId => {
      const client = remoteClient(target.peerId, operationId);
      await client.deleteTurn({
        conversationId: request.provenance.conversationId,
        requestId: request.provenance.requestId,
        turnId: request.provenance.turnId,
      });
      return { ok: true as const };
    });
  };

  const cancelLocal = (request: RemoteAgentCancelRequest, callOptions: RemoteAgentExecutionCallOptions) =>
    cancelTrackedRun(request, callOptions, activeRuns, {
      cancel: runId => services.agentInstance.cancelAgentRun(runId).then(() => undefined),
      load: runId => services.agentInstance.getAgentRunStatus(runId),
      pollIntervalMs,
    });

  const cancelRemote = async (request: RemoteAgentCancelRequest, callOptions: RemoteAgentExecutionCallOptions) => {
    if (request.target.kind !== 'remote') throw new RemoteAgentExecutionError('INVALID_TARGET', false);
    const target = request.target;
    const active = currentRun(activeRuns, request.provenance.conversationId, target);
    if (!active) return;
    await withRemoteOperation(services, createId, callOptions.signal, async operationId => {
      const client = remoteClient(target.peerId, operationId);
      await client.cancel({ runId: active.runId });
      await waitForTerminalCancellation(
        () => client.getRunStatus({ runId: active.runId }).then(response => response.status ?? undefined),
        callOptions.signal,
        pollIntervalMs,
      );
    });
  };

  const coordinatorOptions: RemoteAgentExecutionCoordinatorOptions = {
    localPeerId,
    allowConcurrentSends: true,
    executeLocal: runLocal,
    executeRemote: runRemote,
    continueLocal,
    continueRemote,
    retryLocal,
    retryRemote,
    deleteLocal,
    deleteRemote,
    cancelLocal,
    cancelRemote,
    syncConversation: (peerId, conversationId, callOptions) =>
      withRemoteOperation(services, createId, callOptions.signal, async operationId => {
        const result = await services.deviceNetwork.syncWithDevice(peerId, { conversationIds: [conversationId], operationId });
        if (!result.complete) throw new RemoteAgentExecutionError('SYNC_FAILED', true);
      }),
    createId,
    onListenerError: error => {
      services.logWarning('Agent execution snapshot listener failed', { error });
    },
  };
  return Object.assign(new RemoteAgentExecutionCoordinator(coordinatorOptions), {
    // Read the same run as Stop, without a second IPC poll or a tab-owned subscription.
    getRunProgress(conversationId: string, target: RemoteAgentExecutionTarget) {
      const run = currentRun(activeRuns, conversationId, target);
      if (!run) return;
      return { startedAt: run.startedAt, state: run.state, ...run.progress };
    },
  });
}

async function notifyRunAccepted(
  options: DesktopAgentExecutionCoordinatorFactoryOptions,
  provenance: RemoteAgentExecutionProvenance,
  handle: MemeLoopRunHandle,
  services: DesktopAgentExecutionCoordinatorServices,
): Promise<void> {
  try {
    await options.onRunAccepted?.(provenance, handle);
  } catch (error) {
    // Acceptance is already durable. A failed host checkpoint must leave its
    // pending marker intact so remount can replay the same provenance.
    services.logWarning('Failed to checkpoint an accepted agent run', {
      conversationId: provenance.conversationId,
      requestId: provenance.requestId,
      runId: handle.runId,
      error,
    });
  }
}

async function prepareLocalAttachment(
  attachment: AgentAttachmentInput | undefined,
  conversationId: string,
  signal: AbortSignal,
  services: DesktopAgentExecutionCoordinatorServices,
): Promise<PreparedAttachment | undefined> {
  if (attachment === undefined) return undefined;
  if (attachment.kind === 'committed') return { attachment };
  signal.throwIfAborted();
  if (attachment.totalBytes > DESKTOP_ATTACHMENT_UPLOAD_LIMITS.totalBytes) {
    throw new RangeError('attachment exceeds Desktop upload limit');
  }
  const upload = await services.agentInstance.beginAgentAttachmentUpload({
    conversationId,
    filename: attachment.filename,
    mimeType: attachment.mimeType,
    totalBytes: attachment.totalBytes,
    ...(attachment.sha256 === undefined ? {} : { sha256: attachment.sha256 }),
  });
  const scope = { conversationId, uploadId: upload.uploadId };
  try {
    let offset = 0;
    while (offset < attachment.totalBytes) {
      signal.throwIfAborted();
      const requestedBytes = Math.min(DESKTOP_ATTACHMENT_UPLOAD_LIMITS.chunkBytes, attachment.totalBytes - offset);
      const data = await attachment.readChunk(offset, requestedBytes, { signal });
      signal.throwIfAborted();
      if (!data || data.byteLength === 0 || data.byteLength > requestedBytes) {
        throw new Error('attachment source returned an invalid chunk');
      }
      const result = await services.agentInstance.writeAgentAttachmentChunk({ ...scope, offset, data });
      if (result.nextOffset !== offset + data.byteLength) throw new Error('attachment upload offset diverged');
      offset = result.nextOffset;
    }
    const committed = await services.agentInstance.commitAgentAttachmentUpload(scope);
    if (committed.reference.size !== attachment.totalBytes) throw new Error('attachment committed size diverged');
    return { attachment: committed, scope };
  } catch (error) {
    await services.agentInstance.abortAgentAttachmentUpload(scope).catch(() => undefined);
    throw error;
  }
}

async function uploadAttachmentToRemote(
  client: AgentDeviceRpcClient,
  reference: AttachmentReference,
  conversationId: string,
  services: DesktopAgentExecutionCoordinatorServices,
  createId: () => string,
  signal: AbortSignal,
): Promise<void> {
  const begin = await client.beginAttachmentUpload({
    conversationId,
    filename: reference.filename,
    mimeType: reference.mimeType,
    requestId: createId(),
    totalBytes: reference.size,
  }, { signal });
  let offset = 0;
  while (offset < reference.size) {
    signal.throwIfAborted();
    const maximum = Math.min(
      begin.maxChunkBytes,
      ATTACHMENT_UPLOAD_LIMITS.chunkBytes,
      DESKTOP_ATTACHMENT_UPLOAD_LIMITS.chunkBytes,
      reference.size - offset,
    );
    const data = await services.agentInstance.readAgentAttachmentChunk({ conversationId, reference, offset, maxBytes: maximum });
    signal.throwIfAborted();
    if (!data || data.byteLength === 0 || data.byteLength > maximum) throw new Error('attachment blob read was incomplete');
    const chunkRequest = await buildAttachmentUploadChunkRequest({
      conversationId,
      data,
      offset,
      requestId: createId(),
      uploadId: begin.uploadId,
    });
    const response = await client.uploadAttachmentChunk(chunkRequest, { signal });
    if (response.offset !== offset || response.byteLength !== data.byteLength) {
      throw new Error('remote attachment upload offset diverged');
    }
    offset += data.byteLength;
  }
  const committed = await client.commitAttachmentUpload({
    conversationId,
    requestId: createId(),
    sha256: reference.contentHash,
    size: reference.size,
    uploadId: begin.uploadId,
  }, { signal });
  if (!referencesEqual(committed.attachment, reference)) throw new Error('remote attachment commit diverged');
}

async function waitForAcceptedRun(options: {
  activeRuns: Map<string, ActiveRun>;
  cancelOnAbort: () => Promise<void>;
  conversationId: string;
  handle: MemeLoopRunHandle;
  load: () => Promise<MemeLoopRunStatus | AgentDeviceRpcRunStatus | undefined>;
  onAccepted?: () => Promise<void>;
  pollIntervalMs: number;
  signal: AbortSignal;
  target: RemoteAgentExecutionTarget;
}): Promise<void> {
  const active: ActiveRun = {
    conversationId: options.conversationId,
    runId: options.handle.runId,
    target: options.target,
    state: 'accepted',
    // Do not subtract a remote wall clock from this renderer's clock.
    startedAt: Date.now(),
  };
  options.activeRuns.set(options.handle.requestId, active);
  const abortListener = () => {
    void options.cancelOnAbort().catch(() => undefined);
  };
  options.signal.addEventListener('abort', abortListener, { once: true });
  // Admission can finish after target switching has already aborted this signal.
  if (options.signal.aborted) abortListener();
  try {
    if (!options.signal.aborted && options.onAccepted) await options.onAccepted();
    for (;;) {
      options.signal.throwIfAborted();
      const status = await options.load();
      options.signal.throwIfAborted();
      if (!status) throw new RemoteAgentExecutionError('PORT_FAILURE', true);
      if (
        status.runId !== options.handle.runId ||
        status.conversationId !== options.handle.conversationId ||
        status.turnId !== options.handle.turnId ||
        status.requestId !== options.handle.requestId
      ) throw new RemoteAgentExecutionError('PORT_FAILURE', false);
      active.state = status.state;
      active.progress = readProgress(status);
      if (status.state === 'completed') return;
      if (status.state === 'failed') {
        throw createRemoteExecutionFailure('PORT_FAILURE', status.error?.retryable ?? true, status.error);
      }
      if (status.state === 'cancelled') throw new RemoteAgentExecutionError('CANCELLED', false);
      await abortableDelay(options.pollIntervalMs, options.signal);
    }
  } finally {
    options.signal.removeEventListener('abort', abortListener);
    if (options.activeRuns.get(options.handle.requestId) === active) options.activeRuns.delete(options.handle.requestId);
  }
}

function createRemoteExecutionFailure(
  code: ConstructorParameters<typeof RemoteAgentExecutionError>[0],
  retryable: boolean,
  agentRunError?: AgentRunError,
): RemoteAgentExecutionError {
  const error = new RemoteAgentExecutionError(code, retryable);
  if (agentRunError) {
    Object.defineProperty(error, 'agentRunError', {
      value: agentRunError,
      // The session controller serializes adapter failures before it builds its
      // AgentRunFailure. Preserve its structured error for the renderer.
      enumerable: true,
    });
  }
  return error;
}

function unwrapRendererAgentRunResult<T>(result: import('@/services/agentInstance/interface').RendererAgentRunResult<T>): T {
  if (result.kind === 'success') return result.value;
  throw new AgentRunFailure(result.error);
}

async function cancelTrackedRun(
  request: RemoteAgentCancelRequest,
  callOptions: RemoteAgentExecutionCallOptions,
  activeRuns: Map<string, ActiveRun>,
  options: {
    cancel(runId: string): Promise<void>;
    load(runId: string): Promise<MemeLoopRunStatus | undefined>;
    pollIntervalMs: number;
  },
): Promise<void> {
  const active = currentRun(activeRuns, request.provenance.conversationId, request.target);
  if (!active) return;
  await options.cancel(active.runId);
  await waitForTerminalCancellation(() => options.load(active.runId), callOptions.signal, options.pollIntervalMs);
}

async function waitForTerminalCancellation(
  load: () => Promise<MemeLoopRunStatus | AgentDeviceRpcRunStatus | undefined>,
  signal: AbortSignal,
  pollIntervalMs: number,
): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const status = await load();
    signal.throwIfAborted();
    if (!status || status.state === 'completed' || status.state === 'failed' || status.state === 'cancelled') return;
    await abortableDelay(pollIntervalMs, signal);
  }
}

export function listDesktopExecutionModels(peerId: string, conversationId: string, definitionId: string, signal: AbortSignal) {
  const services = browserServices();
  return withRemoteOperation(services, createSecureBrowserUuid, signal, async operationId => {
    const client = createAgentDeviceRpcClient({
      peerId,
      createRequestId: createSecureBrowserUuid,
      sendRpc: (target, method, parameters) => services.deviceNetwork.sendRpc(target, method, parameters, { operationId }),
    });
    return (await client.listExecutionModels({ conversationId, definitionId })).accounts;
  });
}

async function withRemoteOperation<Result>(
  services: DesktopAgentExecutionCoordinatorServices,
  createId: () => string,
  signal: AbortSignal,
  operation: (operationId: string) => Promise<Result>,
): Promise<Result> {
  signal.throwIfAborted();
  const operationId = createId();
  const abortListener = () => {
    void services.deviceNetwork.abortOperation(operationId).catch(() => undefined);
  };
  signal.addEventListener('abort', abortListener, { once: true });
  try {
    return await operation(operationId);
  } finally {
    signal.removeEventListener('abort', abortListener);
    await services.deviceNetwork.finishOperation(operationId).catch((error: unknown) => {
      services.logWarning('Failed to release remote agent operation', { error, operationId });
    });
  }
}

async function cancelRemoteRunBestEffort(
  peerId: string,
  runId: string,
  services: DesktopAgentExecutionCoordinatorServices,
  createId: () => string,
): Promise<void> {
  const operationId = createId();
  const client = createAgentDeviceRpcClient({
    peerId,
    createRequestId: createId,
    sendRpc: (targetPeerId, method, parameters) => services.deviceNetwork.sendRpc(targetPeerId, method, parameters, { operationId }),
  });
  try {
    await client.cancel({ runId });
  } finally {
    await services.deviceNetwork.finishOperation(operationId).catch(() => undefined);
  }
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function releaseAttachmentUpload(
  preparedAttachment: PreparedAttachment | undefined,
  services: DesktopAgentExecutionCoordinatorServices,
): Promise<void> {
  if (preparedAttachment?.scope === undefined) return;
  await services.agentInstance.abortAgentAttachmentUpload(preparedAttachment.scope).catch((error: unknown) => {
    services.logWarning('Failed to release attachment upload', { error, uploadId: preparedAttachment.scope?.uploadId });
  });
}

function targetsEqual(left: RemoteAgentExecutionTarget, right: RemoteAgentExecutionTarget): boolean {
  return left.kind === right.kind && (left.kind === 'local' || left.peerId === (right as { peerId: string }).peerId);
}

function referencesEqual(left: AttachmentReference, right: AttachmentReference): boolean {
  return left.contentHash === right.contentHash && left.filename === right.filename &&
    left.mimeType === right.mimeType && left.size === right.size;
}

function assertRunHandleCorrelation(
  handle: MemeLoopRunHandle,
  provenance: { conversationId: string; turnId: string; requestId: string },
): void {
  if (
    handle.conversationId !== provenance.conversationId ||
    handle.turnId !== provenance.turnId ||
    handle.requestId !== provenance.requestId ||
    handle.state !== 'accepted' || handle.runId.length === 0
  ) throw new RemoteAgentExecutionError('PORT_FAILURE', false);
}

function browserServices(): DesktopAgentExecutionCoordinatorServices {
  return {
    agentInstance: window.service.agentInstance,
    deviceNetwork: window.service.deviceNetwork,
    logWarning: (message, metadata) => {
      void window.service.native.log('warn', message, metadata);
    },
  };
}
