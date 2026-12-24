import { PageType } from '@/constants/pageTypes';
import { type TabItem, TabType } from '@/pages/Agent/types/tab';
import type { IAgentBrowserService } from '@services/agentBrowser/interface';
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWorkspace, IWorkspaceService } from '@services/workspaces/interface';
import type { IWorkspaceViewService } from '@services/workspacesView/interface';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveConversationLink } from '../conversationLink';
import { DeepLinkService } from '../index';

describe('Wiki linked conversation deep links', () => {
  const workspace = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
  const views = container.get<IWorkspaceViewService>(serviceIdentifier.WorkspaceView);
  const instances = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
  const browser = container.get<IAgentBrowserService>(serviceIdentifier.AgentBrowser);
  let service: DeepLinkService;

  beforeEach(() => {
    vi.clearAllMocks();
    if (!container.isBound(serviceIdentifier.Analytics)) {
      container.bind(serviceIdentifier.Analytics).toConstantValue({ track: vi.fn().mockResolvedValue(undefined) });
    }
    vi.spyOn(workspace, 'get').mockResolvedValue({ id: 'agent', pageType: PageType.agent } as IWorkspace);
    vi.spyOn(instances, 'getAgentMetadata').mockResolvedValue(
      { id: 'wiki-linked', name: 'Wiki linked', agentDefId: 'custom-workflow' } as Awaited<ReturnType<IAgentInstanceService['getAgentMetadata']>>,
    );
    vi.spyOn(instances, 'createAgent');
    vi.spyOn(browser, 'getAllTabs').mockResolvedValue([]);
    vi.spyOn(browser, 'addTab').mockImplementation((tab: TabItem) => Promise.resolve(tab));
    vi.spyOn(browser, 'setActiveTab').mockResolvedValue();
    service = new DeepLinkService(workspace);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(['tidgi://agent?conversationId=wiki-linked', 'tidgi-test://agent?agentId=wiki-linked'])(
    'selects the explicit conversation before showing the agent workspace: %s',
    async url => {
      const order: string[] = [];
      vi.mocked(browser.setActiveTab).mockImplementation(() => {
        order.push('tab');
        return Promise.resolve();
      });
      vi.spyOn(views, 'setActiveWorkspaceView').mockImplementation(() => {
        order.push('workspace');
        return Promise.resolve();
      });
      await service.openDeepLink(url);
      expect(browser.addTab).toHaveBeenCalledWith(expect.objectContaining({ type: TabType.CHAT, agentId: 'wiki-linked', agentDefId: 'custom-workflow' }));
      expect(views.setActiveWorkspaceView).toHaveBeenCalledWith('agent');
      expect(order).toEqual(['tab', 'workspace']);
      expect(instances.createAgent).not.toHaveBeenCalled();
      expect(workspace.openWorkspaceTiddler).not.toHaveBeenCalled();
    },
  );

  it('accepts only agent links for agent tools', () => {
    expect(resolveConversationLink('wiki-linked')).toBeUndefined();
    expect(() => resolveConversationLink('tidgi://preferences?conversationId=wiki-linked')).toThrow('agent_conversation_invalid_link');
  });

  it.each([
    'tidgi://agent?conversationId=',
    'tidgi://agent?conversationId=wiki-linked&agentId=other',
    'tidgi://agent?messageId=orphan',
    'tidgi://agent?conversationId=wiki-linked&messageId=',
    'tidgi://agent?conversationId=wiki-linked&messageId=one&messageId=two',
  ])(
    'does not open a default chat for malformed explicit links: %s',
    async url => {
      await service.openDeepLink(url);
      expect(browser.addTab).not.toHaveBeenCalled();
      expect(views.setActiveWorkspaceView).not.toHaveBeenCalled();
      expect(instances.createAgent).not.toHaveBeenCalled();
    },
  );

  it('does not create a missing linked conversation or switch to an unrelated default chat', async () => {
    vi.mocked(instances.getAgentMetadata).mockResolvedValue(undefined);
    await service.openDeepLink('tidgi://agent?conversationId=missing');
    expect(browser.addTab).not.toHaveBeenCalled();
    expect(views.setActiveWorkspaceView).not.toHaveBeenCalled();
    expect(instances.createAgent).not.toHaveBeenCalled();
  });

  it('preserves the existing workspace-only route when no conversation ID is supplied', async () => {
    await service.openDeepLink('tidgi://agent');
    expect(views.setActiveWorkspaceView).toHaveBeenCalledWith('agent');
    expect(instances.getAgentMetadata).not.toHaveBeenCalled();
    expect(browser.addTab).not.toHaveBeenCalled();
  });
});
