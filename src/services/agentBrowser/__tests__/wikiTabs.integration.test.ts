// @vitest-environment node
import 'reflect-metadata';
import { type IChatTab, type ISplitViewTab, type IWikiEmbedTab, TabState, TabType } from '@/pages/Agent/types/tab';
import { container } from '@services/container';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '@services/database/schema/agent';
import { AgentBrowserTabEntity } from '@services/database/schema/agentBrowser';
import serviceIdentifier from '@services/serviceIdentifier';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentBrowserService } from '../index';

const base = { state: TabState.ACTIVE, isPinned: false, createdAt: 1, updatedAt: 1 };
const chat: IChatTab = {
  ...base,
  type: TabType.CHAT,
  id: 'chat',
  title: 'Chat',
  agentId: 'conversation',
  agentDefId: 'assistant',
  initialMessage: 'Pending',
};
const remote = { workspaceId: 'notes', peerId: 'peer', conversationId: chat.agentId, title: 'Remote' };
const local = { workspaceId: 'notes', title: 'Local' };
const wiki: IWikiEmbedTab = { ...base, ...remote, id: 'wiki', type: TabType.WIKI_EMBED };
const split: ISplitViewTab = { ...base, id: 'split', type: TabType.SPLIT_VIEW, title: 'Split', splitRatio: 37, childTabs: [wiki, chat] };
let database: DataSource;
let service: AgentBrowserService;

beforeEach(async () => {
  database = await new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    synchronize: true,
    entities: [AgentBrowserTabEntity, AgentInstanceEntity, AgentDefinitionEntity, AgentInstanceMessageEntity],
  }).initialize();
  service = new AgentBrowserService();
  Object.assign(service, { dataSource: database, tabRepository: database.getRepository(AgentBrowserTabEntity) });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await database.destroy();
});

it('transfers a pinned chat in place, publishes once and keeps its original replay identity out of history', async () => {
  await service.addTab({ ...chat, isPinned: true }, 7);
  const notify = vi.spyOn(service.tabs$, 'next');
  await service.openWikiTab(chat.id, remote);
  expect(notify).toHaveBeenCalledOnce();
  const [parent] = await service.getAllTabs();
  expect(parent.id).not.toBe(chat.id);
  expect(await service.getActiveTabId()).toBe(parent.id);
  expect(parent).toMatchObject({
    type: TabType.SPLIT_VIEW,
    isPinned: true,
    title: 'Chat | Remote',
    splitRatio: 50,
    childTabs: [{ id: chat.id, initialMessage: 'Pending' }, { ...remote, type: TabType.WIKI_EMBED }],
  });
  expect(await database.getRepository(AgentBrowserTabEntity).find()).toMatchObject([{ id: parent.id, position: 7 }]);
  expect(await service.restoreClosedTab()).toBeNull();
  expect(await service.acknowledgeInitialMessage(chat.id, 'conversation', 'Pending')).toBe(true);
  await service.closeTab(parent.id);
  expect(await service.restoreClosedTab()).toMatchObject({ id: parent.id, childTabs: [{ id: chat.id }, remote] });
  expect(await service.getClosedTabs()).toEqual([]);
});

it('keeps the existing pane, ratio, order and activation when switching hosts or editing the nested chat', async () => {
  await service.addTab(split);
  await service.addTab({ ...chat, id: 'active' });
  await service.openWikiTab(chat.id, local);
  expect(await service.getActiveTabId()).toBe('active');
  const first = (await service.getAllTabs())[0] as ISplitViewTab;
  expect(first).toMatchObject({ id: split.id, splitRatio: 37, title: 'Local | Chat', childTabs: [{ id: wiki.id, ...local }, { id: chat.id }] });
  expect(first.childTabs[0]).not.toHaveProperty('peerId');
  await service.updateTab(wiki.id, remote);
  await service.updateTab(chat.id, { title: 'Renamed', agentId: 'other', initialMessage: undefined });
  expect((await service.getAllTabs())[0]).toMatchObject({
    title: 'Remote | Renamed',
    childTabs: [remote, { id: chat.id, agentId: 'other', title: 'Renamed' }],
  });
  await service.updateTab(wiki.id, local);
  const updated = (await service.getAllTabs())[0] as ISplitViewTab;
  expect(updated.title).toBe('Local | Renamed');
  expect(updated.childTabs[0]).not.toHaveProperty('peerId');
  expect(updated.childTabs[1]).not.toHaveProperty('initialMessage');
});

it('preserves a displaced non-Wiki pane as a background tab and consumes legacy closed rows', async () => {
  const other = { ...chat, id: 'other', title: 'Other', agentId: 'other-chat' };
  for (const child of [chat, other]) {
    await service.addTab(child);
    await service.closeTab(child.id);
  }
  await service.addTab({ ...split, childTabs: [chat, other] });
  const notify = vi.spyOn(service.tabs$, 'next');
  await service.openWikiTab(chat.id, remote);
  expect(notify).toHaveBeenCalledOnce();
  expect(await service.getAllTabs()).toMatchObject([
    { id: split.id, state: TabState.ACTIVE, childTabs: [{ id: chat.id }, remote] },
    { id: other.id, state: TabState.INACTIVE, agentId: other.agentId, initialMessage: 'Pending' },
  ]);
  expect(await service.restoreClosedTab()).toBeNull();
});

it('round-trips standalone Wiki provenance and clears only the peer on local selection', async () => {
  await service.addTab(wiki);
  await service.updateTab(wiki.id, { title: 'New title' });
  expect(await service.getAllTabs()).toMatchObject([{ ...remote, title: 'New title' }]);
  await service.updateTab(wiki.id, local);
  const [tab] = await service.getAllTabs();
  expect(tab).toMatchObject({ ...local, conversationId: chat.agentId });
  expect(tab).not.toHaveProperty('peerId');
});

it('rolls back a displaced pane and publishes nothing if saving the split fails', async () => {
  const other = { ...chat, id: 'sibling', title: 'Sibling' };
  await service.addTab({ ...split, childTabs: [chat, other] });
  const notify = vi.spyOn(service.tabs$, 'next');
  await database.query(`CREATE TRIGGER fail_split BEFORE UPDATE ON agent_browser_tabs
    WHEN OLD.id = 'split' BEGIN SELECT RAISE(ABORT, 'split failed'); END`);
  await expect(service.openWikiTab(chat.id, local)).rejects.toThrow('split failed');
  expect(notify).not.toHaveBeenCalled();
  expect(await service.getAllTabs()).toMatchObject([{ id: split.id, childTabs: [chat, other] }]);
});

it('does not publish an older in-flight chat snapshot after the split commits', async () => {
  await service.addTab(chat);
  const pending = Promise.withResolvers<IChatTab[]>();
  vi.spyOn(service, 'getAllTabs').mockReturnValueOnce(pending.promise);
  const stale = service.updateTabsObservable();
  const notify = vi.spyOn(service.tabs$, 'next');
  await service.openWikiTab(chat.id, remote);
  pending.resolve([chat]);
  await stale;
  expect(notify).toHaveBeenCalledOnce();
  expect(service.tabs$.value).toMatchObject([{ type: TabType.SPLIT_VIEW }]);
});

it('serializes repeated opens and chat updates without reviving a standalone row', async () => {
  await service.addTab(chat);
  await Promise.all([service.openWikiTab(chat.id, remote), service.updateTab(chat.id, { title: 'Next' }), service.openWikiTab(chat.id, local)]);
  expect(await service.getAllTabs()).toMatchObject([{ title: 'Next | Local', childTabs: [{ id: chat.id }, local] }]);
  const notify = vi.spyOn(service.tabs$, 'next');
  await expect(service.openWikiTab('missing', remote)).rejects.toThrow('Chat tab not found');
  expect(notify).not.toHaveBeenCalled();
});

it('never routes a local Ask Wiki request to a remote Wiki with the same ID', async () => {
  await service.addTab(split);
  const agent = {
    createAgent: vi.fn().mockResolvedValue({ id: 'new', agentDefId: 'assistant' }),
    getAgentMetadata: vi.fn().mockResolvedValue({ agentDefId: 'assistant' }),
    executeLocalAgentMessage: vi.fn(),
  };
  const workspace = { get: vi.fn().mockResolvedValue({ id: 'notes', name: 'Local' }) };
  vi.spyOn(container, 'get').mockImplementation(id => id === serviceIdentifier.Workspace ? workspace : agent);
  const created = await service.findOrCreateTalkWithAITab('notes', 'assistant', 'question');
  expect(created).not.toBe(split.id);
  expect(agent.executeLocalAgentMessage).not.toHaveBeenCalled();
  expect(await service.findOrCreateTalkWithAITab('notes', 'assistant', 'next')).toBe(created);
  expect(agent.executeLocalAgentMessage).toHaveBeenCalledOnce();
});
