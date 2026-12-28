/** Clock schedules belong to scheduledTaskManager. Task completion joins belong to Core. */
import { i18n } from '@services/libs/i18n';
import { t } from '@services/libs/i18n/placeholder';
import { z } from 'zod/v4';
import { defineDesktopTool } from './defineToolDefinition';
import { addTask, getActiveTasksForAgent, removeTaskScoped, type ScheduledTask, updateTaskScoped } from './scheduledTaskManager';

export const AlarmClockParameterSchema = z.object({}).meta({ title: t('EditAgent.ScheduledWakeup'), description: t('EditAgent.ScheduledWakeupDescription') });

export type AlarmClockParameter = z.infer<typeof AlarmClockParameterSchema>;

const scheduleId = z.string().trim().min(1).describe('Schedule ID returned by schedule-create or schedule-list.');
const name = z.string().trim().min(1).meta({
  title: t('Schema.AlarmClock.TaskNameTitle'),
  description: t('Schema.AlarmClock.TaskNameDescription'),
});
const message = z.string().meta({ title: t('EditAgent.ScheduleMessage'), description: t('Schema.AlarmClock.MessageDescription') });
const hour = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const activeHoursStart = hour.meta({ title: t('EditAgent.ActiveHoursStart'), description: t('Schema.AlarmClock.ActiveHoursStartDescription') });
const activeHoursEnd = hour.meta({ title: t('EditAgent.ActiveHoursEnd'), description: t('Schema.AlarmClock.ActiveHoursEndDescription') });

const once = z.strictObject({
  kind: z.literal('at'),
  wakeAtISO: z.iso.datetime({ offset: true, local: true }).meta({
    title: t('EditAgent.ScheduleDailyTime'),
    description: t('Schema.AlarmClock.WakeAtDescription'),
  }),
});
const recurring = z.strictObject({
  kind: z.literal('cron'),
  cronExpression: z.string().trim().min(1).meta({
    title: t('EditAgent.ScheduleCronExpr'),
    description: t('EditAgent.ScheduleCronHelp'),
  }),
  timezone: z.string().trim().min(1).optional().meta({
    title: t('EditAgent.ScheduleTimezone'),
    description: t('Schema.AlarmClock.TimezoneDescription'),
  }),
});
const createFields = {
  name: name.optional(),
  message: message.optional(),
  activeHoursStart: activeHoursStart.optional(),
  activeHoursEnd: activeHoursEnd.optional(),
};
const updateFields = {
  scheduleId,
  name: name.optional(),
  enabled: z.boolean().optional().meta({ title: t('Schema.AlarmClock.EnabledTitle'), description: t('Schema.AlarmClock.EnabledDescription') }),
  message: message.nullish(),
  activeHoursStart: activeHoursStart.nullish(),
  activeHoursEnd: activeHoursEnd.nullish(),
};

// Strict branches project to oneOf in both native model requests and tools.describe.
const scheduleTools = {
  'schedule-create': z.discriminatedUnion('kind', [once.extend(createFields), recurring.extend(createFields)])
    .refine(input => (input.activeHoursStart === undefined) === (input.activeHoursEnd === undefined), 'Provide both active hours or neither.')
    .meta({
      type: 'object',
      title: 'schedule-create',
      description: 'Wake this agent once at an ISO datetime or repeatedly with cron. Provide both active hours or neither. Returns scheduleId.',
    }),
  'schedule-list': z.strictObject({}).meta({
    title: 'schedule-list',
    description: 'List active and paused clock schedules for this agent on this device, including scheduleId and next run.',
  }),
  'schedule-update': z.xor([
    once.extend(updateFields),
    recurring.extend(updateFields),
    z.strictObject(updateFields).refine(input => Object.keys(input).length > 1, 'Provide at least one change.').meta({ minProperties: 2 }),
  ]).meta({
    type: 'object',
    title: 'schedule-update',
    description: 'Omit kind to keep the time, or replace the entire clock rule with at or cron (omitted timezone uses device time). ' +
      'Use enabled to pause or resume. Set message or both active hours to null to clear them.',
  }),
  'schedule-delete': z.strictObject({ scheduleId }).meta({
    title: 'schedule-delete',
    description: t('Schema.AlarmClock.RemoveDescription'),
  }),
};

function clockRule(input: z.infer<typeof once> | z.infer<typeof recurring>): ScheduledTask['schedule'] {
  return input.kind === 'at'
    ? { kind: 'at', wakeAtISO: input.wakeAtISO }
    : { kind: 'cron', expression: input.cronExpression, timezone: input.timezone };
}

function describeSchedule(task: ScheduledTask) {
  const { schedule } = task;
  return {
    scheduleId: task.id,
    name: task.name,
    kind: schedule.kind,
    ...(schedule.kind === 'at' ? { wakeAtISO: schedule.wakeAtISO } : { cronExpression: schedule.expression, timezone: schedule.timezone }),
    enabled: task.enabled,
    activeHoursStart: task.activeHoursStart,
    activeHoursEnd: task.activeHoursEnd,
    nextRunAt: task.nextRunAt,
    runCount: task.runCount,
  };
}

export const alarmClockDefinition = defineDesktopTool({
  toolId: 'alarmClock',
  displayName: t('EditAgent.ScheduledWakeup'),
  description: t('EditAgent.ScheduledWakeupDescription'),
  configSchema: AlarmClockParameterSchema,
  llmToolSchemas: scheduleTools,

  async onResponseComplete({ toolCall, executeToolCall, workflowContext }) {
    if (!toolCall?.found) return;
    const agentInstanceId = workflowContext.agent.id;
    const agentDefinitionId = workflowContext.agent.agentDefId;
    const scope = () => {
      const executionNodeId = workflowContext.localNodeId;
      if (!executionNodeId) throw new Error('local device identity is unavailable');
      return { agentInstanceId, agentDefinitionId, executionNodeId };
    };

    if (toolCall.toolId === 'schedule-create') {
      await executeToolCall('schedule-create', async (parameters, signal) => {
        const owner = scope();
        const task = await addTask({
          ...owner,
          originNodeId: owner.executionNodeId,
          name: parameters.name ?? i18n.t('EditAgent.ScheduledWakeup'),
          scheduleKind: parameters.kind,
          schedule: clockRule(parameters),
          payload: parameters.message ? { message: parameters.message } : undefined,
          activeHoursStart: parameters.activeHoursStart,
          activeHoursEnd: parameters.activeHoursEnd,
          createdBy: 'agent-tool',
          enabled: true,
        }, { signal });
        return { success: true, data: JSON.stringify(describeSchedule(task)) };
      });
    } else if (toolCall.toolId === 'schedule-list') {
      await executeToolCall('schedule-list', async () => {
        const { executionNodeId } = scope();
        const tasks = await getActiveTasksForAgent(agentInstanceId, { executionNodeIds: [executionNodeId] });
        const items = tasks.filter(task => task.agentDefinitionId === agentDefinitionId).map(describeSchedule);
        return { success: true, data: JSON.stringify({ items }) };
      });
    } else if (toolCall.toolId === 'schedule-update') {
      await executeToolCall('schedule-update', async (parameters, signal) => {
        const task = await updateTaskScoped({ ...scope(), taskId: parameters.scheduleId }, {
          ...('kind' in parameters && { schedule: clockRule(parameters) }),
          ...(parameters.name !== undefined && { name: parameters.name }),
          ...(parameters.enabled !== undefined && { enabled: parameters.enabled }),
          ...(parameters.message !== undefined && { payload: parameters.message === null ? null : { message: parameters.message } }),
          ...(parameters.activeHoursStart !== undefined && { activeHoursStart: parameters.activeHoursStart }),
          ...(parameters.activeHoursEnd !== undefined && { activeHoursEnd: parameters.activeHoursEnd }),
        }, { signal });
        return { success: true, data: JSON.stringify(describeSchedule(task)) };
      });
    } else if (toolCall.toolId === 'schedule-delete') {
      await executeToolCall('schedule-delete', async (parameters, signal) => {
        await removeTaskScoped({ ...scope(), taskId: parameters.scheduleId }, { signal });
        return { success: true, data: JSON.stringify({ scheduleId: parameters.scheduleId, deleted: true }) };
      });
    }
  },
});
