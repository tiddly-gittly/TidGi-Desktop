// @vitest-environment node
import { container } from '@services/container';
import { BackgroundTaskService, MemoryBackgroundTaskStore, runChildAgentConfigSchema, type ToolExecutionResult, toolSchemaToJsonSchema } from 'memeloop';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentInstanceService } from '../../index';
import { runChildAgentDefinition } from '../spawnAgent';

const childService = {
  createAgent: vi.fn(),
  getAgentMetadata: vi.fn(),
  updateAgent: vi.fn(),
  executeLocalAgentMessage: vi.fn(),
  getAgentStorageFullContentMessagePage: vi.fn(),
};

const schema = runChildAgentDefinition.llmToolSchemas!['agent-delegate'];
type SpawnParameters = ReturnType<typeof schema.parse>;

async function spawn(
  signal: AbortSignal,
  timeoutMs?: number,
  backgroundTasks?: BackgroundTaskService,
  options: Partial<SpawnParameters> = {},
  toolCallId = 'call',
): Promise<ToolExecutionResult | undefined> {
  let result: ToolExecutionResult | undefined;
  await runChildAgentDefinition.onResponseComplete?.({
    requestId: 'parent-run',
    toolCall: { found: true, toolId: 'agent-delegate', toolCallId },
    workflowContext: { agent: { id: 'parent' }, operationSignal: signal, backgroundTasks },
    config: { defaultTimeoutMs: timeoutMs },
    executeToolCall: async (
      name: string,
      executor: (parameters: SpawnParameters, signal: AbortSignal) => Promise<ToolExecutionResult>,
    ) => {
      expect(name).toBe('agent-delegate');
      result = await executor(schema.parse({ prompt: 'Summarize the supplied notes', context: 'A short note', ...options }), signal);
      return true;
    },
  } as never);
  return result;
}

describe('agent-delegate', () => {
  beforeEach(() => {
    vi.spyOn(container, 'get').mockReturnValue(childService);
    childService.createAgent.mockImplementation(async (_definition: string, { id = 'child' }) => ({ id }));
    childService.getAgentMetadata.mockImplementation(async (id: string) => id === 'parent' ? { id, agentDefId: 'definition' } : { id, name: 'Generated summary title' });
    childService.updateAgent.mockResolvedValue(undefined);
    childService.executeLocalAgentMessage.mockResolvedValue({ state: 'completed', turnId: 'child-turn' });
    childService.getAgentStorageFullContentMessagePage.mockResolvedValue({
      items: [{ messageId: 'child-answer', role: 'assistant', turnId: 'child-turn', content: 'Summary' }],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('advertises only the portable local delegate contract and does not dispatch the old name', async () => {
    expect(runChildAgentDefinition.toolId).toBe('agent-delegate');
    expect(Object.keys(runChildAgentDefinition.llmToolSchemas!)).toEqual(['agent-delegate']);
    const parameters = toolSchemaToJsonSchema(schema);
    expect(parameters).toMatchObject({ required: ['prompt'], additionalProperties: false });
    expect(parameters.properties).toEqual(runChildAgentConfigSchema.properties);
    for (const extra of [{ nodeId: 'other' }, { conversationId: 'parent' }, { runId: 'replay' }, { profileId: ' ' }, { background: { yield: true } }]) {
      expect(schema.safeParse({ prompt: 'Do this', ...extra }).success).toBe(false);
    }
    const executeToolCall = vi.fn();
    await runChildAgentDefinition.onResponseComplete?.({ toolCall: { found: true, toolId: 'runChildAgent' }, executeToolCall } as never);
    expect(executeToolCall).not.toHaveBeenCalled();
  });

  it('requires an explicit profile when no parent definition is bound', async () => {
    childService.getAgentMetadata.mockResolvedValue(undefined);
    const signal = new AbortController().signal;
    expect(await spawn(signal)).toMatchObject({ success: false, error: expect.stringContaining('profileId') });
    expect(childService.createAgent).not.toHaveBeenCalled();
    const result = await spawn(signal, undefined, undefined, { profileId: '  reviewer  ', prompt: '  Review  ', context: '', background: false });
    expect(result?.success).toBe(true);
    expect(childService.createAgent).toHaveBeenCalledWith('reviewer', expect.objectContaining({ initialTitle: 'Review' }));
    expect(childService.executeLocalAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ message: 'Review' }), { signal });
  });

  it('never silently turns requested background work into a foreground child', async () => {
    const result = await spawn(new AbortController().signal, undefined, undefined, { background: true });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Background tasks are unavailable') });
    expect(childService.createAgent).not.toHaveBeenCalled();
  });

  it('returns independent receipts, survives parent cancellation and saves only the delegated answers without waking the parent', async () => {
    const parent = new AbortController();
    const deliver = vi.fn().mockResolvedValue(true);
    const tasks = new BackgroundTaskService({ nodeId: 'desktop', store: new MemoryBackgroundTaskStore(), deliver });
    const start = vi.spyOn(tasks, 'start');
    const finish = Promise.withResolvers<undefined>();
    childService.executeLocalAgentMessage.mockImplementation(async ({ provenance }: { provenance: { conversationId: string; turnId: string } }) => {
      await finish.promise;
      return { ...provenance, state: 'completed' };
    });
    childService.getAgentStorageFullContentMessagePage.mockImplementation(async (id: string) => {
      const { turnId } = childService.executeLocalAgentMessage.mock.calls.find(([request]) => request.provenance.conversationId === id)![0].provenance;
      return {
        items: [
          { role: 'assistant', turnId, content: 'Progress', toolCalls: [{}] },
          { role: 'assistant', turnId, content: 'Final answer', messageId: `answer:${id}` },
          { role: 'assistant', turnId: 'later-turn', content: 'Unrelated', messageId: 'later' },
        ],
      };
    });
    const calls = ['a', 'b', 'c'];
    const results = await Promise.all(calls.map(id => spawn(parent.signal, undefined, tasks, { profileId: 'reviewer' }, id)));
    const receipts = results.map(result => JSON.parse(result!.data!) as { taskId: string; resourceRef: string });
    expect(new Set(receipts.map(item => item.taskId)).size).toBe(3);
    expect(new Set(receipts.map(item => item.resourceRef)).size).toBe(3);
    expect(start.mock.calls.map(([input]) => input.toolCallId)).toEqual(calls);
    expect(start.mock.calls[0][0]).toMatchObject({
      conversationId: 'parent',
      runId: 'parent-run',
      background: true,
      signal: parent.signal,
      kind: 'agent',
    });
    const replay = await spawn(parent.signal, undefined, tasks, { profileId: 'reviewer' }, 'a');
    expect(JSON.parse(replay!.data!)).toEqual(receipts[0]);
    expect(childService.createAgent).toHaveBeenCalledTimes(3);
    parent.abort();
    for (const [request, { signal }] of childService.executeLocalAgentMessage.mock.calls) {
      expect(request.provenance.definitionId).toBe('reviewer');
      expect(signal.aborted).toBe(false);
      expect(signal).not.toBe(parent.signal);
    }
    finish.resolve(undefined);
    for (const { taskId, resourceRef: childConversationId } of receipts) {
      expect(taskId).not.toBe(childConversationId);
      await vi.waitFor(async () => {
        expect(await tasks.get('parent', taskId)).toMatchObject({
          state: 'finished',
          childConversationId,
          result: { ok: true, summary: 'Final answer', detailRef: `answer:${childConversationId}` },
        });
      });
    }
    expect(deliver).not.toHaveBeenCalled();
  });

  it('does not create a child if a requested resume cannot be registered', async () => {
    const tasks = new BackgroundTaskService({ nodeId: 'desktop', store: new MemoryBackgroundTaskStore() });
    const result = await spawn(new AbortController().signal, undefined, tasks, { background: { resume: 'Report', yield: true } });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('background_resume_unavailable') });
    expect(childService.createAgent).not.toHaveBeenCalled();
  });

  it('cancels the accepted child through its task signal without stopping the parent', async () => {
    const tasks = new BackgroundTaskService({ nodeId: 'desktop', store: new MemoryBackgroundTaskStore() });
    const parent = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    childService.executeLocalAgentMessage.mockImplementation((_request, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        started.resolve(signal);
        signal.addEventListener('abort', () => {
          reject(signal.reason as Error);
        }, { once: true });
      })
    );
    const result = await spawn(parent.signal, undefined, tasks, { background: true });
    const { taskId } = JSON.parse(result!.data!) as { taskId: string };
    const child = await started.promise;
    expect(await tasks.cancel('parent', taskId)).toMatchObject({ state: 'cancelled' });
    expect(child.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
    expect(childService.getAgentStorageFullContentMessagePage).not.toHaveBeenCalled();
  });

  it.each([
    { role: 'assistant', toolCalls: [{}] },
    { role: 'assistant', parts: [{ type: 'tool-call' }] },
    { role: 'assistant', metadata: { isComplete: false } },
    { role: 'tool' },
  ])('does not publish progress as a final answer: %j', last => {
    childService.getAgentStorageFullContentMessagePage.mockResolvedValue({
      items: [
        { role: 'assistant', turnId: 'child-turn', content: 'Draft' },
        { ...last, turnId: 'child-turn', content: 'Progress' },
      ],
    });
    return expect(spawn(new AbortController().signal)).resolves.toMatchObject({ success: false, error: expect.stringContaining('No final answer') });
  });

  it('follows the pinned cursor past later turns to the delegated answer', async () => {
    childService.getAgentStorageFullContentMessagePage.mockResolvedValueOnce({
      items: [{ role: 'assistant', turnId: 'later', content: 'Another turn' }],
      revision: 'snapshot',
      hasMoreBefore: true,
      startCursor: { messageId: 'before' },
    });
    const result = await spawn(new AbortController().signal);
    expect(JSON.parse(result!.data!)).toMatchObject({ summary: 'Summary', conversationRef: { messageId: 'child-answer' } });
    expect(childService.getAgentStorageFullContentMessagePage).toHaveBeenLastCalledWith(
      'child',
      expect.objectContaining({ expectedRevision: 'snapshot', before: { messageId: 'before' } }),
    );
  });

  it('uses the caller signal and waits for the answer when explicitly foregrounded', async () => {
    const tasks = new BackgroundTaskService({ nodeId: 'desktop', store: new MemoryBackgroundTaskStore() });
    const signal = new AbortController().signal;
    const result = await spawn(signal, undefined, tasks, { background: false });
    expect(JSON.parse(result!.data!)).toMatchObject({ summary: 'Summary', conversationRef: { messageId: 'child-answer' } });
    expect(childService.executeLocalAgentMessage.mock.calls[0][1].signal).toBe(signal);
    expect((await tasks.list('parent')).items).toEqual([]);
  });

  it('returns the completed child output and execution identity', async () => {
    const signal = new AbortController().signal;
    expect(await spawn(signal)).toEqual({
      success: true,
      data: JSON.stringify({ summary: 'Summary', conversationRef: { conversationId: 'child', title: 'Generated summary title', messageId: 'child-answer' } }),
      metadata: { childAgentId: 'child', state: 'completed', turnId: 'child-turn' },
    });
    expect(childService.createAgent).toHaveBeenCalledWith('definition', { isUserInitiated: false, initialTitle: 'Summarize the supplied notes' });
    expect(childService.updateAgent).not.toHaveBeenCalled();
    expect(childService.executeLocalAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        provenance: expect.objectContaining({ conversationId: 'child', definitionId: 'definition' }),
        message: 'Summarize the supplied notes\n\n<context>\nA short note\n</context>',
      }),
      { signal },
    );
  });

  it('keeps the result reference intact when the child answer exceeds the plugin string limit', async () => {
    childService.getAgentStorageFullContentMessagePage.mockResolvedValue({
      items: [{ messageId: 'long-answer', role: 'assistant', turnId: 'child-turn', content: '\n'.repeat(40_000) }],
    });
    const result = await spawn(new AbortController().signal);
    expect(result?.data?.length).toBeLessThan(32_000);
    expect(JSON.parse(result!.data!)).toMatchObject({ conversationRef: { conversationId: 'child', title: 'Generated summary title', messageId: 'long-answer' } });
  });

  it('forwards parent cancellation during execution with its original reason', async () => {
    const parent = new AbortController();
    const reason = new Error('User stopped the parent');
    const started = Promise.withResolvers<undefined>();
    const unsubscribeSteps = vi.fn();
    const unsubscribeStatus = vi.fn();
    const handle = { conversationId: 'child', runId: 'child-run' };
    const runtime = {
      subscribeToUpdates: vi.fn().mockReturnValueOnce(unsubscribeSteps).mockReturnValueOnce(unsubscribeStatus),
      sendMessage: vi.fn().mockResolvedValue(handle),
      getRunStatus: vi.fn(async () => {
        started.resolve(undefined);
        return { ...handle, state: 'running' };
      }),
      cancelRun: vi.fn().mockResolvedValue(undefined),
    };
    const service = Object.create(AgentInstanceService.prototype) as AgentInstanceService;
    const updateStatus = vi.fn().mockResolvedValue(undefined);
    Object.assign(service, {
      deviceNetworkService: { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'local' }) },
      agentDefinitionService: { getAgentDef: vi.fn().mockResolvedValue({ id: 'definition' }) },
      getAgentMetadata: vi.fn().mockResolvedValue({ id: 'child', agentDefId: 'definition', volatile: true }),
      getAgentMessage: vi.fn().mockResolvedValue(undefined),
      createAgentDeviceRpcRunTurn: vi.fn().mockResolvedValue({ conversationId: 'child', definitionId: 'definition' }),
      captureBeforeTurnCommitMap: vi.fn().mockResolvedValue({}),
      updateAgentStatusBestEffort: updateStatus,
      getDurableAgentRuntime: vi.fn().mockResolvedValue(runtime),
      activeDurableRunIds: new Map(),
    });
    childService.executeLocalAgentMessage.mockImplementation(
      service.executeLocalAgentMessage.bind(service),
    );

    const result = spawn(parent.signal);
    await started.promise;
    const childSignal = childService.executeLocalAgentMessage.mock.calls[0][1].signal as AbortSignal;
    expect(childSignal.aborted).toBe(false);
    parent.abort(reason);

    expect(await result).toEqual({ success: false, error: 'Failed to run child agent: User stopped the parent' });
    expect(childSignal.aborted).toBe(true);
    expect(childSignal.reason).toBe(reason);
    expect(runtime.cancelRun).toHaveBeenCalledExactlyOnceWith('child-run');
    expect(updateStatus).toHaveBeenLastCalledWith('child', expect.objectContaining({ state: 'canceled' }));
    expect(unsubscribeSteps).toHaveBeenCalledOnce();
    expect(unsubscribeStatus).toHaveBeenCalledOnce();
    expect(childService.getAgentStorageFullContentMessagePage).not.toHaveBeenCalled();
  });

  it('retains the child timeout while its parent continues', async () => {
    const parent = new AbortController();
    const timeout = new AbortController();
    const reason = new DOMException('The operation timed out', 'TimeoutError');
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    const started = Promise.withResolvers<undefined>();
    let childSignal: AbortSignal | undefined;
    childService.executeLocalAgentMessage.mockImplementation(
      (_request: unknown, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          childSignal = signal;
          signal.addEventListener('abort', () => {
            reject(signal.reason as Error);
          }, { once: true });
          started.resolve(undefined);
        }),
    );

    const result = spawn(parent.signal, 45000);
    await started.promise;
    timeout.abort(reason);

    expect(await result).toEqual({ success: false, error: 'Failed to run child agent: The operation timed out' });
    expect(AbortSignal.timeout).toHaveBeenCalledWith(45000);
    expect(childSignal?.reason).toBe(reason);
    expect(parent.signal.aborted).toBe(false);
    expect(childService.getAgentStorageFullContentMessagePage).not.toHaveBeenCalled();
  });

  it('skips child creation when the parent has already stopped', async () => {
    const parent = new AbortController();
    parent.abort();

    expect(await spawn(parent.signal)).toBeUndefined();
    expect(childService.createAgent).not.toHaveBeenCalled();
  });

  it.each(['createAgent'] as const)('observes cancellation while awaiting %s before dispatch', async (preparation) => {
    const parent = new AbortController();
    const ready = Promise.withResolvers<undefined>();
    const pending = Promise.withResolvers<{ id: string }>();
    childService[preparation].mockImplementation(() => {
      ready.resolve(undefined);
      return pending.promise;
    });
    const result = spawn(parent.signal);
    await ready.promise;
    parent.abort(new Error('Stopped during preparation'));
    pending.resolve({ id: 'child' });

    expect(await result).toEqual({ success: false, error: 'Failed to run child agent: Stopped during preparation' });
    expect(childService.executeLocalAgentMessage).not.toHaveBeenCalled();
  });
});
