import { PageType } from '@/constants/pageTypes';
import { activateAgentWorkspace, prepareAgentWorkspaceActivation } from '@/pages/Agent/adapters/agentWorkspaceActivation';
import { useToolConversationNavigation } from '@/pages/Agent/adapters/toolConversationNavigation';
import { watchExplicitConversationNavigation } from '@/pages/Agent/adapters/watchExplicitConversationNavigation';
import { type TabItem, TabState, TabType } from '@/pages/Agent/types/tab';
import type { IAgentBrowserService } from '@services/agentBrowser/interface';
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWorkspace, IWorkspaceService } from '@services/workspaces/interface';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationLink, resolveConversationLink } from '../conversationLink';
import { DeepLinkService } from '../index';

const renderer = vi.hoisted(() => ({ tabs: [] as TabItem[], activeTabId: 'preferred-tab', addTab: vi.fn(), setActiveTab: vi.fn() }));
vi.mock('@/pages/Agent/store/tabStore', () => ({ useTabStore: { getState: () => renderer } }));

describe('explicit Wiki navigation versus device default activation', () => {
  const workspace = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
  const instances = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
  const browser = container.get<IAgentBrowserService>(serviceIdentifier.AgentBrowser);
  const originalServices = {
    deepLink: window.service.deepLink,
    preference: window.service.preference,
    agentInstance: window.service.agentInstance,
    workspaceView: window.service.workspaceView,
  };
  const originalDeepLinkObservable = window.observables.deepLink;
  const preferenceGet = vi.fn();
  let service: DeepLinkService;

  beforeEach(() => {
    vi.clearAllMocks();
    if (!container.isBound(serviceIdentifier.Analytics)) container.bind(serviceIdentifier.Analytics).toConstantValue({ track: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(workspace, 'get').mockReset().mockResolvedValue({ id: 'agent', pageType: PageType.agent } as IWorkspace);
    Object.assign(workspace, { getByWikiName: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(instances, 'getAgentMetadata').mockResolvedValue(
      { id: 'linked', name: 'Wiki linked', agentDefId: 'custom-workflow' } as Awaited<ReturnType<IAgentInstanceService['getAgentMetadata']>>,
    );
    vi.spyOn(instances, 'createAgent');
    vi.spyOn(browser, 'getAllTabs').mockImplementation(() => Promise.resolve(renderer.tabs));
    vi.spyOn(browser, 'addTab').mockImplementation(tab => {
      renderer.tabs.push(tab);
      return Promise.resolve(tab);
    });
    vi.spyOn(browser, 'setActiveTab').mockResolvedValue();
    renderer.tabs = [{
      id: 'preferred-tab',
      type: TabType.CHAT,
      agentId: 'device-default',
      title: 'Other default',
      state: TabState.ACTIVE,
      isPinned: false,
      createdAt: 1,
      updatedAt: 1,
    }];
    renderer.activeTabId = 'preferred-tab';
    renderer.setActiveTab.mockImplementation((id: string) => {
      renderer.activeTabId = id;
    });
    preferenceGet.mockResolvedValue('device-default');
    service = new DeepLinkService(workspace);
    Object.assign(window.observables, { deepLink: { agentConversationNavigation$: service.agentConversationNavigation$ } });
    renderer.addTab.mockResolvedValue({ id: 'new-default' });
    Object.assign(window.service, {
      deepLink: { consumeAgentConversationNavigation: () => service.consumeAgentConversationNavigation() },
      workspaceView: { getActiveWikiWorkspaceId: vi.fn().mockResolvedValue(undefined) },
      preference: { get: preferenceGet },
      agentInstance: {
        getAgentMetadata: vi.fn().mockResolvedValue({ id: 'device-default', name: 'Other default', agentDefId: 'default-workflow' }),
        getOrCreateStartupDraft: vi.fn().mockResolvedValue({ id: 'landing-draft', name: 'New chat', agentDefId: 'default-workflow' }),
      },
    });
  });
  afterEach(() => {
    useToolConversationNavigation.setState({ pending: {} });
    Object.assign(window.service, originalServices);
    Object.assign(window.observables, { deepLink: originalDeepLinkObservable });
    vi.restoreAllMocks();
  });

  it.each(['cold', 'mounted'])('routes a %s message link through the existing timeline seek', async mode => {
    const messageId = 'turn/消息:1 + &?#';
    const link = conversationLink('linked', messageId);
    expect(resolveConversationLink(link)).toEqual({ conversationId: 'linked', messageId });
    const watcher = mode === 'mounted' ? watchExplicitConversationNavigation(() => false) : undefined;
    try {
      await service.openDeepLink(link);
      if (mode === 'cold') await prepareAgentWorkspaceActivation()();
      await vi.waitFor(() => {
        expect(useToolConversationNavigation.getState().pending.linked?.messageId).toBe(messageId);
      });
      expect(renderer.activeTabId).toBe('conversation:linked');
      expect(renderer.addTab).not.toHaveBeenCalled();
    } finally {
      watcher?.unsubscribe();
    }
  });

  it('retains a startup deep link until workspaces and the cold renderer initialize', async () => {
    vi.mocked(workspace.get).mockResolvedValueOnce(undefined);
    vi.spyOn(workspace, 'getByWikiName').mockResolvedValueOnce(undefined);
    await service.openDeepLink('tidgi://agent?conversationId=linked');
    expect(browser.addTab).not.toHaveBeenCalled();
    await service.processPendingDeepLink();
    // A cold renderer has no local explicit-navigation flag; the host retains the target.
    await prepareAgentWorkspaceActivation()();
    expect(renderer.activeTabId).toBe('conversation:linked');
    expect(preferenceGet).not.toHaveBeenCalled();
    expect(renderer.addTab).not.toHaveBeenCalled();
    expect(instances.createAgent).not.toHaveBeenCalled();
    expect(browser.addTab).toHaveBeenCalledTimes(1);
    await expect(service.consumeAgentConversationNavigation()).resolves.toBeUndefined();
  });

  it('prioritizes a link arriving while renderer initialization is pending', async () => {
    const finishInitialization = prepareAgentWorkspaceActivation();
    await service.openDeepLink('tidgi://agent?conversationId=linked');
    await finishInitialization();
    expect(renderer.activeTabId).toBe('conversation:linked');
    expect(renderer.addTab).not.toHaveBeenCalled();
    expect(preferenceGet).not.toHaveBeenCalled();
  });

  it('rechecks host intent when a link arrives during default-preference resolution', async () => {
    preferenceGet.mockImplementationOnce(async () => {
      await service.openDeepLink('tidgi://agent?conversationId=linked');
      return 'device-default';
    });
    await activateAgentWorkspace();
    expect(renderer.activeTabId).toBe('conversation:linked');
    expect(renderer.setActiveTab).not.toHaveBeenCalledWith('preferred-tab');
    expect(renderer.addTab).not.toHaveBeenCalled();
    expect(instances.createAgent).not.toHaveBeenCalled();
  });

  it.each(['device-default', ''])('consumes a hot link to B once; next ordinary visit uses default %j', async defaultId => {
    preferenceGet.mockResolvedValue(defaultId);
    // Agent is already mounted on A. No initialization or default activation runs for B.
    const subscription = watchExplicitConversationNavigation(() => false);
    try {
      await service.openDeepLink('tidgi://agent?conversationId=linked');
      await vi.waitFor(() => {
        expect(renderer.activeTabId).toBe('conversation:linked');
      });
      expect(preferenceGet).not.toHaveBeenCalled();
      await expect(service.consumeAgentConversationNavigation()).resolves.toBeUndefined();
    } finally {
      subscription?.unsubscribe();
    }
    // Simulate leaving and ordinarily entering Agent again.
    await prepareAgentWorkspaceActivation()();
    expect(renderer.activeTabId).toBe(defaultId ? 'preferred-tab' : 'new-default');
    expect(renderer.setActiveTab).toHaveBeenLastCalledWith(defaultId ? 'preferred-tab' : 'new-default');
    expect(renderer.addTab).toHaveBeenCalledTimes(defaultId ? 0 : 1);
    expect(window.service.agentInstance.getOrCreateStartupDraft).toHaveBeenCalledTimes(defaultId ? 0 : 1);
    if (!defaultId) expect(renderer.addTab).toHaveBeenCalledWith(TabType.CHAT, expect.objectContaining({ agentId: 'landing-draft' }));
  });

  it('replays a cold target to the mounted watcher without also opening the default', async () => {
    await service.openDeepLink('tidgi://agent?conversationId=linked');
    const activate = prepareAgentWorkspaceActivation();
    const subscription = watchExplicitConversationNavigation(() => false);
    try {
      await activate();
      await vi.waitFor(() => {
        expect(renderer.activeTabId).toBe('conversation:linked');
      });
      expect(preferenceGet).not.toHaveBeenCalled();
      expect(renderer.addTab).not.toHaveBeenCalled();
      await expect(service.consumeAgentConversationNavigation()).resolves.toBeUndefined();
    } finally {
      subscription?.unsubscribe();
    }
  });
});
