/** @vitest-environment node */
import 'reflect-metadata';
import { AgentRunExecutionLeaseEntity, AgentRunStateEntity } from '@/services/database/schema/conversationEvent';
import {
  buildConversationFullContentMessagePage,
  buildConversationMessagePage,
  type ChatMessage,
  type ConversationEventDraft,
  conversationEventToMessage,
  type ConversationInboxDelivery,
  createMemeLoopRuntime,
  type FullAgentStorage,
  type ILLMProvider,
  type PortableLlmRequest,
  ProviderRegistry,
  type WorkflowContext,
} from 'memeloop';
import { createAgentToolLoopRunner } from 'memeloop/loop-api';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopAgentRunStateStore } from '../agentRunStateStore';
import { DesktopConversationInbox } from '../conversationInbox';

const delivery = { sourceConversationId: 'source', targetConversationId: 'target', deliveryId: 'delivery', messageIds: ['source-message'] };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('Desktop conversation inbox admission and real model requests', () => {
  let database: DataSource;
  beforeEach(async () => {
    database = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [AgentRunStateEntity, AgentRunExecutionLeaseEntity], synchronize: true });
    await database.initialize();
  });
  afterEach(async () => {
    if (database?.isInitialized) await database.destroy();
  });

  async function fixture(options: { toolBoundary?: boolean; noInboxTemplate?: boolean } = {}) {
    const messages: ChatMessage[] = [];
    let sequence = 0;
    const storage = {
      getConversationMeta: async (conversationId: string) => ({
        conversationId,
        definitionId: 'test-agent',
        title: conversationId,
        lastMessagePreview: '',
        lastMessageTimestamp: 0,
        messageCount: 0,
        originNodeId: 'node',
        originClock: sequence,
        isUserInitiated: true,
      }),
      getAgentDefinition: async () => ({
        id: 'test-agent',
        name: 'Test',
        description: '',
        contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'Stable system policy' }] },
        version: '1',
        ...(options.noInboxTemplate
          ? { contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'Template without inbox selector' }] } }
          : {}),
      }),
      getMessageById: async (conversationId: string, messageId: string) =>
        messages.find(message => message.conversationId === conversationId && message.messageId === messageId) ?? null,
      getMessagePage: async (id, paging) => buildConversationMessagePage(messages, id, paging, String(sequence)),
      getFullContentMessagePage: async (id, paging) => buildConversationFullContentMessagePage(messages, id, paging, String(sequence)),
      getRetainedCompactionControls: async () => ({ items: [], hasMore: false, invalidated: false }),
      getCompactionCandidatePage: async (_id, paging) => ({
        messages: [],
        nextCoveredVersion: { ...paging.afterCoveredVersion },
        newlyCoveredMessageCountByOrigin: {},
        newlyCoveredUserTurnCountByOrigin: {},
        hasMore: false,
      }),
      appendLocalEvent: async (draft: ConversationEventDraft) => {
        sequence += 1;
        const event = { ...draft, originSequence: sequence, lamportClock: sequence };
        if (event.kind === 'message') messages.push(conversationEventToMessage(event));
        return event;
      },
      appendLocalEventsAtomic: async (drafts: readonly ConversationEventDraft[]) =>
        drafts.map(draft => {
          sequence += 1;
          const event = { ...draft, originSequence: sequence, lamportClock: sequence };
          if (event.kind === 'message') messages.push(conversationEventToMessage(event));
          return event;
        }),
      saveAgentInstance: async () => {},
    } satisfies Partial<FullAgentStorage>;
    for (const [messageId, content] of [['source-message', 'Please investigate'], ['later-message', 'One more thing']]) {
      await storage.appendLocalEvent({
        kind: 'message',
        eventId: messageId,
        conversationId: 'source',
        originNodeId: 'node',
        timestamp: 1,
        message: { messageId, turnId: messageId, role: 'user', content, parts: [{ type: 'text', text: content }] },
      });
    }
    const gate = deferred();
    const entered = deferred();
    const requests: PortableLlmRequest[] = [];
    const errors: unknown[] = [];
    const provider: ILLMProvider = {
      name: 'test',
      async *chat(request) {
        requests.push(structuredClone({ ...request, signal: undefined }));
        if (requests.length === 1) {
          entered.resolve();
          await gate.promise;
        }
        if (requests.length === 1 && options.toolBoundary) {
          yield { type: 'tool-call', toolCallId: 'call-1', toolName: 'inspect', input: {} } as const;
          yield { type: 'finish', finishReason: 'tool-calls' } as const;
        } else {
          yield { type: 'text-delta', id: 'answer', text: 'finished' } as const;
          yield { type: 'finish', finishReason: 'stop' } as const;
        }
      },
    };
    const registry = new ProviderRegistry();
    registry.register({ ownerId: 'host', kind: 'host' }, provider, { models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'chat-completions' }] });
    const context: WorkflowContext = {
      logger: {
        error: (...args: unknown[]) => {
          errors.push(args);
        },
      },
      storage: storage as unknown as FullAgentStorage,
      localNodeId: 'node',
      llmProvider: provider,
      promptPlugins: new Map(),
      modelProviderRegistry: registry,
      defaultModelConfig: { providerId: 'test', modelId: 'model' },
      tools: { registerTool: vi.fn(), getTool: vi.fn(), listTools: () => [] },
      syncAdapters: [],
      network: { start: async () => {}, stop: async () => {} },
      agentToolLoop: {},
    };
    context.runAgentToolLoop = async function*(input) {
      try {
        yield* createAgentToolLoopRunner(context)(input);
      } catch (error) {
        errors.push(error);
        throw error;
      }
    };
    const runStore = new DesktopAgentRunStateStore(database);
    const runtime = createMemeLoopRuntime(context, { runStateStore: runStore });
    let terminals = 0;
    runtime.subscribeToUpdates('target', update => {
      if (update.type === 'agent-done' || update.type === 'agent-error' || update.type === 'cancelled') terminals += 1;
      if (update.type === 'agent-error') errors.push(update);
    });
    const lifecycle = {
      isBusy: (id: string) => runStore.hasActiveConversationRun(id),
      subscribe: async (id: string, onTerminal: () => void) =>
        runtime.subscribeToUpdates(id, update => {
          if (update.type === 'agent-done' || update.type === 'agent-error' || update.type === 'cancelled') onTerminal();
        }),
      onError: (error: unknown) => {
        errors.push(error);
      },
    };
    const wake = vi.fn(async (item: ConversationInboxDelivery, requestId: string) => {
      const root = await storage.getMessageById(item.targetConversationId, requestId);
      if (!root) throw new Error('missing snapshot root');
      await runtime.sendMessage({ conversationId: item.targetConversationId, definitionId: 'test-agent', message: root.content, requestId, turnId: requestId });
    });
    const config = { dataSource: database, storage, localNodeId: 'node', lifecycle, canAccessConversation: async () => true, wake };
    const inbox = new DesktopConversationInbox(config);
    context.conversationInbox = inbox;
    async function settled(expected: number) {
      await vi.waitFor(() => {
        expect(errors).toEqual([]);
        expect(terminals).toBe(expected);
      });
      // Flush coordinator timer and a possible incorrectly admitted extra model run.
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(errors).toEqual([]);
      expect(terminals).toBe(expected);
    }
    return { inbox, config, lifecycle, storage, messages, requests, wake, runtime, gate, entered, settled, errors };
  }

  it('leaves deliveries pending when the selected workflow has not opted into inbox wake', async () => {
    const f = await fixture();
    const inbox = new DesktopConversationInbox({ ...f.config, lifecycle: { ...f.lifecycle, acceptsInbox: async () => false } });
    await inbox.send(delivery);
    expect(f.wake).not.toHaveBeenCalled();
    expect(f.requests).toEqual([]);
    expect(f.messages.some(message => message.metadata?.conversationInbox !== undefined)).toBe(false);
    expect((await inbox.freeze({ conversationId: 'target', batchId: 'explicit-later' })).deliveries).toHaveLength(1);
  });

  it('coalesces concurrent idle deliveries into one reference root and one model request', async () => {
    const f = await fixture();
    await Promise.all([f.inbox.send(delivery), f.inbox.send({ ...delivery, deliveryId: 'later', messageIds: ['later-message'] })]);
    await vi.waitFor(() => {
      expect(f.errors).toEqual([]);
      expect(f.requests).toHaveLength(1);
    });
    expect(f.requests).toHaveLength(1);
    expect(JSON.stringify(f.requests[0])).toContain('Please investigate');
    expect(JSON.stringify(f.requests[0])).toContain('One more thing');
    expect(JSON.stringify(f.requests[0])).toContain('source-message');
    expect(f.messages.filter(message => message.conversationId === 'target' && message.role === 'user')).toHaveLength(1);
    expect(JSON.stringify(f.messages)).not.toContain('Process newly delivered');
    f.gate.resolve();
    await f.settled(1);
    await f.inbox.send(delivery);
    await f.inbox.restore(error => {
      throw error;
    });
    await f.settled(1);
    expect(f.requests).toHaveLength(1);
  });

  it.each([false, true])('consumes busy arrivals without an extra run (no inbox selector: %s)', async noInboxTemplate => {
    const f = await fixture({ toolBoundary: true, noInboxTemplate });
    await f.runtime.sendMessage({ conversationId: 'target', definitionId: 'test-agent', message: 'Work' });
    await vi.waitFor(() => {
      expect(f.errors).toEqual([]);
      expect(f.requests).toHaveLength(1);
    });
    await f.inbox.send(delivery);
    expect(f.wake).not.toHaveBeenCalled();
    f.gate.resolve();
    await f.settled(1);
    expect(f.requests).toHaveLength(2);
    expect(JSON.stringify(f.requests[1])).toContain('Please investigate');
    expect(f.wake).not.toHaveBeenCalled();
  });

  it('wakes exactly once for concurrent arrivals after the final model boundary', async () => {
    const f = await fixture();
    await f.runtime.sendMessage({ conversationId: 'target', definitionId: 'test-agent', message: 'Work' });
    await vi.waitFor(() => {
      expect(f.errors).toEqual([]);
      expect(f.requests).toHaveLength(1);
    });
    await Promise.all([f.inbox.send(delivery), f.inbox.send({ ...delivery, deliveryId: 'later', messageIds: ['later-message'] })]);
    expect(f.wake).not.toHaveBeenCalled();
    f.gate.resolve();
    await f.settled(2);
    expect(f.wake).toHaveBeenCalledTimes(1);
    expect(f.requests).toHaveLength(2);
    expect(JSON.stringify(f.requests[1])).toContain('One more thing');
  });

  it('does not strand a delivery when termination happens during the busy-state read', async () => {
    const f = await fixture();
    await f.runtime.sendMessage({ conversationId: 'target', definitionId: 'test-agent', message: 'Work' });
    await vi.waitFor(() => {
      expect(f.errors).toEqual([]);
      expect(f.requests).toHaveLength(1);
    });
    const originalIsBusy = f.lifecycle.isBusy;
    let first = true;
    f.lifecycle.isBusy = async id => {
      if (!first) return originalIsBusy(id);
      first = false;
      // Return a stale busy read after the subscribed terminal event has already fired.
      f.gate.resolve();
      await vi.waitFor(async () => {
        expect(await originalIsBusy(id)).toBe(false);
      });
      return true;
    };
    await f.inbox.send(delivery);
    await f.settled(2);
    expect(f.wake).toHaveBeenCalledTimes(1);
    expect(f.requests).toHaveLength(2);
    expect(JSON.stringify(f.requests[1])).toContain('Please investigate');
  });

  it('replays a claimed snapshot after a failed wake using the same durable identity', async () => {
    const f = await fixture();
    f.wake.mockRejectedValueOnce(new Error('temporarily unavailable'));
    await expect(f.inbox.send(delivery)).rejects.toThrow('temporarily unavailable');
    const restarted = new DesktopConversationInbox(f.config);
    await restarted.restore(error => {
      throw error;
    });
    await vi.waitFor(() => {
      expect(f.errors).toEqual([]);
      expect(f.requests).toHaveLength(1);
    });
    f.gate.resolve();
    await f.settled(1);
    expect(f.requests).toHaveLength(1);
    expect(f.wake.mock.calls[0][1]).toBe(f.wake.mock.calls[1][1]);
    expect(f.messages.filter(message => message.metadata?.conversationInbox)).toHaveLength(1);
  });

  it('recovers a frozen idle batch when the canonical root write failed', async () => {
    const f = await fixture();
    vi.spyOn(f.storage, 'appendLocalEventsAtomic').mockRejectedValueOnce(new Error('root write interrupted'));
    await expect(f.inbox.send(delivery)).rejects.toThrow('root write interrupted');
    expect(f.wake).not.toHaveBeenCalled();
    const restarted = new DesktopConversationInbox(f.config);
    await restarted.restore(error => {
      throw error;
    });
    await vi.waitFor(() => {
      expect(f.errors).toEqual([]);
      expect(f.requests).toHaveLength(1);
    });
    f.gate.resolve();
    await f.settled(1);
    expect(f.messages.filter(message => message.metadata?.conversationInbox)).toHaveLength(1);
    expect(JSON.stringify(f.requests[0])).toContain('Please investigate');
  });

  it('rejects conflicting delivery identities without scheduling another model request', async () => {
    const f = await fixture();
    await f.inbox.send(delivery);
    await expect(f.inbox.send({ ...delivery, messageIds: ['later-message'] })).rejects.toThrow('delivery_conflict');
    f.gate.resolve();
    await f.settled(1);
    expect(f.requests).toHaveLength(1);
  });
});
