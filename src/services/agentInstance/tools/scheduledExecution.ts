import type { ScheduledTaskEntity } from '@services/database/schema/agent';
import { logger } from '@services/libs/log';
import { type ScheduledTask, ScheduledTaskExecutionCoordinator, type ScheduledTaskExecutionStore } from 'memeloop';
import { MoreThan, type Repository } from 'typeorm';
import type { IAgentInstanceService } from '../interface';

export interface DesktopScheduledExecution extends Pick<ScheduledTaskExecutionCoordinator, 'upsert' | 'restore' | 'remove' | 'stopAll' | 'cancelConversation'> {
  interrupted(task: ScheduledTask): boolean;
  stopConversation(id: string): Promise<void>;
}

export function desktopScheduledExecution(
  repository: Repository<ScheduledTaskEntity>,
  localPeerId: string,
  service: IAgentInstanceService,
  project: (entity: ScheduledTaskEntity) => ScheduledTask,
  canSchedule: (id: string) => Promise<boolean>,
  blocked: (id: string) => boolean,
): DesktopScheduledExecution {
  const runs = new Map<string, { conversationId: string; occurrenceId: string; attempt: number; done: Promise<void> }>();
  const store: ScheduledTaskExecutionStore = {
    async listRunnablePage({ executionNodeId, cursor, limit }) {
      const rows = await repository.find({
        where: { enabled: true, state: 'active', executionNodeId, ...(cursor && { id: MoreThan(cursor) }) },
        order: { id: 'ASC' },
        take: limit,
      });
      const items: ScheduledTask[] = [];
      for (const row of rows) if (!blocked(row.agentInstanceId) && await canSchedule(row.agentInstanceId)) items.push(project(row));
      return { items, hasMoreAfter: rows.length === limit, nextCursor: rows.at(-1)?.id };
    },
    async updateExecution({ taskId, ...identity }, patch, { expectedExecutionRevision }) {
      if (blocked(identity.agentInstanceId)) return null;
      const { updatedAt, nextRetryAt, nextRunAt, lastRunAt, lastFailureAt, ...fields } = patch;
      const result = await repository.update({
        id: taskId,
        ...identity,
        enabled: true,
        state: 'active',
        executionRevision: expectedExecutionRevision,
      }, {
        ...fields,
        executionRevision: expectedExecutionRevision + 1,
        updated: new Date(updatedAt),
        ...(nextRetryAt !== undefined && { nextRetryAt: nextRetryAt ? new Date(nextRetryAt) : null }),
        ...(nextRunAt !== undefined && { nextRunAt: nextRunAt ? new Date(nextRunAt) : () => 'NULL' }),
        ...(lastRunAt && { lastRunAt: new Date(lastRunAt) }),
        ...(lastFailureAt !== undefined && { lastFailureAt: lastFailureAt ? new Date(lastFailureAt) : null }),
      });
      if (result.affected !== 1) return null;
      if (patch.lastRunAt) runs.delete(taskId);
      const current = await repository.findOne({ where: { id: taskId } });
      return current?.executionRevision === expectedExecutionRevision + 1 ? project(current) : null;
    },
  };
  class DesktopCoordinator extends ScheduledTaskExecutionCoordinator {
    public override async upsert(task: ScheduledTask, call?: { signal?: AbortSignal }) {
      if (blocked(task.agentInstanceId)) return;
      await super.upsert(task, call);
      if (blocked(task.agentInstanceId)) this.remove(task.id);
    }

    public interrupted(task: ScheduledTask) {
      const run = runs.get(task.id);
      return !!run && run.occurrenceId === task.occurrenceId && run.attempt === (task.occurrenceAttempt ?? 0);
    }

    public async stopConversation(id: string) {
      this.cancelConversation(id);
      const stopping = [...runs].filter(([, run]) => run.conversationId === id);
      await Promise.allSettled(stopping.map(([, run]) => run.done));
      for (const [key, run] of stopping) if (runs.get(key) === run) runs.delete(key);
    }
  }
  return new DesktopCoordinator({
    localPeerId,
    store,
    async runAgent({ taskId, conversationId, agentDefinitionId, message, signal, occurrenceId, attempt }) {
      const agent = await service.getAgentMetadata(conversationId);
      signal.throwIfAborted();
      if (blocked(conversationId)) throw new Error('schedule_handoff_frozen');
      if (!agent || agent.closed || agent.volatile || agent.agentDefId !== agentDefinitionId) throw new Error('scheduled_task_agent_unavailable');
      const done = service.executeLocalAgentMessage({
        target: { kind: 'local' },
        provenance: { conversationId, definitionId: agentDefinitionId, requestId: `${occurrenceId}:request:${attempt}`, turnId: `${occurrenceId}:turn` },
        message: message || 'Review the scheduled task and take any pending actions.',
      }, { signal }).then(result => {
        if (result?.state === 'failed' || result?.state === 'cancelled') throw new Error('scheduled_task_run_failed');
      });
      runs.set(taskId, { conversationId, occurrenceId, attempt, done });
      await done;
    },
    onError: error => logger.error('Scheduled task execution failed', { error }),
  });
}
