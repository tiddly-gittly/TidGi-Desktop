/** @vitest-environment node */
import 'reflect-metadata';

import {
  type AgentFrameworkContext,
  type AgentLoopInput,
  type AgentRunRecord,
  assertAtomicAgentRetryStoreConformance,
  type AtomicAgentRetryInput,
  type ChatMessage,
  type ConversationEvent,
  type ConversationEventDraft,
  conversationEventToMessage,
  type ConversationMessagePayload,
  createMemeLoopRuntime,
  type MemeLoopRunState,
  type MemeLoopRuntime,
} from 'memeloop';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '@/services/database/schema/agent';
import {
  AgentRunExecutionLeaseEntity,
  AgentRunStateEntity,
  ConversationAttachmentReferenceEntity,
  ConversationEventEntity,
  ConversationEventSequenceEntity,
  ConversationListStateEntity,
  ConversationMessageDetailEntity,
  ConversationMetadataFieldEntity,
  ConversationTimelineEntryEntity,
  ConversationTimelineRankCheckpointEntity,
  ConversationTimelineStateEntity,
  ConversationTurnTombstoneEntity,
} from '@/services/database/schema/conversationEvent';
import { appendLocalConversationEvent } from '../../conversationEventStore';
import { AgentInstanceService } from '../../index';
import { AgentInstanceServiceIPCDescriptor, type IAgentInstanceService } from '../../interface';
import { DesktopAgentRunStateStore } from '../agentRunStateStore';

type RuntimeInstanceServiceOverrides = Pick<IAgentInstanceService, 'appendLocalConversationEvent' | 'getAgentConversationMeta' | 'getMessageById'>;

function createInstanceService(overrides: Partial<RuntimeInstanceServiceOverrides>): IAgentInstanceService {
  const service = new AgentInstanceService();
  Object.assign(service, {
    agentDefinitionService: { getAgentDef: vi.fn(async () => undefined) },
    deviceNetworkService: { getLocalIdentity: vi.fn(async () => ({ peerId: 'peer-desktop' })) },
  }, overrides);
  return service;
}

const ATOMIC_RETRY_ENTITIES = [
  AgentDefinitionEntity,
  AgentInstanceEntity,
  AgentInstanceMessageEntity,
  ConversationAttachmentReferenceEntity,
  AgentRunStateEntity,
  AgentRunExecutionLeaseEntity,
  ConversationMessageDetailEntity,
  ConversationEventEntity,
  ConversationEventSequenceEntity,
  ConversationTurnTombstoneEntity,
  ConversationMetadataFieldEntity,
  ConversationListStateEntity,
  ConversationTimelineStateEntity,
  ConversationTimelineEntryEntity,
  ConversationTimelineRankCheckpointEntity,
] as const;

function createRuntimeContext(
  runAgentToolLoop: NonNullable<AgentFrameworkContext['runAgentToolLoop']>,
): AgentFrameworkContext & { storage: IAgentInstanceService } {
  let sequence = 0;
  const messages = new Map<string, ChatMessage>();
  const storage = createInstanceService({
    getMessageById: vi.fn(async (conversationId: string, messageId: string) => {
      const message = messages.get(messageId);
      return message?.conversationId === conversationId ? message : null;
    }),
    getAgentConversationMeta: vi.fn(async (_localNodeId: string, conversationId: string) => ({
      conversationId,
      title: 'Conversation',
      definitionId: 'definition-1',
      lastMessagePreview: '',
      lastMessageTimestamp: 0,
      messageCount: 0,
      originNodeId: 'peer-desktop',
      originClock: sequence,
      isUserInitiated: true,
    })),
    appendLocalConversationEvent: vi.fn(async (draft: ConversationEventDraft): Promise<ConversationEvent> => {
      sequence += 1;
      const event = { ...draft, originSequence: sequence, lamportClock: sequence };
      if (event.kind === 'message') {
        const message = conversationEventToMessage(event);
        messages.set(message.messageId, message);
      }
      return event;
    }),
  });
  return {
    storage,
    localNodeId: 'peer-desktop',
    llmProvider: { name: 'test', chat: vi.fn().mockResolvedValue('') },
    tools: { registerTool: vi.fn(), getTool: vi.fn(), listTools: vi.fn().mockReturnValue([]) },
    syncAdapters: [],
    network: { start: vi.fn(), stop: vi.fn() },
    runAgentToolLoop,
  };
}

async function waitForState(runtime: MemeLoopRuntime, runId: string, state: MemeLoopRunState): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await runtime.getRunStatus(runId))?.state === state) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Run ${runId} did not reach ${state}`);
}

describe('DesktopAgentRunStateStore', () => {
  let dataSource: DataSource;
  let store: DesktopAgentRunStateStore;

  beforeEach(async () => {
    dataSource = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [AgentRunStateEntity, AgentRunExecutionLeaseEntity],
      synchronize: true,
    });
    await dataSource.initialize();
    store = new DesktopAgentRunStateStore(dataSource);
  });

  afterEach(async () => {
    await dataSource.destroy();
    vi.restoreAllMocks();
  });

  it('reattaches to only the current local run after restart and stops one handle at a time', async () => {
    const conversationId = 'chat';
    const seed = (id: string, state: MemeLoopRunState, overrides: Partial<AgentRunRecord> = {}) =>
      store.createOrGet({
        conversationId,
        definitionId: 'definition-1',
        requestPeerId: 'peer-desktop',
        runId: id,
        turnId: `turn:${id}`,
        requestId: `request:${id}`,
        payloadDigest: 'a'.repeat(64),
        acceptedAt: 10,
        updatedAt: 10,
        state,
        ...overrides,
      });
    await seed('a', 'running', { requestPeerId: 'remote' });
    await seed('b', 'running', { definitionId: 'previous' });
    await seed('c', 'running', { conversationId: 'other' });
    await seed('queue', 'queued', { acceptedAt: 1 });
    await seed('accepted', 'accepted');
    await seed('running', 'running');
    const context = createRuntimeContext(async function*() {});
    const runtime = createMemeLoopRuntime(context, { runStateStore: new DesktopAgentRunStateStore(dataSource) });
    const service = context.storage;
    Object.assign(service, { dataSource, getDurableAgentRuntime: async () => runtime });
    try {
      const ipc = AgentInstanceServiceIPCDescriptor.properties;
      expect(ipc.getActiveAgentRun).toBe(ipc.getAgentRunStatus);
      const meta = await service.getAgentConversationMeta('peer-desktop', conversationId);
      if (!meta) throw new Error('Missing test conversation');
      vi.mocked(service.getAgentConversationMeta).mockResolvedValueOnce({ ...meta, executionPeerId: 'remote' });
      await expect(service.getActiveAgentRun(conversationId)).resolves.toBeUndefined();
      vi.mocked(service.getAgentConversationMeta).mockResolvedValueOnce({ ...meta, lifecycle: { state: 'trash', at: 11 } });
      await expect(service.getActiveAgentRun(conversationId)).resolves.toBeUndefined();
      for (const id of ['running', 'accepted', 'queue']) {
        await expect(service.getActiveAgentRun(conversationId)).resolves.toStrictEqual({
          conversationId,
          runId: id,
          turnId: `turn:${id}`,
          requestId: `request:${id}`,
          state: 'accepted',
        });
        await expect(service.cancelAgentRun(id)).resolves.toBe(true);
      }
      await expect(service.getActiveAgentRun(conversationId)).resolves.toBeUndefined();
      expect((await store.get('a'))?.state).toBe('running');
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps the private outbox across store recreation and clears it on withdrawal', async () => {
    const identity = {
      runId: 'waiting-run',
      conversationId: 'conversation',
      definitionId: 'definition-1',
      turnId: 'waiting-turn',
      requestPeerId: 'peer-desktop',
      requestId: 'send-request',
      payloadDigest: 'a'.repeat(64),
      acceptedAt: 10,
      updatedAt: 10,
    };
    const pendingSend = { message: 'next', order: 4, sendMode: 'shorten', compactFirst: true };
    await store.createOrGet({ ...identity, state: 'accepted', pendingSend });
    const reopened = new DesktopAgentRunStateStore(dataSource);
    expect((await reopened.get(identity.runId))?.pendingSend).toEqual(pendingSend);
    expect(await reopened.transition(identity.runId, ['accepted'], { ...identity, state: 'cancelled', finishedAt: 11, updatedAt: 11 })).toBe(true);
    expect(await store.get(identity.runId)).not.toHaveProperty('pendingSend');
  });

  it('drives a real Core run from acceptance to a durable terminal state', async () => {
    const executed = vi.fn();
    const runtime = createMemeLoopRuntime(
      createRuntimeContext(async function*(input: AgentLoopInput) {
        executed(input.persistedUserMessage?.content);
        yield { type: 'thinking', data: 'done' };
      }),
      { runStateStore: store },
    );

    const handle = await runtime.sendMessage({
      conversationId: 'conversation-complete',
      definitionId: 'definition-1',
      message: 'hello',
      requestPeerId: 'peer-remote',
      requestId: 'request-complete',
      turnId: 'turn-complete',
    });

    expect(handle.state).toBe('accepted');
    await waitForState(runtime, handle.runId, 'completed');
    expect(executed).toHaveBeenCalledWith('hello');
    expect((await new DesktopAgentRunStateStore(dataSource).get(handle.runId))?.state).toBe('completed');
    await runtime.dispose();
  });

  it('executes a Wiki branch once across simultaneous admissions and replay after reopening the runtime', async () => {
    const executed = vi.fn();
    const context = createRuntimeContext(async function*(input: AgentLoopInput) {
      executed(input.persistedUserMessage?.metadata?.memeloopBranch);
      yield { type: 'thinking', data: 'done' };
    });
    const branch = { rootConversationId: 'source', rootMessageId: 'original', variantConversationId: 'child', variantMessageId: 'replacement' };
    const request = {
      conversationId: 'child',
      definitionId: 'definition-1',
      requestPeerId: 'wiki-origin',
      requestId: 'fork-request',
      turnId: 'replacement',
      message: 'edited',
      userMessage: { content: 'edited', parts: [{ type: 'text' as const, text: 'edited' }], metadata: { memeloopBranch: branch } },
    };
    const runtime = createMemeLoopRuntime(context, { runStateStore: store });
    const [first, second] = await Promise.all([runtime.sendMessage(request), runtime.sendMessage(structuredClone(request))]);
    expect(second.runId).toBe(first.runId);
    await waitForState(runtime, first.runId, 'completed');
    await runtime.dispose();
    const reopened = createMemeLoopRuntime(context, { runStateStore: new DesktopAgentRunStateStore(dataSource) });
    try {
      expect((await reopened.sendMessage(structuredClone(request))).runId).toBe(first.runId);
      expect(executed).toHaveBeenCalledExactlyOnceWith(branch);
    } finally {
      await reopened.dispose();
    }
  });

  it('persists cancellation and never allows a late generator completion to overwrite it', async () => {
    let release!: () => void;
    const pendingGeneration = new Promise<void>(resolve => {
      release = resolve;
    });
    const runtime = createMemeLoopRuntime(
      createRuntimeContext(async function*() {
        await pendingGeneration;
        yield { type: 'thinking', data: 'late' };
      }),
      { runStateStore: store },
    );
    const handle = await runtime.sendMessage({
      conversationId: 'conversation-cancel',
      definitionId: 'definition-1',
      message: 'wait',
      requestPeerId: 'peer-remote',
      requestId: 'request-cancel',
      turnId: 'turn-cancel',
    });

    await waitForState(runtime, handle.runId, 'running');
    await expect(runtime.cancelRun(handle.runId)).resolves.toBe(true);
    release();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect((await store.get(handle.runId))?.state).toBe('cancelled');
    await runtime.dispose();
  });

  it('keeps an active record durable when its user root is not locally readable yet', async () => {
    const now = Date.now();
    await store.createOrGet({
      runId: 'run-before-restart',
      conversationId: 'conversation-restart',
      definitionId: 'definition-1',
      turnId: 'turn-before-restart',
      requestPeerId: 'peer-remote',
      requestId: 'request-before-restart',
      payloadDigest: 'a'.repeat(64),
      state: 'running',
      acceptedAt: now - 2,
      startedAt: now - 1,
      updatedAt: now - 1,
    });

    const runtime = createMemeLoopRuntime(createRuntimeContext(async function*() {}), { runStateStore: store });
    await expect(runtime.getRunStatus('run-before-restart')).resolves.toMatchObject({ state: 'running' });
    expect((await store.get('run-before-restart'))?.finishedAt).toBeUndefined();
    await runtime.dispose();
  });

  it('deduplicates a stable request and rejects payload drift', async () => {
    const now = Date.now();
    const record = {
      runId: 'run-idempotent',
      conversationId: 'conversation-idempotent',
      definitionId: 'definition-1',
      turnId: 'turn-idempotent',
      requestPeerId: 'peer-remote',
      requestId: 'request-idempotent',
      payloadDigest: 'b'.repeat(64),
      state: 'accepted' as const,
      acceptedAt: now,
      updatedAt: now,
    };
    await expect(store.createOrGet(record)).resolves.toMatchObject(record);
    await expect(store.createOrGet({ ...record, runId: 'run-replayed' })).resolves.toMatchObject({ runId: record.runId });
    await expect(store.createOrGet({ ...record, payloadDigest: 'c'.repeat(64) })).rejects.toThrow('payload drift');
  });

  it('atomically fences lifecycle transitions after release, expiry, and takeover', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const acceptedAt = 1_000;
    const accepted = {
      runId: 'run-fenced',
      conversationId: 'conversation-fenced',
      definitionId: 'definition-1',
      turnId: 'turn-fenced',
      requestPeerId: 'peer-remote',
      requestId: 'request-fenced',
      payloadDigest: 'd'.repeat(64),
      state: 'accepted' as const,
      acceptedAt,
      updatedAt: acceptedAt,
    };
    await store.createOrGet(accepted);

    const first = await store.claimExecution(accepted.runId, 'runtime-a', 1_000, 100);
    expect(first).toBeDefined();
    if (!first) throw new Error('expected first execution lease');
    const queued = { ...accepted, state: 'queued' as const, updatedAt: 1_001 };
    await expect(store.transition(accepted.runId, ['accepted'], queued)).resolves.toBe(false);
    await expect(store.transition(accepted.runId, ['accepted'], queued, { executionLease: first })).resolves.toBe(true);

    const renewed = await store.renewExecution(first, 1_050, 100);
    now = 1_050;
    expect(renewed).toMatchObject({ ownerId: 'runtime-a', fencingEpoch: first.fencingEpoch });
    if (!renewed) throw new Error('expected renewed execution lease');
    await expect(store.transition(
      accepted.runId,
      ['queued'],
      { ...queued, state: 'running', startedAt: 1_051, updatedAt: 1_051 },
      { executionLease: first },
    )).resolves.toBe(false);

    await store.releaseExecution(renewed);
    await expect(store.transition(
      accepted.runId,
      ['queued'],
      { ...queued, state: 'running', startedAt: 1_052, updatedAt: 1_052 },
      { executionLease: renewed },
    )).resolves.toBe(false);

    const takeover = await store.claimExecution(accepted.runId, 'runtime-b', 1_060, 100);
    now = 1_060;
    expect(takeover?.fencingEpoch).toBe(first.fencingEpoch + 1);
    if (!takeover) throw new Error('expected execution lease takeover');
    await expect(store.transition(
      accepted.runId,
      ['queued'],
      { ...queued, state: 'running', startedAt: 1_061, updatedAt: 1_061 },
      { executionLease: renewed },
    )).resolves.toBe(false);
    await expect(store.transition(
      accepted.runId,
      ['queued'],
      { ...queued, state: 'running', startedAt: 1_061, updatedAt: 1_061 },
      { executionLease: takeover },
    )).resolves.toBe(true);

    now = 1_161;
    await expect(store.renewExecution(takeover, now, 100)).resolves.toBeUndefined();
  });
});

describe('DesktopAgentRunStateStore atomic retry', () => {
  let dataSource: DataSource;
  let store: DesktopAgentRunStateStore;

  beforeEach(async () => {
    dataSource = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [...ATOMIC_RETRY_ENTITIES],
      synchronize: true,
    });
    await dataSource.initialize();
    store = new DesktopAgentRunStateStore(dataSource);
    await dataSource.getRepository(AgentDefinitionEntity).save({
      id: 'definition-atomic-retry',
      name: 'Atomic retry',
      description: '',
      systemPrompt: '',
      tools: [],
      version: '1.0.0',
      revision: 0,
      totalMessages: 0,
      totalTurns: 0,
      totalEntries: 0,
      lastMessagePreview: '',
      lastMessageTimestamp: 0,
    });
    await dataSource.getRepository(AgentInstanceEntity).save({
      id: 'conversation-atomic-retry',
      agentDefId: 'definition-atomic-retry',
      name: 'Atomic retry',
      status: { state: 'completed' },
      closed: false,
      volatile: false,
    });
  });

  afterEach(async () => {
    await dataSource.destroy();
  });

  it('commits idempotency and the complete structured retry event pair in one transaction', async () => {
    const source = await appendSourceUserMessage(dataSource);
    const input = createAtomicRetryInput(source);

    const first = await assertAtomicAgentRetryStoreConformance(store, input);

    expect(first.created).toBe(true);
    expect(first.userEvent.message).toEqual(input.replacementPayload);
    expect(await dataSource.getRepository(AgentRunStateEntity).count()).toBe(1);
    expect(await dataSource.getRepository(ConversationEventEntity).count()).toBe(3);
    expect(
      await dataSource.getRepository(ConversationTurnTombstoneEntity).findOneBy({
        conversationId: source.conversationId,
        turnId: source.turnId,
      }),
    ).toMatchObject({ eventId: `tombstone:retry:${input.candidateRun.runId}` });
    expect(
      await dataSource.getRepository(ConversationMessageDetailEntity).findOneBy({
        conversationId: source.conversationId,
        messageId: input.candidateRun.turnId,
      }),
    ).toMatchObject({ turnId: input.candidateRun.turnId });
  });

  it('retains the pinned model on atomic retry after reopening the store', async () => {
    const source = await appendSourceUserMessage(dataSource);
    const input = createAtomicRetryInput(source);
    const pendingSend = { message: source.content, order: 1, modelConfig: { ownerPeerId: 'owner', providerId: 'shared', modelId: 'model' } };
    await store.retryTurnAtomic({ ...input, candidateRun: { ...input.candidateRun, pendingSend } });
    const recovered = await new DesktopAgentRunStateStore(dataSource).get(input.candidateRun.runId);
    expect(recovered?.pendingSend).toEqual(pendingSend);
  });

  it('rejects source drift before creating the durable run or retry events', async () => {
    const source = await appendSourceUserMessage(dataSource);
    const input = createAtomicRetryInput(source);
    const drifted: AtomicAgentRetryInput = {
      ...input,
      mode: 'fresh',
      expectedSourceMessage: { ...source, content: 'untrusted stale UI text' },
    };

    await expect(store.retryTurnAtomic(drifted)).rejects.toThrow('atomic_agent_retry_source_drift');
    expect(await dataSource.getRepository(AgentRunStateEntity).count()).toBe(0);
    expect(await dataSource.getRepository(ConversationEventEntity).count()).toBe(1);
  });

  it('rolls back the run row when conversation event projection fails after insertion', async () => {
    const source = await appendSourceUserMessage(dataSource);
    const input = createAtomicRetryInput(source);
    await appendLocalConversationEvent(dataSource, {
      kind: 'message',
      eventId: input.candidateRun.turnId,
      conversationId: source.conversationId,
      originNodeId: 'peer-conflict',
      timestamp: source.timestamp + 10,
      message: {
        messageId: input.candidateRun.turnId,
        turnId: input.candidateRun.turnId,
        role: 'user',
        content: 'conflicting durable event',
        parts: [{ type: 'text', text: 'conflicting durable event' }],
      },
    });

    await expect(store.retryTurnAtomic(input)).rejects.toThrow('already exists with a different payload');
    expect(await dataSource.getRepository(AgentRunStateEntity).count()).toBe(0);
    expect(
      await dataSource.getRepository(ConversationEventEntity).findOneBy({
        eventId: `tombstone:retry:${input.candidateRun.runId}`,
      }),
    ).toBeNull();
    expect(await dataSource.getRepository(ConversationEventEntity).count()).toBe(2);
  });

  it('rejects a replay with no durable peer/request row without creating a run', async () => {
    const source = await appendSourceUserMessage(dataSource);
    const { expectedSourceMessage: _expectedSourceMessage, ...base } = createAtomicRetryInput(source);

    await expect(store.retryTurnAtomic({ ...base, mode: 'replay' })).rejects.toThrow(
      'atomic_agent_retry_replay_not_found',
    );
    expect(await dataSource.getRepository(AgentRunStateEntity).count()).toBe(0);
  });
});

async function appendSourceUserMessage(dataSource: DataSource): Promise<ChatMessage> {
  const event = await appendLocalConversationEvent(dataSource, {
    kind: 'message',
    eventId: 'turn-source',
    conversationId: 'conversation-atomic-retry',
    originNodeId: 'peer-source',
    timestamp: 1_000,
    message: {
      messageId: 'turn-source',
      turnId: 'turn-source',
      role: 'user',
      content: 'retry me',
      parts: [
        { type: 'text', text: 'retry me' },
        {
          type: 'attachment',
          attachment: {
            contentHash: `sha256:${'a'.repeat(64)}`,
            filename: 'context.txt',
            mimeType: 'text/plain',
            size: 42,
          },
        },
      ],
      attachments: [{
        contentHash: `sha256:${'a'.repeat(64)}`,
        filename: 'context.txt',
        mimeType: 'text/plain',
        size: 42,
      }],
      contentType: 'text/plain',
      metadata: { nested: { source: 'durable' }, tags: ['one', 'two'] },
    },
  });
  if (event.kind !== 'message') throw new Error('source event was not a message');
  return conversationEventToMessage(event);
}

function createAtomicRetryInput(source: ChatMessage): AtomicAgentRetryInput & { mode: 'fresh' } {
  const {
    messageId: _messageId,
    turnId: _turnId,
    conversationId: _conversationId,
    originNodeId: _originNodeId,
    originSequence: _originSequence,
    timestamp: _timestamp,
    lamportClock: _lamportClock,
    ...sourcePayload
  } = source;
  const replacementPayload: ConversationMessagePayload = {
    ...sourcePayload,
    messageId: 'turn-retry',
    turnId: 'turn-retry',
  };
  return {
    mode: 'fresh',
    candidateRun: {
      runId: 'run-retry',
      conversationId: source.conversationId,
      definitionId: 'definition-atomic-retry',
      turnId: 'turn-retry',
      retrySourceTurnId: source.turnId,
      requestPeerId: 'peer-requester',
      requestId: 'request-retry',
      payloadDigest: 'd'.repeat(64),
      state: 'accepted',
      acceptedAt: 2_000,
      updatedAt: 2_000,
    },
    sourceTurnId: source.turnId,
    expectedSourceMessage: source,
    replacementPayload,
    originNodeId: 'peer-desktop',
  };
}
