// @vitest-environment node
import { BackgroundTaskService, MemoryBackgroundTaskStore, type ToolExecutionResult } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';
import { alarmClockDefinition } from '../alarmClock';
import * as clock from '../scheduledTaskManager';

const schema = alarmClockDefinition.llmToolSchemas!['schedule-task'];

async function schedule(input: unknown, backgroundTasks?: BackgroundTaskService, localNodeId?: string) {
  const signal = new AbortController().signal;
  let result: ToolExecutionResult | undefined;
  await alarmClockDefinition.onResponseComplete?.({
    requestId: 'run',
    toolCall: { found: true, toolId: 'schedule-task', toolCallId: 'join-call' },
    workflowContext: { agent: { id: 'parent', agentDefId: 'profile' }, backgroundTasks, localNodeId },
    executeToolCall: async (name: string, execute: (parameters: ReturnType<typeof schema.parse>, signal: AbortSignal) => Promise<ToolExecutionResult>) => {
      expect(name).toBe('schedule-task');
      result = await execute(schema.parse(input), signal);
      return true;
    },
  } as never);
  return { result, signal };
}

describe('schedule-task', () => {
  it('joins only the selected tasks in order and resumes once, even when one has already failed', async () => {
    const deliver = vi.fn().mockResolvedValue(true);
    const tasks = new BackgroundTaskService({ store: new MemoryBackgroundTaskStore(), nodeId: 'desktop', deliver });
    const register = vi.spyOn(tasks, 'schedule');
    const input = { conversationId: 'parent', kind: 'agent' as const, label: 'review' };
    const first = await tasks.start(input, async () => ({ ok: false, summary: 'failed' }));
    const other = Promise.withResolvers<undefined>();
    const second = await tasks.start(input, async () => {
      await other.promise;
      return { ok: true, summary: 'other' };
    });
    const finish = Promise.withResolvers<undefined>();
    const third = await tasks.start(input, async () => {
      await finish.promise;
      return { ok: true, summary: 'done' };
    });
    await vi.waitFor(async () => {
      expect((await tasks.get('parent', first.taskId)).state).toBe('finished');
    });
    const afterTasks = [third.taskId, first.taskId];
    const { result, signal } = await schedule({ afterTasks: [...afterTasks, third.taskId], resume: 'Compare', yield: true }, tasks);
    expect(register).toHaveBeenCalledExactlyOnceWith({
      conversationId: 'parent',
      runId: 'run',
      toolCallId: 'join-call',
      afterTasks,
      resume: 'Compare',
      yield: true,
      signal,
    });
    expect(JSON.parse(result!.data!)).toEqual({ taskId: expect.any(String), state: 'active', revision: 1 });
    expect(tasks.consumeYield('parent', 'run')).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
    finish.resolve(undefined);
    await vi.waitFor(() => {
      expect(deliver).toHaveBeenCalledOnce();
    });
    expect(deliver.mock.calls[0][0]).toMatchObject({
      conversationId: 'parent',
      prompt: 'Compare',
      results: [{ taskId: third.taskId, result: { ok: true } }, { taskId: first.taskId, result: { ok: false } }],
    });
    expect((await tasks.get('parent', second.taskId)).state).toBe('active');
    other.resolve(undefined);
  });

  it('does not route joins to the clock when no background service is present', async () => {
    const { result } = await schedule({ afterTasks: ['a'], resume: 'Report' }, undefined, 'local');
    expect(result).toMatchObject({ success: false, error: 'Background tasks are unavailable' });
  });

  it.each([
    {},
    { afterTasks: [], resume: 'Report' },
    { afterTasks: [' '], resume: 'Report' },
    { afterTasks: ['a'] },
    { afterTasks: ['a'], resume: ' ' },
    { afterTasks: ['a'], resume: 'Report', conversationId: 'other' },
    { afterTasks: ['a'], resume: 'Report', kind: 'at', wakeAtISO: '2030-01-01T00:00:00Z' },
    { afterTasks: ['a'], resume: 'Report', timezone: 'UTC' },
    { kind: 'cron', cronExpression: '0 0 * * *', yield: true },
    { kind: 'at', cronExpression: '0 0 * * *' },
  ])('rejects incomplete or mixed requests: %j', parameters => {
    expect(() => schema.parse(parameters)).toThrow();
  });

  it.each([
    { kind: 'at', wakeAtISO: '2030-01-01T00:00:00Z' },
    { kind: 'cron', cronExpression: '0 0 * * *', timezone: 'UTC' },
  ])('preserves the desktop $kind clock path', async parameters => {
    const add = vi.spyOn(clock, 'addTask').mockResolvedValue({ id: 'clock' } as never);
    try {
      const { result } = await schedule({ ...parameters, message: 'Check in' }, undefined, 'local');
      expect(result?.success).toBe(true);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({
        agentInstanceId: 'parent',
        agentDefinitionId: 'profile',
        executionNodeId: 'local',
        scheduleKind: parameters.kind,
        payload: { message: 'Check in' },
      }));
    } finally {
      add.mockRestore();
    }
  });
});
