import { describe, expect, it, vi } from 'vitest';
import { createBasicActions } from '../../store/tabStore/actions/basicActions';
import { TabType } from '../../types/tab';
describe('existing conversation tab', () => {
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
