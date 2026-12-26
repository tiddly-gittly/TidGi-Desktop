import { withAgentTransaction } from '@services/database/agentTransaction';
import { ScheduledTaskEntity } from '@services/database/schema/agent';
import { checkScheduleScope, inspectSchedules, readSchedules, type ScheduledTask, type ScheduleHeartbeat } from 'memeloop';
import { desktopScheduleRuntime } from '../tools/scheduledTaskManager';

export type { ScheduleManifest, ScheduleRepair } from 'memeloop';

/** The service owns the release protocol. This port never releases a frozen
 * source on timeout, and never directly wakes the model for a repair. */
export function createDesktopScheduleHandoff() {
  async function freeze(conversationIds: string[], transferId: string) {
    const runtime = desktopScheduleRuntime();
    const { repository, fence } = runtime;
    const { peerId } = await runtime.identity();
    const manifest = await withAgentTransaction(repository.manager.dataSource, async manager => {
      const existing = fence.load(transferId);
      if (existing) {
        checkScheduleScope(existing.manifest, conversationIds, transferId);
        if (existing.phase !== 'frozen') throw new Error('schedule_handoff_conflict');
        return existing.manifest;
      }
      const repo = manager.getRepository(ScheduledTaskEntity);
      let generation = 1;
      const tasks: ScheduledTask[] = [];
      const heartbeats: ScheduleHeartbeat[] = [];
      const interrupted: string[] = [];
      for (const id of conversationIds) {
        const row = fence.scope(id);
        if (row && row.phase !== 'committed') throw new Error('schedule_handoff_frozen');
        generation = Math.max(generation, (row?.generation ?? 0) + 1);
        const where = { agentInstanceId: id, executionNodeId: peerId };
        const rows = await repo.find({ where, order: { id: 'ASC' } });
        tasks.push(...rows.map(runtime.project));
        await repo.update(where, { state: 'archived', enabled: false, executionRevision: () => 'executionRevision + 1' });
      }
      for (const id of conversationIds) {
        const entry = runtime.heartbeat(id);
        const persisted = fence.scope(id)?.heartbeat;
        if (entry) heartbeats.push(entry.heartbeat);
        else if (persisted) heartbeats.push(JSON.parse(persisted) as ScheduleHeartbeat);
        if (entry?.running) interrupted.push(entry.task.id);
      }
      interrupted.push(...tasks.filter(runtime.interrupted).map(task => task.id));
      const value = readSchedules({ version: 1, transferId, fromNodeId: peerId, generation, conversationIds, tasks, heartbeats, interrupted });
      fence.save({ phase: 'frozen', manifest: value, repairs: [] });
      return value;
    });
    await Promise.all(conversationIds.filter(id => fence.scope(id)?.transferId === transferId).map(runtime.stop));
    return manifest;
  }

  async function accept(input: unknown) {
    const manifest = readSchedules(input);
    const { repository, identity, fence, stop } = desktopScheduleRuntime();
    const { peerId } = await identity();
    if (manifest.fromNodeId === peerId) throw new Error('schedule_handoff_wrong_target');
    const repairs = await inspectSchedules(manifest, { supportsHeartbeat: true });
    const receipt = await withAgentTransaction(repository.manager.dataSource, async manager => {
      const existing = fence.load(manifest.transferId);
      if (existing) {
        if (existing.phase === 'frozen' || JSON.stringify(existing.manifest) !== JSON.stringify(manifest)) throw new Error('schedule_handoff_conflict');
        return { repairs: existing.repairs };
      }
      const repo = manager.getRepository(ScheduledTaskEntity);
      for (const id of manifest.conversationIds) {
        const row = fence.scope(id);
        if (row && (row.phase !== 'frozen' || row.generation >= manifest.generation)) throw new Error('schedule_handoff_conflict');
        const local = await repo.find({ where: { agentInstanceId: id, executionNodeId: peerId } });
        if (local.some(item => !row || item.state !== 'archived')) throw new Error('schedule_handoff_local_tasks');
      }
      for (const task of manifest.tasks) {
        const local = await repo.findOneBy({ id: task.id });
        if (local && (local.agentInstanceId !== task.agentInstanceId || local.executionNodeId !== peerId)) throw new Error('schedule_handoff_id_conflict');
      }
      fence.save({ phase: 'accepted', manifest, repairs });
      return { repairs };
    });
    // A synchronized conversation may already have a definition heartbeat.
    // It must not fire during staging or survive a manifest with no heartbeat.
    await Promise.all(
      manifest.conversationIds.filter(id => {
        const row = fence.scope(id);
        return row?.transferId === manifest.transferId && row.phase === 'accepted';
      }).map(stop),
    );
    return receipt;
  }

  async function commit(transferId: string, ids?: string[]) {
    const runtime = desktopScheduleRuntime();
    const { repository, fence } = runtime;
    const batch = fence.load(transferId);
    if (!batch || batch.phase === 'frozen') throw new Error('schedule_handoff_not_accepted');
    if (ids) checkScheduleScope(batch.manifest, ids, transferId);
    if (batch.phase === 'committed') return { repairs: batch.repairs };
    const { peerId, deviceName } = await runtime.identity();
    const repairs = await inspectSchedules(batch.manifest, {
      supportsHeartbeat: true,
      async canSchedule(id, definition) {
        try {
          await runtime.requireDurableAgentInstance(id, definition);
          return true;
        } catch {
          return false;
        }
      },
    });
    const byId = new Map(repairs.map(issue => [issue.taskId, issue.result.summary]));
    const result = await withAgentTransaction(repository.manager.dataSource, async manager => {
      const current = fence.load(transferId);
      if (current?.phase === 'committed') return { repairs: current.repairs, tasks: [], beats: [] };
      for (const id of batch.manifest.conversationIds) {
        if (fence.scope(id)?.transferId !== transferId) throw new Error('schedule_handoff_conflict');
      }
      const repo = manager.getRepository(ScheduledTaskEntity);
      fence.commit(transferId, repairs);
      const tasks: ScheduledTask[] = [];
      for (const source of batch.manifest.tasks) {
        const issue = byId.get(source.id);
        const { lastRunAt, nextRunAt, lastFailureAt, nextRetryAt, payload, ...task } = source;
        const entity = repo.create({
          ...task,
          scheduleKind: task.schedule.kind,
          payload: payload ? { message: payload.message ?? '' } : null,
          lastRunAt: lastRunAt ? new Date(lastRunAt) : undefined,
          nextRunAt: nextRunAt && Number.isFinite(Date.parse(nextRunAt)) ? new Date(nextRunAt) : undefined,
          lastFailureAt: lastFailureAt ? new Date(lastFailureAt) : null,
          nextRetryAt: nextRetryAt && Number.isFinite(Date.parse(nextRetryAt)) ? new Date(nextRetryAt) : null,
          executionNodeId: peerId,
          executionNodeLabel: deviceName ?? null,
          executionRevision: (task.executionRevision ?? 0) + 2,
          ...(issue && { enabled: false, state: 'paused' as const, lastError: issue }),
        });
        await repo.delete({ id: task.id, agentInstanceId: task.agentInstanceId, executionNodeId: peerId, state: 'archived' });
        await repo.insert(entity);
        if (entity.state === 'active' && entity.enabled) tasks.push(runtime.project(entity));
      }
      const beats: ScheduleHeartbeat[] = [];
      for (const beat of batch.manifest.heartbeats) {
        const suspended = byId.has(`__heartbeat:${beat.conversationId}`);
        fence.rememberHeartbeat(beat.conversationId, suspended ? { ...beat, config: { ...beat.config, enabled: false } } : beat);
        if (!suspended && beat.config.enabled) beats.push(beat);
      }
      return { repairs, tasks, beats };
    });
    for (const task of result.tasks) await (await runtime.getExecution()).upsert(task);
    for (const beat of result.beats) runtime.resumeHeartbeat(beat);
    return { repairs: result.repairs };
  }

  async function stage(ids: string[], transferId: string, schedules: unknown) {
    const manifest = readSchedules(schedules);
    checkScheduleScope(manifest, ids, transferId);
    await accept(manifest);
  }

  async function activate(ids: string[], transferId: string) {
    return (await commit(transferId, ids)).repairs;
  }

  return { freeze, accept, commit, stage, activate };
}
