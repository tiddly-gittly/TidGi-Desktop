import { TabType } from '@/pages/Agent/types/tab';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDesktopToolConversation } from '../openToolConversation';
import { seekDesktopToolConversation, useToolConversationNavigation } from '../toolConversationNavigation';

const state = vi.hoisted(() => ({ tabs: [] as unknown[], addTab: vi.fn(), setActiveTab: vi.fn() }));
vi.mock('@/pages/Agent/store/tabStore', () => ({ useTabStore: { getState: () => state } }));
const services = window.service as unknown as Record<string, unknown>;
const original = services.agentInstance;

describe('Desktop tool conversation navigation', () => {
  beforeEach(() => {
    state.tabs = [];
    useToolConversationNavigation.setState({ pending: {} });
    services.agentInstance = { getAgentMetadata: vi.fn().mockResolvedValue({ id: 'child', agentDefId: 'profile', name: 'Generated title' }) };
    state.addTab.mockResolvedValue({ id: 'new-tab' });
  });
  afterEach(() => {
    services.agentInstance = original;
    vi.clearAllMocks();
  });

  it('opens the persisted child using its generated title', async () => {
    await openDesktopToolConversation({ conversationId: 'child' });
    expect(state.addTab).toHaveBeenCalledWith(TabType.CHAT, { agentId: 'child', agentDefId: 'profile', title: 'Generated title' });
    expect(state.setActiveTab).toHaveBeenCalledWith('new-tab');
  });

  it('resolves an anchor to its durable turn and retries a changed revision', async () => {
    const getAgentMessageIdentity = vi.fn().mockResolvedValue({ messageId: 'answer', turnId: 'turn' });
    services.agentInstance = { getAgentMessageIdentity };
    const seekToMessage = vi.fn().mockResolvedValueOnce({ reset: true, revision: 'revision-2' }).mockResolvedValueOnce({ reset: false });
    const signal = new AbortController().signal;
    await seekDesktopToolConversation({ seekToMessage }, { conversationId: 'child', messageId: 'answer', requestId: 'request' }, 'revision-1', signal);
    expect(getAgentMessageIdentity).toHaveBeenCalledExactlyOnceWith('child', 'answer');
    expect(seekToMessage).toHaveBeenNthCalledWith(1, 'answer', 'turn', undefined, { expectedRevision: 'revision-1', signal });
    expect(seekToMessage).toHaveBeenNthCalledWith(2, 'answer', 'turn', undefined, { expectedRevision: 'revision-2', signal });
  });

  it('rejects an anchor belonging to another conversation', async () => {
    services.agentInstance = { getAgentMessageIdentity: vi.fn().mockResolvedValue(null) };
    const seekToMessage = vi.fn();
    await expect(seekDesktopToolConversation({ seekToMessage }, { conversationId: 'child', messageId: 'answer', requestId: 'request' }, 'revision-1', new AbortController().signal))
      .rejects.toThrow('agent_conversation_message_not_found');
    expect(seekToMessage).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'existing', type: TabType.CHAT, agentId: 'child' },
    { id: 'existing', type: TabType.SPLIT_VIEW, childTabs: [{ type: TabType.CHAT, agentId: 'child' }] },
  ])('activates an existing conversation tab or split view', async tab => {
    state.tabs = [tab];
    await openDesktopToolConversation({ conversationId: 'child', messageId: 'answer' });
    expect(useToolConversationNavigation.getState().pending.child).toMatchObject({ messageId: 'answer' });
    expect(state.setActiveTab).toHaveBeenCalledWith('existing');
    expect(state.addTab).not.toHaveBeenCalled();
  });
});
