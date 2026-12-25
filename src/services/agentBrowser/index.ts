import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import { inject, injectable } from 'inversify';
import { pick } from 'lodash';
import { switchChatAssistant, type SwitchChatAssistantRequest, workflowSelection } from './switchChatAssistant';

import { DataSource, Equal, In, Not, Repository } from 'typeorm';

import { MEME_LOOP_DATABASE_KEY } from '@/constants/database';
import { getTiddlerTitleFromUrl } from '@/constants/urls';
import { TEMP_TAB_ID_PREFIX } from '@/pages/Agent/constants/tab';
import { TabCloseDirection } from '@/pages/Agent/store/tabStore/types';
import type { IChatTab, ISplitViewTab, IWikiEmbedTab } from '@/pages/Agent/types/tab';
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { container } from '@services/container';
import { withAgentTransaction } from '@services/database/agentTransaction';
import { logger } from '@services/libs/log';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWorkspaceService } from '@services/workspaces/interface';
import { nanoid } from 'nanoid';
import { BehaviorSubject } from 'rxjs';
import type { ITab, TabItem } from '../../pages/Agent/types/tab';
import { TabState, TabType } from '../../pages/Agent/types/tab';
import type { IDatabaseService } from '../database/interface';
import { AgentInstanceEntity, AgentInstanceMessageEntity } from '../database/schema/agent';
import { AgentBrowserTabEntity } from '../database/schema/agentBrowser';
import { ConversationEditDraftEntity } from '../database/schema/conversationEditing';
import { findSplitChatTab } from './findSplitChatTab';
import type { IAgentBrowserService } from './interface';

const MAX_CLOSED_TABS = 10;
const chatDataFields = ['agentId', 'agentDefId', 'initialMessage', 'initialWikiTiddlers', 'initialEditSource'] as const;

@injectable()
export class AgentBrowserService implements IAgentBrowserService {
  /**
   * Observable stream of tabs data that can be used by UI components
   */
  public tabs$ = new BehaviorSubject<TabItem[]>([]);

  @inject(serviceIdentifier.Database)
  private readonly databaseService!: IDatabaseService;

  private dataSource: DataSource | null = null;
  private tabRepository: Repository<AgentBrowserTabEntity> | null = null;

  /**
   * Update the tabs$ BehaviorSubject with the latest tabs from the database
   * This method is called after any operation that modifies tabs
   */
  public async updateTabsObservable(): Promise<void> {
    const tabs = await this.getAllTabs();
    this.tabs$.next(tabs);
  }

  /**
   * Initialize the service on application startup
   */
  public async initialize(): Promise<void> {
    try {
      // Get repositories
      this.dataSource = await this.databaseService.getDatabase(MEME_LOOP_DATABASE_KEY);
      this.tabRepository = this.dataSource.getRepository(AgentBrowserTabEntity);
      await this.tabRepository.delete({ tabType: TabType.NEW_TAB });
      logger.debug('Agent browser repository initialized');
    } catch (error) {
      logger.error('Failed to initialize agent browser service', { error });
      throw error;
    }
  }

  /**
   * Ensure repository is initialized
   */
  private ensureRepositories(): void {
    if (!this.tabRepository) {
      throw new Error('Agent browser repository not initialized');
    }
  }

  /**
   * Convert database entity to TabItem
   */
  private entityToTabItem(entity: AgentBrowserTabEntity): TabItem {
    const baseTab: ITab = {
      id: entity.id,
      type: entity.tabType,
      title: entity.title,
      state: entity.state,
      isPinned: entity.isPinned,
      createdAt: new Date(entity.created).getTime(),
      updatedAt: new Date(entity.modified).getTime(),
    };

    // Add type-specific data from the data JSON field
    const data = entity.data || {};

    switch (entity.tabType) {
      case TabType.WEB:
        return {
          ...baseTab,
          type: TabType.WEB,
          url: data.url as string || 'about:blank',
          favicon: data.favicon as string | undefined,
        };
      case TabType.CHAT:
        return {
          ...baseTab,
          type: TabType.CHAT,
          agentId: data.agentId as string | undefined,
          agentDefId: data.agentDefId as string | undefined,
          initialMessage: data.initialMessage as string | undefined,
          initialEditSource: data.initialEditSource as IChatTab['initialEditSource'],
          initialWikiTiddlers: data.initialWikiTiddlers as IChatTab['initialWikiTiddlers'],
        };
      case TabType.NEW_TAB:
        return {
          ...baseTab,
          type: TabType.NEW_TAB,
          favorites: data.favorites as Array<{
            id: string;
            title: string;
            url: string;
            favicon?: string;
          }> || [],
        };
      case TabType.SPLIT_VIEW:
        return {
          ...baseTab,
          type: TabType.SPLIT_VIEW,
          childTabs: data.childTabs as TabItem[] || [],
          splitRatio: data.splitRatio as number || 50,
        };
      case TabType.CREATE_NEW_AGENT:
        return {
          ...baseTab,
          type: TabType.CREATE_NEW_AGENT,
          agentDefId: data.agentDefId as string | undefined,
          currentStep: data.currentStep as number || 0,
          templateAgentDefId: data.templateAgentDefId as string | undefined,
        };
      case TabType.EDIT_AGENT_DEFINITION:
        return {
          ...baseTab,
          type: TabType.EDIT_AGENT_DEFINITION,
          agentDefId: data.agentDefId as string,
          currentStep: data.currentStep as number || 0,
        };
      case TabType.WIKI_EMBED:
        return {
          ...baseTab,
          type: TabType.WIKI_EMBED,
          workspaceId: data.workspaceId as string || '',
        };
      default:
        return baseTab as TabItem;
    }
  }

  /**
   * Convert TabItem to database entity
   */
  private tabItemToEntity(tab: TabItem, position?: number): AgentBrowserTabEntity {
    const entity = new AgentBrowserTabEntity();
    entity.id = tab.id || nanoid();
    entity.tabType = tab.type;
    entity.title = tab.title;
    entity.state = tab.state;
    entity.isPinned = tab.isPinned;
    entity.position = position ?? 0;
    entity.opened = true; // New tabs are always opened by default

    // Extract type-specific data into the data JSON field
    switch (tab.type) {
      case TabType.WEB: {
        const webTab = tab as { url: string; favicon?: string };
        entity.data = {
          url: webTab.url,
          favicon: webTab.favicon,
        };
        break;
      }
      case TabType.CHAT: {
        const chatTab = tab;
        entity.data = {
          agentId: chatTab.agentId,
          agentDefId: chatTab.agentDefId,
          initialMessage: chatTab.initialMessage,
          initialEditSource: chatTab.initialEditSource,
          initialWikiTiddlers: chatTab.initialWikiTiddlers,
        };
        break;
      }
      case TabType.NEW_TAB: {
        const newTab = tab as { favorites?: Array<{ id: string; title: string; url: string; favicon?: string }> };
        entity.data = {
          favorites: newTab.favorites || [],
        };
        break;
      }
      case TabType.SPLIT_VIEW: {
        const splitViewTab = tab as { childTabs: TabItem[]; splitRatio: number };
        entity.data = {
          childTabs: splitViewTab.childTabs || [],
          splitRatio: splitViewTab.splitRatio || 50,
        };
        break;
      }
      case TabType.CREATE_NEW_AGENT: {
        const createAgentTab = tab as { agentDefId?: string; currentStep: number; templateAgentDefId?: string };
        entity.data = {
          agentDefId: createAgentTab.agentDefId,
          currentStep: createAgentTab.currentStep || 0,
          templateAgentDefId: createAgentTab.templateAgentDefId,
        };
        break;
      }
      case TabType.EDIT_AGENT_DEFINITION: {
        const editAgentTab = tab as { agentDefId: string; currentStep?: number };
        entity.data = {
          agentDefId: editAgentTab.agentDefId,
          currentStep: editAgentTab.currentStep || 0,
        };
        break;
      }
      case TabType.WIKI_EMBED: {
        const wikiEmbedTab = tab as { workspaceId: string };
        entity.data = {
          workspaceId: wikiEmbedTab.workspaceId,
        };
        break;
      }
    }

    return entity;
  }

  private async tabsWithConversationTitles(entities: AgentBrowserTabEntity[]): Promise<TabItem[]> {
    const tabs = entities.map(entity => this.entityToTabItem(entity));
    const chats = tabs.flatMap(tab => tab.type === TabType.SPLIT_VIEW ? tab.childTabs : [tab])
      .filter((tab): tab is IChatTab & { agentId: string } => tab.type === TabType.CHAT && tab.agentId !== undefined);
    if (chats.length) {
      const agents = await this.dataSource!.getRepository(AgentInstanceEntity).find({
        where: { id: In(chats.map(tab => tab.agentId)) },
        select: { id: true, name: true, startupDraft: true },
      });
      const conversations = new Map(agents.map(agent => [agent.id, agent]));
      for (const tab of chats) {
        const conversation = conversations.get(tab.agentId);
        tab.title = conversation?.name ?? tab.title;
        tab.startupDraft = conversation?.startupDraft;
      }
    }
    return tabs;
  }

  /** Get all open tabs. */
  public async getAllTabs(): Promise<TabItem[]> {
    this.ensureRepositories();

    try {
      // Get all open tabs ordered by position
      const entities = await this.tabRepository!.find({
        where: { opened: true },
        order: { position: 'ASC' },
      });

      return await this.tabsWithConversationTitles(entities);
    } catch (error) {
      logger.error('Failed to get tabs', {
        function: 'getAllTabs',
        error,
      });
      throw error;
    }
  }

  /**
   * Get active tab ID
   */
  public async getActiveTabId(): Promise<string | null> {
    this.ensureRepositories();

    try {
      // Find tab with active state among opened tabs
      const activeTab = await this.tabRepository!.findOne({
        where: { state: TabState.ACTIVE, opened: true },
      });

      return activeTab?.id || null;
    } catch (error) {
      logger.error('Failed to get active tab', {
        function: 'getActiveTabId',
        error,
      });
      throw error;
    }
  }

  /**
   * Set active tab
   */
  public async setActiveTab(tabId: string): Promise<void> {
    this.ensureRepositories();

    try {
      // Check if tab exists and is open
      const tabToActivate = await this.tabRepository!.findOne({
        where: { id: tabId, opened: true },
      });

      // If tab doesn't exist or isn't open, log and return
      if (!tabToActivate) {
        logger.warn(`Cannot activate tab ${tabId}: tab not found or not open`);
        return;
      }

      // Set all open tabs to inactive
      await this.tabRepository!.update({ opened: true }, { state: TabState.INACTIVE });

      // Set the specified tab to active
      await this.tabRepository!.update({ id: tabId, opened: true }, { state: TabState.ACTIVE });
      await this.updateTabsObservable();

      logger.debug(`Activated tab ${tabId}`);
    } catch (error) {
      logger.error('Failed to set active tab', {
        function: 'setActiveTab',
        error,
      });
      throw error;
    }
  }

  /**
   * Add new tab
   */
  public async addTab(tab: TabItem, position?: number): Promise<TabItem> {
    this.ensureRepositories();

    try {
      // Check if this is a temporary tab, ignore it because temporary tabs only exists on frontend.
      const isTemporary = tab.id.startsWith(TEMP_TAB_ID_PREFIX);
      if (isTemporary) {
        return tab;
      }

      // If adding an active tab, deactivate all other tabs
      if (tab.state === TabState.ACTIVE) {
        await this.tabRepository!.update({ opened: true }, { state: TabState.INACTIVE });
      }

      // Find the highest position for insertion if not specified
      let finalPosition = position;
      if (finalPosition === undefined) {
        const lastTab = await this.tabRepository!.findOne({
          where: { opened: true },
          order: { position: 'DESC' },
        });
        finalPosition = lastTab ? lastTab.position + 1 : 0;
      }

      // Convert tab to entity and save
      const entity = this.tabItemToEntity(tab, finalPosition);
      await this.tabRepository!.save(entity);

      // Get the saved tab
      const savedTab = this.entityToTabItem(entity);
      await this.updateTabsObservable();

      return savedTab;
    } catch (error) {
      logger.error('Failed to add tab', { error });
      throw error;
    }
  }

  /** Change the current conversation workflow and publish the committed metadata. */
  public async switchChatAssistant(request: SwitchChatAssistantRequest): Promise<{ agentId: string; agentDefinitionId: string }> {
    this.ensureRepositories();
    const definitions = container.get<IAgentDefinitionService>(serviceIdentifier.AgentDefinition);
    const selection = workflowSelection(request);
    if (selection) {
      await definitions.selectWorkflow(selection);
      return { agentId: selection.conversationId, agentDefinitionId: selection.expectedDefinitionId };
    }
    const definition = await definitions.getAgentDef(request.definitionId);
    if (!definition) throw new Error('Assistant definition unavailable');
    const network = container.get<IDeviceNetworkService>(serviceIdentifier.DeviceNetwork);
    const originNodeId = (await network.getLocalIdentity()).peerId;
    const result = await switchChatAssistant(this.dataSource!, request, definition, originNodeId, container.get<IWorkspaceService>(serviceIdentifier.Workspace));
    await container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance).refreshConversationMetadata([result.agentId]);
    await this.updateTabsObservable();
    return result;
  }

  /** Update tab data. */
  public async updateTab(tabId: string, data: Partial<TabItem>): Promise<void> {
    this.ensureRepositories();

    try {
      // Get existing tab (only open tabs can be updated)
      const existingTab = await this.tabRepository!.findOne({
        where: { id: tabId, opened: true },
      });

      if (!existingTab) {
        await withAgentTransaction(this.dataSource!, async manager => {
          const repository = manager.getRepository(AgentBrowserTabEntity);
          const nested = await findSplitChatTab(repository, tabId);
          if (!nested) throw new Error(`Tab not found: ${tabId}`);
          Object.assign(nested.chat, pick(data, ['title', 'state', 'isPinned', ...chatDataFields]));
          await repository.save(nested.parent);
        });
        await this.updateTabsObservable();
        return;
      }

      // Handle changing state to active
      if (data.state === TabState.ACTIVE) {
        await this.tabRepository!.update({ opened: true }, { state: TabState.INACTIVE });
      }

      // Update base tab properties
      const baseProperties = pick(data, ['title', 'state', 'isPinned']);
      Object.assign(existingTab, baseProperties);

      // Update type-specific data in the data JSON field
      if (existingTab.data === undefined) {
        existingTab.data = {};
      }

      switch (existingTab.tabType) {
        case TabType.WEB: {
          const webData = pick(data, ['url', 'favicon']);
          Object.assign(existingTab.data, webData);
          break;
        }
        case TabType.CHAT: {
          const chatData = pick(data, chatDataFields);
          Object.assign(existingTab.data, chatData);
          break;
        }
        case TabType.NEW_TAB: {
          const newTabData = pick(data, ['favorites']);
          Object.assign(existingTab.data, newTabData);
          break;
        }
        case TabType.SPLIT_VIEW: {
          const splitViewData = pick(data, ['childTabs', 'splitRatio']);
          Object.assign(existingTab.data, splitViewData);
          break;
        }
        case TabType.CREATE_NEW_AGENT: {
          const createAgentData = pick(data, ['agentDefId', 'currentStep', 'templateAgentDefId']);
          Object.assign(existingTab.data, createAgentData);
          break;
        }
        case TabType.EDIT_AGENT_DEFINITION: {
          const editAgentData = pick(data, ['agentDefId', 'currentStep']);
          Object.assign(existingTab.data, editAgentData);
          break;
        }
      }

      await this.tabRepository!.save(existingTab);
      await this.updateTabsObservable();
    } catch (error) {
      logger.error('Failed to update tab', { error });
      throw error;
    }
  }

  public async acknowledgeInitialMessage(tabId: string, agentId: string, expectedMessage: string): Promise<boolean> {
    this.ensureRepositories();
    const acknowledged = await withAgentTransaction(this.dataSource!, async manager => {
      const repository = manager.getRepository(AgentBrowserTabEntity);
      const confirmEditedRoot = async (source: IChatTab['initialEditSource']) => {
        if (!source) return true;
        const root = await manager.getRepository(AgentInstanceMessageEntity).findOneBy({
          conversationId: agentId,
          messageId: `initial:${tabId}:${agentId}:turn`,
          role: 'user',
        });
        if (!root) return false;
        // Acknowledge the message and clear its draft in the same transaction.
        await manager.getRepository(ConversationEditDraftEntity).update({
          conversationId: source.conversationId,
          messageId: source.messageId,
          revision: source.draftRevision,
        }, { text: null, revision: source.draftRevision + 1 });
        return true;
      };
      const direct = await repository.findOne({ where: { id: tabId, opened: true } });
      if (direct?.tabType === TabType.CHAT) {
        const data = { ...(direct.data ?? {}) };
        if (data.agentId !== agentId || data.initialMessage !== expectedMessage) return false;
        if (!await confirmEditedRoot(data.initialEditSource as IChatTab['initialEditSource'])) return false;
        delete data.initialMessage;
        delete data.initialEditSource;
        delete data.initialWikiTiddlers;
        direct.data = data;
        await repository.save(direct);
        return true;
      }

      const nested = await findSplitChatTab(repository, tabId);
      if (!nested || nested.chat.agentId !== agentId || nested.chat.initialMessage !== expectedMessage) return false;
      if (!await confirmEditedRoot(nested.chat.initialEditSource)) return false;
      delete nested.chat.initialMessage;
      delete nested.chat.initialEditSource;
      delete nested.chat.initialWikiTiddlers;
      await repository.save(nested.parent);
      return true;
    });
    if (acknowledged) await this.updateTabsObservable();
    return acknowledged;
  }

  /**
   * Close tab by ID
   */
  public async closeTab(tabId: string): Promise<void> {
    this.ensureRepositories();

    try {
      const tabToClose = await this.tabRepository!.findOne({
        where: { id: tabId, opened: true },
      });
      if (!tabToClose) {
        return;
      }

      // Special handling for temporary tabs - if it's a temp tab, we might want to fully delete it, because it is a mistake that save it to the db.
      const isTemporaryTab = tabId.startsWith(TEMP_TAB_ID_PREFIX);

      /** New tab when closed, delete it from the database, because it could be created via new tab button at any time, not much value */
      const isNewTab = tabToClose.tabType === TabType.NEW_TAB;

      const isSplitView = tabToClose.tabType === TabType.SPLIT_VIEW;
      const isEmptySplitView = isSplitView &&
        tabToClose.data &&
        Array.isArray(tabToClose.data.childTabs) &&
        tabToClose.data.childTabs.length === 0;

      if (isTemporaryTab || isNewTab || isEmptySplitView) {
        // For tabs that are easy to create, useless for closed-tab-history, like NEW_TAB type, or empty split views, we just remove them completely
        const tabTypeLog = isTemporaryTab ? 'temporary' : isNewTab ? 'new tab' : 'empty split view';
        logger.debug('Removing tab', {
          function: 'closeTab',
          tabId,
          tabTypeLog,
        });
        await this.tabRepository!.remove(tabToClose);
      } else {
        // For regular tabs, mark as closed and keep in history
        tabToClose.opened = false;
        tabToClose.closedAt = new Date();
        await this.tabRepository!.save(tabToClose);

        // If the closed tab was active, make another tab active
        if (tabToClose.state === TabState.ACTIVE) {
          tabToClose.state = TabState.INACTIVE;
          await this.tabRepository!.save(tabToClose);
          // Try to activate another open tab
          const nextTab = await this.tabRepository!.findOne({
            where: { opened: true },
            order: { position: 'ASC' },
          });

          if (nextTab) {
            await this.tabRepository!.update({ id: nextTab.id }, { state: TabState.ACTIVE });
          }
        }
      }

      // Reindex positions to ensure consistency for open tabs
      await this.reindexTabPositions();
      await this.updateTabsObservable();
    } catch (error) {
      logger.error('Failed to close tab', { error });
      throw error;
    }
  }

  /**
   * Close multiple tabs based on direction
   */
  public async closeTabs(direction: TabCloseDirection, fromTabId: string): Promise<void> {
    this.ensureRepositories();

    try {
      // Get reference tab
      const referenceTab = await this.tabRepository!.findOne({
        where: { id: fromTabId, opened: true },
      });

      if (!referenceTab) {
        return;
      }

      // Get all open tabs ordered by position
      const allTabs = await this.tabRepository!.find({
        where: { opened: true },
        order: { position: 'ASC' },
      });

      // Find index of reference tab
      const referenceIndex = allTabs.findIndex(tab => tab.id === fromTabId);
      if (referenceIndex === -1) return;

      // Determine tabs to close based on direction
      const tabsToClose: AgentBrowserTabEntity[] = [];

      allTabs.forEach((tab, index) => {
        // Never close pinned tabs
        if (tab.isPinned) {
          return;
        }

        switch (direction) {
          case 'above':
            if (index < referenceIndex) {
              tabsToClose.push(tab);
            }
            break;
          case 'below':
            if (index > referenceIndex) {
              tabsToClose.push(tab);
            }
            break;
          case 'other':
            if (index !== referenceIndex) {
              tabsToClose.push(tab);
            }
            break;
        }
      });

      // Close each tab
      for (const tab of tabsToClose) {
        await this.closeTab(tab.id);
      }
    } catch (error) {
      logger.error(`Failed to close tabs: ${error as Error}`);
      throw error;
    }
  }

  /**
   * Pin or unpin tab
   */
  public async pinTab(tabId: string, isPinned: boolean): Promise<void> {
    this.ensureRepositories();

    try {
      await this.tabRepository!.update({ id: tabId, opened: true }, { isPinned });
      await this.reindexTabPositions();
      await this.updateTabsObservable();
    } catch (error) {
      logger.error(`Failed to pin tab: ${error as Error}`);
      throw error;
    }
  }

  /**
   * Get closed tabs
   */
  public async getClosedTabs(limit = MAX_CLOSED_TABS): Promise<TabItem[]> {
    this.ensureRepositories();

    try {
      const closedTabs = await this.tabRepository!.find({
        where: { opened: false },
        order: { closedAt: 'DESC' },
        take: limit,
      });

      return await this.tabsWithConversationTitles(closedTabs);
    } catch (error) {
      logger.error('Failed to get closed tabs', {
        function: 'getClosedTabs',
        error,
      });
      throw error;
    }
  }

  /**
   * Restore the most recently closed tab
   */
  public async restoreClosedTab(): Promise<TabItem | null> {
    this.ensureRepositories();

    try {
      // Get most recently closed tab
      const closedTab = await this.tabRepository!.findOne({
        where: { opened: false },
        order: { closedAt: 'DESC' },
      });

      if (!closedTab) {
        return null;
      }

      // Reopen the tab by setting opened flag to true
      closedTab.opened = true;
      closedTab.closedAt = undefined; // Clear the closed timestamp
      closedTab.state = TabState.ACTIVE; // Make the tab active

      // Deactivate all other tabs
      await this.tabRepository!.update(
        { id: Not(Equal(closedTab.id)), opened: true },
        { state: TabState.INACTIVE },
      );

      // Save the reopened tab
      await this.tabRepository!.save(closedTab);

      // Reindex positions
      await this.reindexTabPositions();
      await this.updateTabsObservable();

      // Return the restored tab item
      return this.entityToTabItem(closedTab);
    } catch (error) {
      logger.error('Failed to restore closed tab', {
        function: 'restoreClosedTab',
        error,
      });
      throw error;
    }
  }

  /**
   * Reindex tab positions to ensure consistency
   * Pinned tabs come first, followed by unpinned tabs
   */
  private async reindexTabPositions(): Promise<void> {
    try {
      // Get only open tabs
      const allTabs = await this.tabRepository!.find({
        where: { opened: true },
      });

      // Separate pinned and unpinned tabs
      const pinnedTabs = allTabs.filter(tab => tab.isPinned);
      const unpinnedTabs = allTabs.filter(tab => !tab.isPinned);

      // Update positions
      let position = 0;

      // Update pinned tabs first
      for (const tab of pinnedTabs) {
        tab.position = position++;
      }

      // Then update unpinned tabs
      for (const tab of unpinnedTabs) {
        tab.position = position++;
      }

      // Save all tabs
      await this.tabRepository!.save([...pinnedTabs, ...unpinnedTabs]);

      // Note: We don't need to update tabs$ here because this is a private method,
      // and all public methods that call this already update tabs$ afterwards
    } catch (error) {
      logger.error('Failed to reindex tab positions', {
        function: 'reindexTabPositions',
        error,
      });
    }
  }

  /**
   * Find existing or create new "Talk with AI" split view tab
   * Only reuses the currently active tab if it's a split view with matching workspace
   * Otherwise creates a new tab
   */
  public async findOrCreateTalkWithAITab(
    workspaceId: string | undefined,
    agentDefinitionId: string | undefined,
    selectionText: string,
    wikiUrl?: string,
  ): Promise<string> {
    this.ensureRepositories();

    try {
      // Extract tiddler title from wiki URL if provided
      const tiddlerTitle = wikiUrl ? getTiddlerTitleFromUrl(wikiUrl) : undefined;

      // Get workspace name for attachment
      let workspaceName: string | undefined;
      if (workspaceId && tiddlerTitle) {
        const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
        const workspace = await workspaceService.get(workspaceId);
        workspaceName = workspace?.name;
      }

      // Build wiki tiddlers attachment array
      const wikiTiddlers = (tiddlerTitle && workspaceName)
        ? [{ workspaceName, tiddlerTitle }]
        : undefined;

      logger.debug('findOrCreateTalkWithAITab called with wiki attachment', {
        workspaceId,
        tiddlerTitle,
        workspaceName,
        hasWikiTiddlers: !!wikiTiddlers,
      });

      // Get the currently active tab
      const activeTabId = await this.getActiveTabId();

      if (activeTabId) {
        const allTabs = await this.getAllTabs();
        const activeTab = allTabs.find(tab => tab.id === activeTabId);

        // Check if the active tab is a split view with matching workspace
        if (activeTab?.type === TabType.SPLIT_VIEW) {
          const splitTab = activeTab;
          // Use proper type guard to validate workspace matching
          const hasMatchingWorkspace = splitTab.childTabs.some((child: TabItem) => {
            if (child.type !== TabType.WIKI_EMBED) return false;
            const wikiEmbedChild = child;
            return !workspaceId || wikiEmbedChild.workspaceId === workspaceId;
          });

          if (hasMatchingWorkspace) {
            // Reuse the active tab - find the chat child and send new message
            const chatChild = splitTab.childTabs.find((child): child is IChatTab => child.type === TabType.CHAT);

            if (chatChild?.agentId) {
              // Send the new message with wiki tiddler attachment to existing agent
              const agentInstanceService = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
              const agent = await agentInstanceService.getAgentMetadata(chatChild.agentId);
              if (!agent) throw new Error(`Agent instance not found: ${chatChild.agentId}`);
              const requestId = `agent-browser:request:${crypto.randomUUID()}`;
              const turnId = `agent-browser:turn:${crypto.randomUUID()}`;
              await agentInstanceService.executeLocalAgentMessage({
                target: { kind: 'local' },
                provenance: {
                  conversationId: chatChild.agentId,
                  definitionId: agent.agentDefId,
                  requestId,
                  turnId,
                },
                message: selectionText,
                wikiTiddlers,
              });
            }

            logger.info('Reusing currently active Talk with AI tab', { tabId: activeTabId });
            return activeTabId;
          }
        }
      }

      // No matching active tab found, create new one
      const timestamp = Date.now();
      const childTabs: TabItem[] = [];

      // Create a Chat tab object with the selected text as initial message (LEFT pane)
      const agentInstanceService = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
      const agent = await agentInstanceService.createAgent(agentDefinitionId);

      const chatTab: IChatTab = {
        id: nanoid(),
        type: TabType.CHAT,
        title: agent.name || 'AI Chat',
        agentDefId: agent.agentDefId,
        agentId: agent.id,
        initialMessage: selectionText,
        initialWikiTiddlers: wikiTiddlers,
        state: TabState.ACTIVE,
        isPinned: false,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      childTabs.push(chatTab);

      // Create a Wiki Embed tab object for the RIGHT pane (if workspaceId is provided)
      if (workspaceId) {
        const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
        const workspace = await workspaceService.get(workspaceId);

        if (workspace) {
          const wikiEmbedTab: IWikiEmbedTab = {
            id: nanoid(),
            type: TabType.WIKI_EMBED,
            title: workspace.name || 'Wiki',
            workspaceId: workspace.id,
            state: TabState.ACTIVE,
            isPinned: false,
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          childTabs.push(wikiEmbedTab);
        }
      }

      // Create a split view tab with the child tabs
      const splitViewTab: ISplitViewTab = {
        id: nanoid(),
        type: TabType.SPLIT_VIEW,
        title: 'Split View', // This will be translated by i18n in the frontend
        childTabs,
        splitRatio: 50,
        state: TabState.ACTIVE,
        isPinned: false,
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      const createdTab = await this.addTab(splitViewTab);
      logger.info('Created new Talk with AI tab', { tabId: createdTab.id });
      return createdTab.id;
    } catch (error) {
      logger.error('Failed to find or create Talk with AI tab', { error });
      throw error;
    }
  }
}
