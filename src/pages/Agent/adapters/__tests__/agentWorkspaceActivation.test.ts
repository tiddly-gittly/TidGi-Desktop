import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TabState, TabType } from '../../types/tab';
import { activateAgentWorkspace, beginExplicitAgentNavigation, prepareAgentWorkspaceActivation } from '../agentWorkspaceActivation';
const state = vi.hoisted(() => ({ tabs: [] as unknown[], activeTabId: 'old', addTab: vi.fn(), setActiveTab: vi.fn() }));
vi.mock('../../store/tabStore', () => ({ useTabStore: { getState: () => state } }));
const get = vi.fn();
const metadata = vi.fn();
const draft = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  state.tabs = [];
  state.activeTabId = 'old';
  state.addTab.mockResolvedValue({ id: 'created' });
  get.mockResolvedValue('preferred');
  metadata.mockResolvedValue({ id: 'preferred', name: 'Readable title', agentDefId: 'assistant' });
  draft.mockResolvedValue({ id: 'draft', agentDefId: 'assistant', name: 'New chat' });
  Object.assign(window.service, {
    preference: { get },
    workspaceView: { getActiveWikiWorkspaceId: vi.fn().mockResolvedValue('reference') },
    agentInstance: { getAgentMetadata: metadata, getOrCreateStartupDraft: draft, setConversationWorkspace: vi.fn() },
  });
});
describe('Agent workspace default activation', () => {
  it('opens an existing conversation by id and readable title', async () => {
    await activateAgentWorkspace();
    expect(state.addTab).toHaveBeenCalledWith(TabType.CHAT, { state: TabState.INACTIVE, agentId: 'preferred', agentDefId: 'assistant', title: 'Readable title' });
    expect(state.setActiveTab).toHaveBeenCalledWith('created');
  });
  it('reuses an open conversation tab', async () => {
    state.tabs = [{ id: 'open', type: TabType.CHAT, agentId: 'preferred' }];
    await activateAgentWorkspace();
    expect(state.addTab).not.toHaveBeenCalled();
    expect(state.setActiveTab).toHaveBeenCalledWith('open');
  });
  it.each(['', 'deleted'])('opens the local draft when the preference is %s', async value => {
    get.mockResolvedValue(value);
    metadata.mockResolvedValue(undefined);
    await activateAgentWorkspace();
    expect(state.addTab).toHaveBeenCalledWith(TabType.CHAT, expect.objectContaining({ state: TabState.INACTIVE, agentId: 'draft' }));
  });
  it('reuses a restored landing tab without opening a second one', async () => {
    get.mockResolvedValue('');
    state.tabs = [{ id: 'restored', type: TabType.CHAT, agentId: 'draft', startupDraft: true }];
    await activateAgentWorkspace();
    expect(draft).not.toHaveBeenCalled();
    expect(window.service.agentInstance.setConversationWorkspace).toHaveBeenCalledWith('draft', 'reference', 'landing');
    expect(state.addTab).not.toHaveBeenCalled();
    expect(state.setActiveTab).toHaveBeenCalledWith('restored');
  });
  it('uses the first displayed tab before consulting the default or creating a draft', async () => {
    state.tabs = [
      { id: 'old', type: TabType.CHAT, createdAt: 1, isPinned: false },
      { id: 'new', type: TabType.CHAT, createdAt: 3, isPinned: false },
      { id: 'pinned', type: TabType.SPLIT_VIEW, createdAt: 2, isPinned: true },
    ];
    await activateAgentWorkspace();
    expect(state.setActiveTab).toHaveBeenCalledWith('pinned');
    state.tabs.pop();
    await activateAgentWorkspace();
    expect(state.setActiveTab).toHaveBeenLastCalledWith('new');
    expect(get).not.toHaveBeenCalled();
    expect(draft).not.toHaveBeenCalled();
    expect(state.addTab).not.toHaveBeenCalled();
  });
  it('opens only one tab on concurrent empty workspace activations', async () => {
    await Promise.all([activateAgentWorkspace(), activateAgentWorkspace()]);
    expect(state.addTab).toHaveBeenCalledTimes(1);
  });
  it('respects a specific chat navigation already in progress', async () => {
    const finish = beginExplicitAgentNavigation();
    try {
      await activateAgentWorkspace();
      expect(get).not.toHaveBeenCalled();
    } finally {
      finish();
    }
  });
  it('does not steal focus if an explicit chat opens during preference loading', async () => {
    get.mockImplementationOnce(async () => {
      const finish = beginExplicitAgentNavigation();
      finish();
      return 'preferred';
    });
    await activateAgentWorkspace();
    expect(state.addTab).not.toHaveBeenCalled();
  });
  it('preserves a manual new tab opened during conversation creation', async () => {
    state.addTab.mockImplementationOnce(async () => {
      state.activeTabId = 'manual';
      return { id: 'created' };
    });
    await activateAgentWorkspace();
    expect(state.setActiveTab).not.toHaveBeenCalled();
  });
  it('preserves explicit navigation that completes while the tab store initializes', async () => {
    const finish = beginExplicitAgentNavigation();
    const activate = prepareAgentWorkspaceActivation();
    finish();
    await activate();
    expect(state.addTab).not.toHaveBeenCalled();
  });
  it('does not open a tab after leaving the workspace', async () => {
    await activateAgentWorkspace(() => true);
    expect(state.addTab).not.toHaveBeenCalled();
  });
});
