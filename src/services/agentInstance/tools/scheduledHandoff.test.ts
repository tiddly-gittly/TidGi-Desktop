import { ScheduledTaskEntity } from '@services/database/schema/agent';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentInstanceService } from '../interface';
import { createDesktopScheduleHandoff } from '../runtime/desktopScheduleHandoff';
import { addTask, initScheduledTaskManager, restoreScheduledTasks, startHeartbeat, stopAllScheduledTasks, updateTask } from './scheduledTaskManager';

const beat = { enabled: true, intervalSeconds: 60, message: 'Check in' };
const sources: DataSource[] = [];

async function host(peerId: string) {
  const data = await new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    synchronize: true,
    entities: [ScheduledTaskEntity],
  }).initialize();
  sources.push(data);
  const repository = data.getRepository(ScheduledTaskEntity);
  const send = vi.fn().mockResolvedValue({ state: 'completed' });
  const service = {
    executeLocalAgentMessage: send,
    getAgentMetadata: async (id: string) => ({ id, agentDefId: 'd' }),
  } as unknown as IAgentInstanceService;
  const start = () => {
    initScheduledTaskManager(repository, service, async () => ({ peerId }));
  };
  const heartbeat = () => {
    startHeartbeat('root', 'd', beat, service, { createdBy: 'agent-definition' });
  };
  const create = (id: string, enabled = true) =>
    addTask({
      agentInstanceId: id,
      agentDefinitionId: 'd',
      name: 'Check',
      scheduleKind: 'at',
      schedule: { kind: 'at', wakeAtISO: new Date(Date.now() + 30_000).toISOString() },
      enabled,
      executionNodeId: peerId,
      originNodeId: 'creator',
      payload: { message: 'Review' },
    });
  start();
  return { repository, send, start, heartbeat, create, ...createDesktopScheduleHandoff() };
}

describe('desktop schedule handoff', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(async () => {
    stopAllScheduledTasks();
    for (const data of sources.splice(0)) await data.destroy();
    vi.useRealTimers();
  });

  it('blocks definition resurrection, preserves heartbeat cadence, catches up once and keeps paused tasks', async () => {
    const source = await host('a');
    source.heartbeat();
    const task = await source.create('root');
    const paused = await source.create('child', false);
    await source.create('other');
    await vi.advanceTimersByTimeAsync(10_000);
    const ids = ['root', 'child'];
    const manifest = await source.freeze(ids, 'transfer');
    expect(manifest.tasks.map(item => item.id)).toEqual([task.id, paused.id]);
    expect(await source.freeze(ids, 'transfer')).toEqual(manifest);
    source.start();
    source.heartbeat();
    await restoreScheduledTasks(async () => true);
    await expect(source.create('root')).rejects.toThrow('schedule_handoff_frozen');
    await expect(updateTask(task.id, { enabled: true })).rejects.toThrow('schedule_handoff_frozen');
    await vi.advanceTimersByTimeAsync(21_000);
    expect(source.send).toHaveBeenCalledTimes(1);
    expect(source.send.mock.calls[0][0].provenance.conversationId).toBe('other');
    const target = await host('b');
    await expect(target.stage(['root'], 'transfer', manifest)).rejects.toThrow('scope_mismatch');
    await target.stage(ids, 'transfer', JSON.parse(JSON.stringify(manifest)));
    target.start();
    target.heartbeat();
    await restoreScheduledTasks(async () => true);
    expect(target.send).not.toHaveBeenCalled();
    expect(await target.activate(ids, 'transfer')).toEqual([]);
    await target.commit('transfer');
    await vi.advanceTimersByTimeAsync(1);
    expect(target.send).toHaveBeenCalledTimes(1);
    expect(target.send.mock.calls[0][0].provenance.turnId).toBe(`${task.occurrenceId}:turn`);
    expect(await target.repository.findOneByOrFail({ id: paused.id })).toMatchObject({ state: 'paused', enabled: false, executionNodeId: 'b' });
    target.start();
    target.heartbeat();
    await restoreScheduledTasks(async () => true);
    await vi.advanceTimersByTimeAsync(28_998);
    expect(target.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(target.send).toHaveBeenCalledTimes(2);
    expect(target.send.mock.calls[1][0].message).toBe('[Heartbeat] Check in');
  });

  it('drains an interrupted heartbeat and keeps repair cases dormant across restart', async () => {
    const source = await host('a');
    source.send.mockImplementationOnce((_request, { signal }: { signal: AbortSignal }) =>
      new Promise<void>(resolve => {
        signal.addEventListener('abort', () => {
          resolve();
        }, { once: true });
      })
    );
    source.heartbeat();
    await vi.advanceTimersByTimeAsync(60_000);
    const bad = await source.create('root');
    const ok = await source.create('child');
    const manifest = await source.freeze(['root', 'child'], 'aborting');
    expect(manifest.interrupted).toEqual(['__heartbeat:root']);
    manifest.tasks[0].schedule = { kind: 'cron', expression: 'invalid' };
    const target = await host('b');
    const accepted = await target.accept(manifest);
    expect(accepted.repairs.map(item => item.taskId)).toEqual([bad.id, '__heartbeat:root']);
    expect(await target.commit('aborting')).toEqual(accepted);
    target.start();
    target.heartbeat();
    await restoreScheduledTasks(async () => true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(target.send).toHaveBeenCalledTimes(1);
    expect(target.send.mock.calls[0][0].provenance.turnId).toBe(`${ok.occurrenceId}:turn`);
    expect(await target.repository.findOneByOrFail({ id: bad.id })).toMatchObject({ state: 'paused', enabled: false });
  });

  it('removes a speculative definition heartbeat even when the incoming conversation has no timers', async () => {
    const source = await host('a');
    const manifest = await source.freeze(['root'], 'empty');
    const target = await host('b');
    target.heartbeat();
    await target.accept(manifest);
    await target.commit('empty');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(target.send).not.toHaveBeenCalled();
  });
});
