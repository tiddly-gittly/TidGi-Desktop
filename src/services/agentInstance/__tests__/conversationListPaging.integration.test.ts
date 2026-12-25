/** @vitest-environment node */
import 'reflect-metadata';

import type { Logger } from 'typeorm';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TabState, TabType } from '@/pages/Agent/types/tab';
import { withAgentTransaction } from '@services/database/agentTransaction';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ScheduledTaskEntity } from '@services/database/schema/agent';
import { AgentBrowserTabEntity } from '@services/database/schema/agentBrowser';
import { AgentGoalEntity } from '@services/database/schema/agentGoal';
import { ConversationBranchEntity, ConversationEditDraftEntity, ConversationForkEntity, ConversationWorkspaceChoiceEntity } from '@services/database/schema/conversationEditing';
import {
  AgentLoopCheckpointEntity,
  AgentRunExecutionLeaseEntity,
  AgentRunStateEntity,
  ConversationAttachmentReferenceEntity,
  ConversationEventEntity,
  ConversationEventSequenceEntity,
  ConversationListStateEntity,
  ConversationMessageDetailEntity,
  ConversationMetadataFieldEntity,
  ConversationTimelineEntryEntity,
  ConversationTimelineRankCheckpointEntity,
  ConversationTimelineStateEntity,
  ConversationTurnTombstoneEntity,
} from '@services/database/schema/conversationEvent';
import { WikiToolReceiptEntity } from '@services/database/schema/wikiToolReceipt';
import { updateAgent } from '../agentRepository';
import { appendLocalConversationEvent, insertConversationEventsIfAbsent } from '../conversationEventStore';
import { getConversationListPage } from '../conversationListQueries';
import { observeConversationListUpdates } from '../conversationListUpdates';
import { bumpConversationListRevision } from '../conversationStorageUtilities';
import { writeConversationTitle } from '../conversationTitle';

class ListQueryLogger implements Logger {
  public statements: string[] = [];
  public logQuery(query: string): void {
    this.statements.push(query);
  }
  public logQueryError(): void {}
  public logQuerySlow(): void {}
  public logSchemaBuild(): void {}
  public logMigration(): void {}
  public log(): void {}
  public reset(): void {
    this.statements = [];
  }
}

describe('revisioned conversation directory paging', () => {
  let dataSource: DataSource;
  const logger = new ListQueryLogger();

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [
        AgentDefinitionEntity,
        AgentInstanceEntity,
        AgentInstanceMessageEntity,
        AgentBrowserTabEntity,
        ScheduledTaskEntity,
        AgentGoalEntity,
        AgentLoopCheckpointEntity,
        AgentRunStateEntity,
        AgentRunExecutionLeaseEntity,
        ConversationBranchEntity,
        ConversationEditDraftEntity,
        ConversationForkEntity,
        ConversationWorkspaceChoiceEntity,
        WikiToolReceiptEntity,
        ConversationAttachmentReferenceEntity,
        ConversationEventEntity,
        ConversationEventSequenceEntity,
        ConversationListStateEntity,
        ConversationMessageDetailEntity,
        ConversationMetadataFieldEntity,
        ConversationTimelineEntryEntity,
        ConversationTimelineRankCheckpointEntity,
        ConversationTimelineStateEntity,
        ConversationTurnTombstoneEntity,
      ],
      synchronize: true,
      logging: ['query'],
      logger,
    });
    await dataSource.initialize();
    await dataSource.getRepository(AgentDefinitionEntity).insert({
      id: 'definition',
      name: 'Directory test',
      description: '',
      systemPrompt: '',
      tools: [],
      version: '1.0.0',
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });
    for (let start = 0; start < 10_000; start += 500) {
      const instances = Array.from({ length: 500 }, (_, offset) => {
        const index = start + offset;
        const id = `conversation-${index.toString().padStart(5, '0')}`;
        return {
          id,
          agentDefId: 'definition',
          name: `Conversation ${index}`,
          status: { state: 'completed' as const },
          created: new Date(index),
          modified: new Date(index),
          closed: false,
          volatile: false,
        };
      });
      await dataSource.getRepository(AgentInstanceEntity).insert(instances);
      await dataSource.getRepository(ConversationTimelineStateEntity).insert(instances.map((instance, offset) => {
        const index = start + offset;
        return {
          conversationId: instance.id,
          revision: 1,
          totalMessages: index,
          totalTurns: Math.floor(index / 2),
          totalEntries: Math.floor(index / 2),
          lastMessagePreview: `last ${index}`,
          lastMessageTimestamp: index,
        };
      }));
    }
    await dataSource.getRepository(ConversationListStateEntity).insert({ id: 1, revision: 7 });
  }, 30_000);

  afterAll(async () => {
    await dataSource.destroy();
  });

  it('reads 200 of 10k conversations with constant query count and no OFFSET', async () => {
    logger.reset();
    const startedAt = performance.now();
    const first = await getConversationListPage(dataSource, 'desktop-node', {
      limit: 100,
      maxBytes: 256 * 1024,
    });
    expect(first.reset).toBe(false);
    if (first.reset) throw new Error('unexpected reset');
    const second = await getConversationListPage(dataSource, 'desktop-node', {
      limit: 100,
      maxBytes: 256 * 1024,
      expectedRevision: first.revision,
      beforeCursor: first.endCursor,
    });
    const elapsedMs = performance.now() - startedAt;
    expect(second.reset).toBe(false);
    if (second.reset) throw new Error('unexpected reset');
    expect(first.total).toBe(10_000);
    expect(first.items).toHaveLength(100);
    expect(second.items).toHaveLength(100);
    expect(first.items[0]?.conversationId).toBe('conversation-09999');
    expect(second.items[0]?.conversationId).toBe('conversation-09899');
    expect(logger.statements).toHaveLength(4);
    expect(logger.statements.some(statement => /\bOFFSET\b/i.test(statement))).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(first), 'utf8')).toBeLessThan(256 * 1024);
    expect(elapsedMs).toBeLessThan(300);
    console.info('conversation-list-performance', { elapsedMs, statements: logger.statements.length });
  });

  it('binds cursors to revision and exact query scope', async () => {
    const page = await getConversationListPage(dataSource, 'desktop-node', {
      limit: 10,
      maxBytes: 64 * 1024,
    });
    if (page.reset) throw new Error('unexpected reset');
    await expect(getConversationListPage(dataSource, 'desktop-node', {
      limit: 10,
      maxBytes: 64 * 1024,
      expectedRevision: '6',
      beforeCursor: page.endCursor,
    })).resolves.toEqual({ reset: true, revision: '7' });
    await expect(getConversationListPage(dataSource, 'desktop-node', {
      limit: 10,
      maxBytes: 64 * 1024,
      expectedRevision: page.revision,
      beforeCursor: page.endCursor,
      query: { definitionId: 'different' },
    })).resolves.toEqual({ reset: true, revision: '7' });
  });

  it('continues in both directions when byte limits cut a page shorter than the row limit', async () => {
    const query = { conversationIds: ['conversation-09997', 'conversation-09998', 'conversation-09999'], definitionIds: ['definition'] };
    const options = { limit: 10, maxBytes: 64 * 1024, query };
    const page = await getConversationListPage(dataSource, 'desktop-node', options);
    if (page.reset) throw new Error('unexpected reset');
    const one = await getConversationListPage(dataSource, 'desktop-node', { ...options, limit: 1 });
    const maxBytes = Buffer.byteLength(JSON.stringify(one)) + 8;
    const older = await getConversationListPage(dataSource, 'desktop-node', { ...options, maxBytes });
    expect(older).toMatchObject({ items: [{ conversationId: 'conversation-09999' }], total: 3, hasMoreBefore: true });
    const newer = await getConversationListPage(dataSource, 'desktop-node', {
      ...options,
      maxBytes,
      afterCursor: page.endCursor,
      expectedRevision: page.revision,
    });
    expect(newer).toMatchObject({ items: [{ conversationId: 'conversation-09998' }], hasMoreAfter: true });
    await expect(getConversationListPage(dataSource, 'desktop-node', {
      ...options,
      beforeCursor: page.endCursor,
      expectedRevision: page.revision,
    })).resolves.toMatchObject({ items: [], total: 3, hasMoreBefore: false, hasMoreAfter: false });
    for (const excluded of [{ definitionIds: ['other-definition'] }, { definitionIds: [] }, { conversationIds: [] }]) {
      await expect(getConversationListPage(dataSource, 'desktop-node', { ...options, query: { ...query, ...excluded } }))
        .resolves.toMatchObject({ items: [], total: 0, hasMoreBefore: false, hasMoreAfter: false });
    }
    await expect(getConversationListPage(dataSource, 'desktop-node', { ...options, maxBytes: 128 }))
      .rejects.toThrow('conversation_list_item_exceeds_byte_budget');
  });
  it('invalidates the mounted directory after remote sync, rename and archive, only after commit', async () => {
    const pages: Array<ReturnType<typeof getConversationListPage>> = [];
    const subscription = observeConversationListUpdates(dataSource).subscribe(() => {
      pages.push(getConversationListPage(dataSource, 'desktop-node', { limit: 20, maxBytes: 256 * 1024, query: { conversationIds: ['live-directory'] } }));
    });
    try {
      expect(pages).toHaveLength(1);
      const remote = {
        kind: 'metadataPatch' as const,
        eventId: 'remote-directory-meta',
        conversationId: 'live-directory',
        originNodeId: 'phone-peer',
        originSequence: 1,
        lamportClock: 1,
        timestamp: Date.now(),
        patch: { definitionId: 'definition', title: 'Synced conversation', isUserInitiated: true },
      };
      await insertConversationEventsIfAbsent(dataSource, [remote]);
      expect(pages).toHaveLength(2);
      await expect(pages.at(-1)).resolves.toMatchObject({ total: 1, items: [{ title: 'Synced conversation' }] });
      await insertConversationEventsIfAbsent(dataSource, [remote]);
      expect(pages).toHaveLength(2);
      await appendLocalConversationEvent(dataSource, {
        kind: 'metadataPatch',
        eventId: 'rename-live-directory',
        conversationId: 'live-directory',
        originNodeId: 'desktop-node',
        timestamp: Date.now(),
        patch: { title: 'Renamed' },
      });
      await expect(pages.at(-1)).resolves.toMatchObject({ items: [{ title: 'Renamed' }] });
      const count = pages.length;
      await expect(withAgentTransaction(dataSource, async manager => {
        await manager.getRepository(AgentInstanceEntity).update('live-directory', { name: 'Uncommitted' });
        await bumpConversationListRevision(manager);
        expect(pages).toHaveLength(count);
        throw new Error('rollback fixture');
      })).rejects.toThrow('rollback fixture');
      expect(pages).toHaveLength(count);
      await withAgentTransaction(dataSource, async manager => {
        await updateAgent(manager.getRepository(AgentInstanceEntity), manager.getRepository(AgentInstanceMessageEntity), 'live-directory', { name: 'UI rename' });
        await bumpConversationListRevision(manager);
        expect(pages).toHaveLength(count);
      });
      expect(pages).toHaveLength(count + 1);
      await expect(pages.at(-1)).resolves.toMatchObject({ items: [{ title: 'UI rename' }] });
      const trash = { ...remote, eventId: 'trash', originSequence: 2, lamportClock: 3, patch: { lifecycle: { state: 'trash' as const, at: 123 } } };
      const tabs = dataSource.getRepository(AgentBrowserTabEntity);
      const data = { agentId: remote.conversationId };
      await tabs.insert([
        { id: 'closed', tabType: TabType.CHAT, title: 'closed', data, opened: false },
        { id: 'chat', tabType: TabType.CHAT, title: 'current', data, state: TabState.ACTIVE },
        { id: 'split', tabType: TabType.SPLIT_VIEW, title: 'mixed', data: { childTabs: [{ type: TabType.CHAT, ...data }, { type: TabType.WEB, title: 'Wiki' }] } },
      ]);
      await insertConversationEventsIfAbsent(dataSource, [trash]);
      expect(await tabs.find()).toMatchObject([{ id: 'split', title: 'Wiki', state: TabState.ACTIVE, data: { childTabs: [{ type: TabType.WEB }] } }]);
      await expect(pages.at(-1)).resolves.toMatchObject({ total: 0, items: [] });
      const list = (scope: 'trash' | 'sync') =>
        getConversationListPage(dataSource, 'desktop-node', {
          limit: 20,
          maxBytes: 256 * 1024,
          query: { scope, conversationIds: ['live-directory'], isUserInitiated: true },
        });
      await expect(list('trash')).resolves.toMatchObject({ total: 1, items: [{ lifecycle: trash.patch.lifecycle }] });
      await expect(list('sync')).resolves.toMatchObject({ total: 1 });
      await appendLocalConversationEvent(dataSource, {
        kind: 'metadataPatch',
        eventId: 'restore',
        conversationId: 'live-directory',
        originNodeId: 'desktop-node',
        timestamp: 124,
        patch: { lifecycle: { state: 'active', at: 124 } },
      });
      await insertConversationEventsIfAbsent(dataSource, [trash]);
      await expect(pages.at(-1)).resolves.toMatchObject({ total: 1 });
      await expect(list('trash')).resolves.toMatchObject({ total: 0 });
      const purge = { ...remote, eventId: 'purge', originSequence: 3, lamportClock: 5, patch: { lifecycle: { state: 'purged' as const, at: 125 } } };
      await insertConversationEventsIfAbsent(dataSource, [purge]);
      await insertConversationEventsIfAbsent(dataSource, [remote, { ...remote, eventId: 'late', originSequence: 4, lamportClock: 10 }]);
      await expect(list('trash')).resolves.toMatchObject({ total: 0 });
      await expect(list('sync')).resolves.toMatchObject({ items: [{ lifecycle: purge.patch.lifecycle }] });
      const events = await dataSource.getRepository(ConversationEventEntity).findBy({ conversationId: 'live-directory' });
      expect(events.filter(event => event.kind !== 'omitted').map(event => event.eventId)).toEqual(['purge']);
    } finally {
      subscription.unsubscribe();
    }
  });

  it('pages by creating device independently of the relay, current executor and later edits', async () => {
    const conversationIds = ['remote-a', 'remote-b', 'local-a', 'ambiguous', 'conversation-00001'];
    for (const id of conversationIds.slice(0, 4)) {
      const local = id === 'local-a';
      await insertConversationEventsIfAbsent(dataSource, [{
        kind: 'metadataPatch',
        eventId: id === 'remote-b' ? 'fork:phone-request:metadata' : `mobile-metadata:${id}`,
        conversationId: id,
        originNodeId: local ? 'desktop-node' : 'phone-peer',
        originSequence: 1,
        lamportClock: 1,
        timestamp: 1,
        patch: { definitionId: 'definition', title: id, executionPeerId: local ? 'phone-peer' : 'desktop-node' },
      }]);
      if (id === 'ambiguous') {
        await insertConversationEventsIfAbsent(dataSource, [{
          kind: 'metadataPatch',
          eventId: 'second-root',
          conversationId: id,
          originNodeId: 'tablet-peer',
          originSequence: 1,
          lamportClock: 1,
          timestamp: 1,
          patch: { definitionId: 'definition', title: id },
        }]);
      }
      await appendLocalConversationEvent(dataSource, {
        kind: 'metadataPatch',
        eventId: `rename:${id}`,
        conversationId: id,
        originNodeId: local ? 'phone-peer' : 'desktop-node',
        timestamp: 2,
        patch: { title: `Renamed ${id}` },
      });
    }
    const options = { limit: 1, maxBytes: 65536, query: { conversationIds, createdOnOtherDevice: true } };
    const first = await getConversationListPage(dataSource, 'desktop-node', options);
    if (first.reset) throw new Error('unexpected reset');
    expect(first).toMatchObject({ total: 2, items: [{ conversationId: 'remote-b' }] });
    const next = { ...options, expectedRevision: first.revision, beforeCursor: first.endCursor };
    await expect(getConversationListPage(dataSource, 'desktop-node', next)).resolves.toMatchObject({ total: 2, items: [{ conversationId: 'remote-a' }] });
    await expect(getConversationListPage(dataSource, 'phone-peer', next)).resolves.toMatchObject({ reset: true });
    await expect(getConversationListPage(dataSource, 'phone-peer', options)).resolves.toMatchObject({ total: 1, items: [{ conversationId: 'local-a' }] });
    await expect(getConversationListPage(dataSource, 'desktop-node', { ...options, query: { conversationIds } })).resolves.toMatchObject({ total: 5 });
  });

  it.each(['message', 'rename', 'remote'] as const)('hides a startup draft until its first %s change, then syncs its lifecycle', async change => {
    const conversationId = `startup-${change}`;
    const originNodeId = 'desktop-node';
    const instances = dataSource.getRepository(AgentInstanceEntity);
    await instances.insert({ id: conversationId, agentDefId: 'definition', status: { state: 'idle' }, startupDraft: true });
    const metadata = { kind: 'metadataPatch' as const, conversationId, originNodeId };
    await appendLocalConversationEvent(dataSource, {
      ...metadata,
      eventId: `metadata:create:${conversationId}`,
      timestamp: 1,
      patch: { definitionId: 'definition', title: 'New chat', executionPeerId: originNodeId, isUserInitiated: true },
    });
    const list = (scope: 'active' | 'sync' | 'trash') =>
      getConversationListPage(dataSource, originNodeId, {
        limit: 10,
        maxBytes: 64 * 1024,
        query: { scope, conversationIds: [conversationId], ...(scope === 'sync' && { isUserInitiated: true }) },
      });
    const empty = { total: 0, items: [] };
    await expect(instances.findOneByOrFail({ id: conversationId })).resolves.toMatchObject({ startupDraft: true, closed: false, volatile: false });
    await expect(list('active')).resolves.toMatchObject(empty);
    await expect(list('sync')).resolves.toMatchObject(empty);

    if (change === 'message') {
      await appendLocalConversationEvent(dataSource, {
        kind: 'message',
        conversationId,
        originNodeId,
        eventId: 'first-message',
        timestamp: 2,
        message: { messageId: 'first-message', turnId: 'first-message', role: 'user', content: 'Hi', parts: [{ type: 'text', text: 'Hi' }] },
      });
    } else if (change === 'rename') {
      await withAgentTransaction(dataSource, manager => writeConversationTitle(manager, conversationId, originNodeId, 'Renamed'));
    } else {
      await appendLocalConversationEvent(dataSource, { ...metadata, eventId: 'select-host', timestamp: 2, patch: { executionPeerId: 'remote-node' } });
    }
    const row = {
      conversationId,
      messageCount: change === 'message' ? 1 : 0,
      title: change === 'rename' ? 'Renamed' : 'New chat',
      executionPeerId: change === 'remote' ? 'remote-node' : originNodeId,
    };
    for (const scope of ['active', 'sync'] as const) {
      await expect(list(scope)).resolves.toMatchObject({ total: 1, items: [row] });
    }

    const lifecycle = { state: 'trash' as const, at: Date.now() };
    await appendLocalConversationEvent(dataSource, { ...metadata, eventId: `trash:${conversationId}`, timestamp: lifecycle.at, patch: { lifecycle } });
    await expect(list('active')).resolves.toMatchObject(empty);
    for (const scope of ['trash', 'sync'] as const) {
      await expect(list(scope)).resolves.toMatchObject({ total: 1, items: [{ conversationId, lifecycle }] });
    }
  });
});
