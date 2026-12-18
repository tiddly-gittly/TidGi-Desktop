import type { ScheduledTaskEntity } from '@services/database/schema/agent';
import { logger } from '@services/libs/log';
import { type ScheduledTask, ScheduledTaskExecutionCoordinator, type ScheduledTaskExecutionStore } from 'memeloop';
import { MoreThan, type Repository } from 'typeorm';
import type { IAgentInstanceService } from '../interface';

export function desktopScheduledExecution(
  repository: Repository<ScheduledTaskEntity>,
  localPeerId: string,
  service: IAgentInstanceService,
  project: (entity: ScheduledTaskEntity) => ScheduledTask,
  canSchedule: (id: string) => Promise<boolean>,
) {
  const store: ScheduledTaskExecutionStore = {
    async listRunnablePage({ executionNodeId, cursor, limit }) {
      const rows = await repository.find({
        where: { enabled: true, state: 'active', executionNodeId, ...(cursor && { id: MoreThan(cursor) }) },
        order: { id: 'ASC' },
        take: limit,
      });
      const items: ScheduledTask[] = [];
      for (const row of rows) if (await canSchedule(row.agentInstanceId)) items.push(project(row));
      return { items, hasMoreAfter: rows.length === limit, nextCursor: rows.at(-1)?.id };
    },
    async updateExecution({ taskId, ...identity }, patch, { expectedExecutionRevision }) {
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
      const current = await repository.findOne({ where: { id: taskId } });
      return current?.executionRevision === expectedExecutionRevision + 1 ? project(current) : null;
    },
  };
  return new ScheduledTaskExecutionCoordinator({
    localPeerId,
    store,
    async runAgent({ conversationId, agentDefinitionId, message, signal, occurrenceId, attempt }) {
      const agent = await service.getAgentMetadata(conversationId);
      signal.throwIfAborted();
      if (!agent || agent.closed || agent.volatile || agent.agentDefId !== agentDefinitionId) throw new Error('scheduled_task_agent_unavailable');
      const result = await service.executeLocalAgentMessage({
        target: { kind: 'local' },
        provenance: { conversationId, definitionId: agentDefinitionId, requestId: `${occurrenceId}:request:${attempt}`, turnId: `${occurrenceId}:turn` },
        message: message || 'Review the scheduled task and take any pending actions.',
      }, { signal });
      if (result?.state === 'failed' || result?.state === 'cancelled') throw new Error('scheduled_task_run_failed');
    },
    onError: error => logger.error('Scheduled task execution failed', { error }),
  });
}
