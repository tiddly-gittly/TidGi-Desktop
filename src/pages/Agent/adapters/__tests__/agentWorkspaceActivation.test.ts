import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TabState, TabType } from '../../types/tab';
import { activateAgentWorkspace, beginExplicitAgentNavigation, prepareAgentWorkspaceActivation } from '../agentWorkspaceActivation';
const state = vi.hoisted(() => ({ tabs: [] as unknown[], activeTabId: 'old', addTab: vi.fn(), setActiveTab: vi.fn() }));
vi.mock('../../store/tabStore', () => ({ useTabStore: { getState: () => state } }));
const get = vi.fn();
const metadata = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  state.tabs = [];
  state.activeTabId = 'old';
  state.addTab.mockResolvedValue({ id: 'created' });
  get.mockResolvedValue('preferred');
  metadata.mockResolvedValue({ id: 'preferred', name: 'Readable title', agentDefId: 'assistant' });
  Object.assign(window.service, { preference: { get }, agentInstance: { getAgentMetadata: metadata } });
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
  it.each(['', 'deleted'])('creates a new conversation when the preference is %s', async value => {
    get.mockResolvedValue(value);
    metadata.mockResolvedValue(undefined);
    await activateAgentWorkspace();
    expect(state.addTab).toHaveBeenCalledWith(TabType.CHAT, expect.objectContaining({ state: TabState.INACTIVE, agentDefId: expect.any(String) }));
    expect(state.addTab.mock.calls[0][1]).not.toHaveProperty('agentId');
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
