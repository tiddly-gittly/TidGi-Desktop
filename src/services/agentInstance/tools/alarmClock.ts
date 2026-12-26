/** Clock schedules belong to scheduledTaskManager. Task completion joins belong to Core. */
import { i18n } from '@services/libs/i18n';
import { t } from '@services/libs/i18n/placeholder';
import { z } from 'zod/v4';
import { defineDesktopTool } from './defineToolDefinition';
import { addTask, getActiveTasksForAgent, removeTaskScoped, updateTaskScoped } from './scheduledTaskManager';

export const AlarmClockParameterSchema = z.object({}).meta({ title: t('EditAgent.ScheduledWakeup'), description: t('EditAgent.ScheduledWakeupDescription') });

export type AlarmClockParameter = z.infer<typeof AlarmClockParameterSchema>;

// ─── schedule-task / list-schedules / remove-schedule / update-schedule ──────

const ScheduleTaskToolSchema = z.strictObject({
  afterTasks: z.array(z.string().trim().min(1)).min(1).max(128).optional().meta({
    description: 'Resume once after all listed background tasks in this conversation have ended, including failures and cancellations. Do not specify a clock schedule.',
  }),
  resume: z.string().trim().min(1).max(4096).optional().meta({ description: 'Required continuation prompt for afterTasks.' }),
  yield: z.boolean().optional().meta({ description: 'With afterTasks, yield the current turn after the registration succeeds.' }),
  kind: z.enum(['at', 'cron']).optional().meta({
    title: t('EditAgent.ScheduleMode'),
    description: t('Schema.AlarmClock.KindDescription'),
  }),
  wakeAtISO: z.string().optional().meta({
    title: t('EditAgent.ScheduleDailyTime'),
    description: t('Schema.AlarmClock.WakeAtDescription'),
  }),
  cronExpression: z.string().optional().meta({
    title: t('EditAgent.ScheduleCronExpr'),
    description: t('EditAgent.ScheduleCronHelp'),
  }),
  timezone: z.string().optional().meta({
    title: t('EditAgent.ScheduleTimezone'),
    description: t('Schema.AlarmClock.TimezoneDescription'),
  }),
  message: z.string().optional().meta({
    title: t('EditAgent.ScheduleMessage'),
    description: t('Schema.AlarmClock.MessageDescription'),
  }),
  activeHoursStart: z.string().optional().meta({
    title: t('EditAgent.ActiveHoursStart'),
    description: t('Schema.AlarmClock.ActiveHoursStartDescription'),
  }),
  activeHoursEnd: z.string().optional().meta({
    title: t('EditAgent.ActiveHoursEnd'),
    description: t('Schema.AlarmClock.ActiveHoursEndDescription'),
  }),
  name: z.string().optional().meta({
    title: t('Schema.AlarmClock.TaskNameTitle'),
    description: t('Schema.AlarmClock.TaskNameDescription'),
  }),
}).refine(parameters => {
  if (parameters.afterTasks) {
    return parameters.resume !== undefined && Object.keys(parameters).every(key => ['afterTasks', 'resume', 'yield'].includes(key));
  }
  if (parameters.resume !== undefined || parameters.yield !== undefined) return false;
  if (parameters.kind === 'at') return !!parameters.wakeAtISO?.trim() && parameters.cronExpression === undefined;
  return parameters.kind === 'cron' && !!parameters.cronExpression?.trim() && parameters.wakeAtISO === undefined;
}, { message: 'Use exactly one of: afterTasks + resume (optional yield), kind "at" + wakeAtISO, or kind "cron" + cronExpression.' }).meta({
  title: 'schedule-task',
  description: 'Schedule a wake by time (at or cron), or resume once after selected background tasks finish (afterTasks + resume).',
});

const ListSchedulesToolSchema = z.object({}).meta({
  title: 'list-schedules',
  description: t('Schema.AlarmClock.ListDescription'),
});

const RemoveScheduleToolSchema = z.object({
  taskId: z.string().meta({
    title: t('Schema.AlarmClock.TaskIdTitle'),
    description: t('Schema.AlarmClock.TaskIdDescription'),
  }),
}).meta({
  title: 'remove-schedule',
  description: t('Schema.AlarmClock.RemoveDescription'),
});

const UpdateScheduleToolSchema = z.object({
  taskId: z.string().meta({
    title: t('Schema.AlarmClock.TaskIdTitle'),
    description: t('Schema.AlarmClock.TaskIdDescription'),
  }),
  enabled: z.boolean().optional().meta({
    title: t('Schema.AlarmClock.EnabledTitle'),
    description: t('Schema.AlarmClock.EnabledDescription'),
  }),
  message: z.string().optional().meta({
    title: t('EditAgent.ScheduleMessage'),
    description: t('Schema.AlarmClock.MessageDescription'),
  }),
  activeHoursStart: z.string().optional().meta({ title: t('EditAgent.ActiveHoursStart'), description: t('Schema.AlarmClock.ActiveHoursStartDescription') }),
  activeHoursEnd: z.string().optional().meta({ title: t('EditAgent.ActiveHoursEnd'), description: t('Schema.AlarmClock.ActiveHoursEndDescription') }),
}).meta({
  title: 'update-schedule',
  description: t('Schema.AlarmClock.UpdateDescription'),
});

// ─── Tool definition ──────────────────────────────────────────────────────────

const scheduleTools = {
  'schedule-task': ScheduleTaskToolSchema,
  'list-schedules': ListSchedulesToolSchema,
  'remove-schedule': RemoveScheduleToolSchema,
  'update-schedule': UpdateScheduleToolSchema,
};

export const alarmClockDefinition = defineDesktopTool({
  toolId: 'alarmClock',
  displayName: t('EditAgent.ScheduledWakeup'),
  description: t('EditAgent.ScheduledWakeupDescription'),
  configSchema: AlarmClockParameterSchema,
  llmToolSchemas: scheduleTools,

  async onResponseComplete({ toolCall, executeToolCall, workflowContext, requestId }) {
    if (!toolCall) return;
    if (!toolCall.found) return;
    const agentId = workflowContext.agent.id;
    const agentDefinitionId = workflowContext.agent.agentDefId;
    const localNodeId = workflowContext.localNodeId;
    const scope = (taskId: string) => {
      if (!localNodeId) throw new Error('local device identity is unavailable');
      return { taskId, agentInstanceId: agentId, agentDefinitionId, executionNodeId: localNodeId };
    };

    // ── schedule-task ─────────────────────────────────────────────────────
    if (toolCall.toolId === 'schedule-task') {
      await executeToolCall('schedule-task', async (parameters, signal) => {
        if (parameters.afterTasks && parameters.resume) {
          const { backgroundTasks } = workflowContext;
          if (!backgroundTasks) return { success: false, error: 'Background tasks are unavailable' };
          signal.throwIfAborted();
          const receipt = await backgroundTasks.schedule({
            conversationId: agentId,
            runId: requestId,
            toolCallId: toolCall.toolCallId,
            afterTasks: [...new Set(parameters.afterTasks)],
            resume: parameters.resume,
            yield: parameters.yield,
            signal,
          });
          const { taskId, revision, state } = receipt;
          return { success: true, data: JSON.stringify({ taskId, revision, state }) };
        }
        if (!localNodeId) throw new Error('local device identity is unavailable');
        if (!parameters.kind) throw new Error('A clock schedule requires a kind');
        const schedule = parameters.kind === 'at'
          ? { kind: 'at' as const, wakeAtISO: parameters.wakeAtISO! }
          : { kind: 'cron' as const, expression: parameters.cronExpression!, timezone: parameters.timezone };

        const task = await addTask({
          agentInstanceId: agentId,
          agentDefinitionId,
          name: parameters.name ?? i18n.t('EditAgent.ScheduledWakeup'),
          scheduleKind: parameters.kind,
          schedule,
          payload: parameters.message ? { message: parameters.message } : undefined,
          activeHoursStart: parameters.activeHoursStart,
          activeHoursEnd: parameters.activeHoursEnd,
          createdBy: 'agent-tool',
          enabled: true,
          executionNodeId: localNodeId,
          originNodeId: localNodeId,
        });

        return {
          success: true,
          data: i18n.t('Tool.AlarmClock.TaskCreated', {
            taskId: task.id,
            nextRun: task.nextRunAt ?? i18n.t('Tool.AlarmClock.Unknown'),
          }),
        };
      });
      return;
    }

    // ── list-schedules ────────────────────────────────────────────────────
    if (toolCall.toolId === 'list-schedules') {
      await executeToolCall('list-schedules', async () => {
        const tasks = await getActiveTasksForAgent(agentId);
        if (tasks.length === 0) {
          return { success: true, data: i18n.t('Tool.AlarmClock.NoActiveTasks') };
        }
        const summary = tasks.map(task =>
          i18n.t('Tool.AlarmClock.TaskSummary', {
            taskId: task.id,
            name: task.name,
            nextRun: task.nextRunAt ?? i18n.t('Tool.AlarmClock.Unknown'),
            runCount: task.runCount,
          })
        ).join('\n');
        return { success: true, data: i18n.t('Tool.AlarmClock.ActiveTasks', { summary }) };
      });
      return;
    }

    // ── remove-schedule ───────────────────────────────────────────────────
    if (toolCall.toolId === 'remove-schedule') {
      await executeToolCall('remove-schedule', async (parameters) => {
        await removeTaskScoped(scope(parameters.taskId));
        return { success: true, data: i18n.t('Tool.AlarmClock.TaskRemoved', { taskId: parameters.taskId }) };
      });
      return;
    }

    // ── update-schedule ───────────────────────────────────────────────────
    if (toolCall.toolId === 'update-schedule') {
      await executeToolCall('update-schedule', async (parameters) => {
        await updateTaskScoped(scope(parameters.taskId), {
          ...(parameters.enabled !== undefined && { enabled: parameters.enabled }),
          ...(parameters.message !== undefined && { payload: { message: parameters.message } }),
          ...(parameters.activeHoursStart !== undefined && { activeHoursStart: parameters.activeHoursStart }),
          ...(parameters.activeHoursEnd !== undefined && { activeHoursEnd: parameters.activeHoursEnd }),
        });
        return { success: true, data: i18n.t('Tool.AlarmClock.TaskUpdated', { taskId: parameters.taskId }) };
      });
    }
  },
});
