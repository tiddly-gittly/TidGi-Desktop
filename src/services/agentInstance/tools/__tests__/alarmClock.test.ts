// @vitest-environment node
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { ScheduledTaskEntity } from '@services/database/schema/agent';
import type { ScheduledTask, ToolExecutionResult, ToolHandlerContext, ToolSchema } from 'memeloop';
import { DataSource } from 'typeorm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { alarmClockDefinition } from '../alarmClock';
import * as clock from '../scheduledTaskManager';

const schemas = alarmClockDefinition.llmToolSchemas!;
const owner = { agentInstanceId: 'parent', agentDefinitionId: 'profile', executionNodeId: 'local' };
const scope = { ...owner, taskId: 'clock' };
const at = { kind: 'at', wakeAtISO: '2030-01-01T09:00:00+08:00' } as const;
const cron = { kind: 'cron', cronExpression: '0 9 * * *', timezone: 'Asia/Shanghai' } as const;
const savedCron = { kind: 'cron', expression: cron.cronExpression, timezone: cron.timezone } as const;
const task: ScheduledTask = {
  ...owner,
  originNodeId: 'local',
  id: 'clock',
  name: 'Report',
  schedule: at,
  enabled: true,
  state: 'active',
  nextRunAt: at.wakeAtISO,
  runCount: 0,
};

async function invoke(toolId: keyof typeof schemas, input: unknown, localNodeId = 'local') {
  const signal = new AbortController().signal;
  let result: ToolExecutionResult | undefined;
  await alarmClockDefinition.onResponseComplete?.({
    requestId: 'run',
    toolCall: { found: true, toolId, toolCallId: 'call' },
    workflowContext: { agent: { id: 'parent', agentDefId: 'profile' }, localNodeId },
    executeToolCall: async (id: string, execute: (parameters: unknown, signal: AbortSignal) => Promise<ToolExecutionResult>) => {
      expect(id).toBe(toolId);
      result = await execute(schemas[toolId].parse(input), signal);
      return true;
    },
  } as never);
  expect(result?.success).toBe(true);
  return { data: JSON.parse(result!.data!) as unknown, signal };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('alarmClock', () => {
  it('publishes only the four clock calls, with strict alternatives visible to the model', async () => {
    const registerModelTool = vi.fn<ToolHandlerContext<ToolSchema>['registerModelTool']>();
    await alarmClockDefinition.onProcessPrompts?.({ registerModelTool } as never);
    expect(alarmClockDefinition.toolId).toBe('alarmClock');
    const expected = ['schedule-create', 'schedule-list', 'schedule-update', 'schedule-delete'];
    expect(Object.keys(schemas)).toEqual(expected);
    expect(registerModelTool.mock.calls.map(([tool]) => tool.name)).toEqual(expected);
    expect(JSON.stringify(registerModelTool.mock.calls)).not.toMatch(/afterTasks|schedule-task|list-schedules|"taskId"|"yield"/u);
    for (const toolId of ['schedule-create', 'schedule-update']) {
      const schema = registerModelTool.mock.calls.find(([tool]) => tool.name === toolId)![0].inputSchema as {
        type: string;
        oneOf: Array<{ properties: Record<string, unknown> }>;
      };
      const requiredId = toolId === 'schedule-update' ? ['scheduleId'] : [];
      expect(schema.type).toBe('object');
      expect(schema.oneOf).toHaveLength(toolId === 'schedule-create' ? 2 : 3);
      const [once, recurring, patch] = schema.oneOf;
      expect(once).toMatchObject({
        required: expect.arrayContaining(['kind', 'wakeAtISO', ...requiredId]),
        properties: { kind: { const: 'at' } },
        additionalProperties: false,
      });
      expect(once.properties).not.toHaveProperty('cronExpression');
      expect(once.properties).not.toHaveProperty('timezone');
      expect(recurring).toMatchObject({
        required: expect.arrayContaining(['kind', 'cronExpression', ...requiredId]),
        properties: { kind: { const: 'cron' }, timezone: { type: 'string' } },
        additionalProperties: false,
      });
      expect(recurring.properties).not.toHaveProperty('wakeAtISO');
      if (patch) {
        expect(patch).toMatchObject({ minProperties: 2, required: ['scheduleId'], additionalProperties: false });
        expect(patch.properties).not.toHaveProperty('kind');
      }
    }
  });

  it.each([
    {},
    { afterTasks: ['a'], resume: 'Report', yield: true },
    { kind: 'at' },
    { kind: 'cron' },
    { ...at, cronExpression: cron.cronExpression },
    { ...at, timezone: 'UTC' },
    { ...cron, wakeAtISO: at.wakeAtISO },
    { ...at, wakeAtISO: 'bad date' },
    { ...cron, cronExpression: ' ' },
    { ...cron, yield: true },
    { ...at, agentInstanceId: 'other' },
    { ...cron, activeHoursStart: '25:00', activeHoursEnd: '15:00' },
  ])('rejects incomplete or mixed create and update rules: %j', input => {
    expect(schemas['schedule-create'].safeParse(input).success).toBe(false);
    expect(schemas['schedule-update'].safeParse({ scheduleId: 'clock', ...input }).success).toBe(false);
  });

  it('does not silently accept old IDs, join fields, or partial clock replacements', () => {
    expect(schemas['schedule-list'].safeParse({ afterTasks: ['a'] }).success).toBe(false);
    expect(schemas['schedule-create'].safeParse({ ...at, activeHoursStart: '08:00' }).success).toBe(false);
    for (const id of ['schedule-delete', 'schedule-update'] as const) {
      expect(schemas[id].safeParse({ taskId: 'clock', enabled: false }).success).toBe(false);
      expect(schemas[id].safeParse({ scheduleId: 'clock', taskId: 'other' }).success).toBe(false);
    }
    for (const input of [{ timezone: 'UTC' }, { wakeAtISO: at.wakeAtISO }, { cronExpression: '0 9 * * *' }, { enabled: true, resume: 'x' }]) {
      expect(schemas['schedule-update'].safeParse({ scheduleId: 'clock', ...input }).success).toBe(false);
    }
  });

  it.each([
    { rule: at, stored: at },
    { rule: cron, stored: savedCron },
  ])('maps $rule.kind to the existing persisted shape on creation and time replacement', async ({ rule, stored }) => {
    const row = { ...task, schedule: stored };
    const add = vi.spyOn(clock, 'addTask').mockResolvedValue(row);
    const update = vi.spyOn(clock, 'updateTaskScoped').mockResolvedValue(row);
    const fields = { name: 'Report', message: 'Check in', activeHoursStart: '08:00', activeHoursEnd: '17:00' };
    const created = await invoke('schedule-create', { ...rule, ...fields });
    expect(add).toHaveBeenCalledExactlyOnceWith({
      ...owner,
      originNodeId: 'local',
      createdBy: 'agent-tool',
      enabled: true,
      name: 'Report',
      scheduleKind: rule.kind,
      schedule: stored,
      payload: { message: 'Check in' },
      activeHoursStart: '08:00',
      activeHoursEnd: '17:00',
    }, { signal: created.signal });
    expect(created.data).toMatchObject({ scheduleId: task.id, ...rule });
    expect(created.data).not.toHaveProperty('taskId');
    const updated = await invoke('schedule-update', { scheduleId: task.id, ...rule, name: 'Renamed', enabled: true });
    expect(update).toHaveBeenCalledExactlyOnceWith(scope, { schedule: stored, name: 'Renamed', enabled: true }, { signal: updated.signal });
    expect(updated.data).toMatchObject({ scheduleId: task.id, ...rule, nextRunAt: task.nextRunAt });
  });

  it('preserves omitted settings, including time and paused state, and supports explicit clears', async () => {
    const update = vi.spyOn(clock, 'updateTaskScoped').mockResolvedValue({ ...task, state: 'paused', enabled: false });
    const edit = await invoke('schedule-update', { scheduleId: task.id, message: 'New message' });
    expect(update).toHaveBeenCalledWith(scope, { payload: { message: 'New message' } }, { signal: edit.signal });
    const pause = await invoke('schedule-update', { scheduleId: task.id, enabled: false, message: null, activeHoursStart: null, activeHoursEnd: null });
    expect(update).toHaveBeenLastCalledWith(scope, { enabled: false, payload: null, activeHoursStart: null, activeHoursEnd: null }, { signal: pause.signal });
    expect(pause.data).toMatchObject({ scheduleId: task.id, enabled: false, ...at });
  });

  it('lists the local profile’s schedules with public IDs and deletes only by the full internal scope', async () => {
    const list = vi.spyOn(clock, 'getActiveTasksForAgent').mockResolvedValue([
      { ...task, schedule: savedCron, enabled: false, state: 'paused' },
      { ...task, id: 'hidden', agentDefinitionId: 'other' },
    ]);
    const remove = vi.spyOn(clock, 'removeTaskScoped').mockResolvedValue(undefined);
    const { data } = await invoke('schedule-list', {});
    expect(list).toHaveBeenCalledExactlyOnceWith('parent', { executionNodeIds: ['local'] });
    expect(data).toEqual({
      items: [{ scheduleId: task.id, name: task.name, ...cron, enabled: false, nextRunAt: task.nextRunAt, runCount: 0 }],
    });
    const deleted = await invoke('schedule-delete', { scheduleId: task.id });
    expect(remove).toHaveBeenCalledExactlyOnceWith(scope, { signal: deleted.signal });
    expect(deleted.data).toEqual({ scheduleId: task.id, deleted: true });
    list.mockResolvedValue([]);
    expect((await invoke('schedule-list', {})).data).toEqual({ items: [] });
  });

  it('fails closed without a device identity and never handles completion or obsolete tool calls', async () => {
    const add = vi.spyOn(clock, 'addTask').mockResolvedValue(task);
    await expect(invoke('schedule-create', at, '')).rejects.toThrow('local device identity');
    expect(add).not.toHaveBeenCalled();
    const executeToolCall = vi.fn();
    for (const toolId of ['background-task-on-finish', 'schedule-task', 'list-schedules', 'remove-schedule', 'update-schedule']) {
      await alarmClockDefinition.onResponseComplete?.({
        workflowContext: { agent: { id: 'parent', agentDefId: 'profile' } },
        toolCall: { found: true, toolId },
        executeToolCall,
      } as never);
    }
    expect(executeToolCall).not.toHaveBeenCalled();
  });

  it('replans a persisted clock and preserves the ID, owner and paused state through rule changes', async () => {
    const database = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [ScheduledTaskEntity],
      synchronize: true,
    }).initialize();
    try {
      const repository = database.getRepository(ScheduledTaskEntity);
      const service = { getAgentMetadata: vi.fn().mockResolvedValue({ agentDefId: owner.agentDefinitionId }) };
      clock.initScheduledTaskManager(repository, service as unknown as IAgentInstanceService, async () => ({ peerId: owner.executionNodeId }));
      const wakeAtISO = new Date(Date.now() + 3_600_000).toISOString();
      const created = await invoke('schedule-create', { kind: 'at', wakeAtISO, name: 'Report', message: 'Original' });
      const { scheduleId } = created.data as { scheduleId: string };
      expect(created.data).toMatchObject({ nextRunAt: wakeAtISO });
      const read = () => repository.findOneByOrFail({ id: scheduleId });
      const moved = new Date(Date.now() + 7_200_000).toISOString();
      await invoke('schedule-update', { scheduleId, kind: 'at', wakeAtISO: moved });
      expect(await read()).toMatchObject({ ...owner, scheduleKind: 'at', nextRunAt: new Date(moved), payload: { message: 'Original' } });
      await invoke('schedule-update', { scheduleId, enabled: false });
      await invoke('schedule-update', { scheduleId, ...cron });
      expect(await read()).toMatchObject({ ...owner, enabled: false, state: 'paused', scheduleKind: 'cron', schedule: savedCron });
      expect((await invoke('schedule-list', {})).data).toMatchObject({ items: [{ scheduleId, ...cron, enabled: false }] });
      await invoke('schedule-update', { scheduleId, enabled: true });
      expect(await read()).toMatchObject({ state: 'active', nextRunAt: expect.any(Date), schedule: savedCron });
      await invoke('schedule-delete', { scheduleId });
      expect(await read()).toMatchObject({ ...owner, enabled: false, state: 'cancelled' });
      expect((await invoke('schedule-list', {})).data).toEqual({ items: [] });
    } finally {
      clock.stopAllScheduledTasks();
      await database.destroy();
    }
  });
});
