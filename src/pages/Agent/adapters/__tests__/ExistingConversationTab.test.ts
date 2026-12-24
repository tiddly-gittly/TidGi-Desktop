import { describe, expect, it, vi } from 'vitest';
import { createBasicActions } from '../../store/tabStore/actions/basicActions';
import { TabType } from '../../types/tab';
describe('existing conversation tab', () => {
  it('opens the original chat after slow creation without duplicating the request', async () => {
    const services = window.service as unknown as Record<string, unknown>;
    const previous = services.agentInstance;
    const createAgent = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 15_000));
      return { id: 'new', agentDefId: 'definition', name: 'New chat' };
    });
    services.agentInstance = { createAgent };
    vi.useFakeTimers();
    try {
      const check = expect(createBasicActions().addTab(TabType.CHAT)).resolves.toMatchObject({ agentId: 'new' });
      await vi.advanceTimersByTimeAsync(15_000);
      await check;
      expect(createAgent).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      services.agentInstance = previous;
    }
  });

  it('preserves the selected conversation instead of creating another agent', async () => {
    const createAgent = vi.fn();
    const getAgentMetadata = vi.fn().mockResolvedValue({ id: 'source', agentDefId: 'definition', name: 'Source title' });
    const services = window.service as unknown as Record<string, unknown>;
    const previous = services.agentInstance;
    services.agentInstance = { createAgent, getAgentMetadata };
    try {
      const tab = await createBasicActions().addTab(TabType.CHAT, { agentId: 'source' });
      expect(tab).toMatchObject({ agentId: 'source', agentDefId: 'definition', title: 'Source title' });
      expect(getAgentMetadata).toHaveBeenCalledWith('source');
      expect(createAgent).not.toHaveBeenCalled();
    } finally {
      services.agentInstance = previous;
    }
  });
});
