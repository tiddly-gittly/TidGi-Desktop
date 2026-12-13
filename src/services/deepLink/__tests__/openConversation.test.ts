import { type TabItem, TabState, TabType } from '@/pages/Agent/types/tab';
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { describe, expect, it, vi } from 'vitest';
import { openExistingConversation } from '../openConversation';

function fixture(initialTabs: TabItem[] = []) {
  const tabs = [...initialTabs];
  const metadata = { id: 'existing', name: 'Existing conversation', agentDefId: 'custom-workflow' } as Awaited<ReturnType<IAgentInstanceService['getAgentMetadata']>>;
  const instances = { getAgentMetadata: vi.fn().mockResolvedValue(metadata) };
  const browser = {
    getAllTabs: vi.fn(() => Promise.resolve(tabs)),
    addTab: vi.fn((tab: TabItem) => {
      tabs.push(tab);
      return Promise.resolve(tab);
    }),
    setActiveTab: vi.fn((_id: string) => Promise.resolve()),
  };
  return { instances, browser, tabs };
}

const chat: TabItem = {
  id: 'already-open',
  type: TabType.CHAT,
  agentId: 'existing',
  title: 'Existing',
  state: TabState.INACTIVE,
  isPinned: false,
  createdAt: 1,
  updatedAt: 1,
};

describe('existing conversation navigation', () => {
  it('focuses the existing tab without making another tab or conversation', async () => {
    const { instances, browser } = fixture([chat]);
    await openExistingConversation('existing', instances, browser);
    expect(browser.setActiveTab).toHaveBeenCalledWith('already-open');
    expect(browser.addTab).not.toHaveBeenCalled();
  });

  it('focuses the containing split tab when the conversation is already embedded', async () => {
    const split: TabItem = { ...chat, id: 'split', type: TabType.SPLIT_VIEW, childTabs: [chat], splitRatio: 0.5 };
    const { instances, browser } = fixture([split]);
    await openExistingConversation('existing', instances, browser);
    expect(browser.setActiveTab).toHaveBeenCalledWith('split');
    expect(browser.addTab).not.toHaveBeenCalled();
  });

  it('opens a tab using the persisted conversation and its workflow, with no initial message', async () => {
    const { instances, browser } = fixture();
    await openExistingConversation('existing', instances, browser);
    expect(browser.addTab).toHaveBeenCalledWith(expect.objectContaining({
      type: TabType.CHAT,
      agentId: 'existing',
      agentDefId: 'custom-workflow',
      title: 'Existing conversation',
    }));
    expect(browser.addTab.mock.calls[0][0]).not.toHaveProperty('initialMessage');
    expect(browser.setActiveTab).toHaveBeenCalledWith('conversation:existing');
  });

  it('serializes rapid repeat clicks so only one tab is opened', async () => {
    const { instances, browser } = fixture();
    await Promise.all([openExistingConversation('existing', instances, browser), openExistingConversation('existing', instances, browser)]);
    expect(browser.addTab).toHaveBeenCalledTimes(1);
    expect(browser.setActiveTab).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, { id: 'wrong' }, { id: 'existing', volatile: true }])('rejects unavailable or non-durable metadata: %j', async metadata => {
    const { instances, browser } = fixture();
    instances.getAgentMetadata.mockResolvedValue(metadata);
    await expect(openExistingConversation('existing', instances, browser)).rejects.toThrow('agent_conversation_not_found');
    expect(browser.addTab).not.toHaveBeenCalled();
    expect(browser.setActiveTab).not.toHaveBeenCalled();
  });

  it.each(['', '  ', ' existing', 'a\nb'])('rejects an invalid explicit ID without falling back: %j', async id => {
    const { instances, browser } = fixture();
    await expect(openExistingConversation(id, instances, browser)).rejects.toThrow('agent_conversation_invalid_id');
    expect(instances.getAgentMetadata).not.toHaveBeenCalled();
    expect(browser.addTab).not.toHaveBeenCalled();
  });

  it('allows the next navigation after an earlier lookup fails', async () => {
    const { instances, browser } = fixture();
    instances.getAgentMetadata.mockRejectedValueOnce(new Error('lookup unavailable'));
    await expect(openExistingConversation('existing', instances, browser)).rejects.toThrow('lookup unavailable');
    await openExistingConversation('existing', instances, browser);
    expect(browser.addTab).toHaveBeenCalledTimes(1);
  });
});
