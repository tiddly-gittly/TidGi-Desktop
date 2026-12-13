import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentInstanceService } from '../index';
import * as scheduler from '../tools/scheduledTaskManager';

vi.hoisted(() => vi.resetModules());
vi.mock('../tools/scheduledTaskManager', async importOriginal => ({
  ...await importOriginal<typeof import('../tools/scheduledTaskManager')>(),
  startHeartbeat: vi.fn(),
}));

describe('persistent child heartbeat restoration', () => {
  afterEach(() => vi.clearAllMocks());

  it('restores definition heartbeats only for user-created and legacy conversations', async () => {
    const heartbeat = { enabled: true, intervalSeconds: 60, message: 'check' };
    const service = Object.create(AgentInstanceService.prototype) as { restoreBackgroundTasks(): Promise<void> };
    Object.assign(service, {
      agentInstanceRepository: {
        find: vi.fn().mockResolvedValue(['child', 'user', 'legacy'].map(id => ({
          id,
          agentDefId: 'profile',
          agentDefinition: { heartbeat },
        }))),
      },
      getConversationMeta: vi.fn(async (id: string) => id === 'legacy' ? null : { isUserInitiated: id !== 'child' }),
    });
    await service.restoreBackgroundTasks();
    expect(scheduler.startHeartbeat).toHaveBeenCalledTimes(2);
    expect(scheduler.startHeartbeat).toHaveBeenCalledWith('user', 'profile', heartbeat, service, { createdBy: 'agent-definition' });
    expect(scheduler.startHeartbeat).toHaveBeenCalledWith('legacy', 'profile', heartbeat, service, { createdBy: 'agent-definition' });
  });
});
