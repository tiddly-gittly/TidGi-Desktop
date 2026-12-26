/** @vitest-environment node */
import 'reflect-metadata';

import { withAgentTransaction } from '@/services/database/agentTransaction';
import { ConversationMetadataFieldEntity } from '@/services/database/schema/conversationEvent';
import type { BackgroundLedger } from 'memeloop';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopBackgroundTaskStore } from '../DesktopBackgroundTaskStore';

const ledger = (conversationId: string, version = 1): BackgroundLedger => ({ conversationId, version, tasks: [] });

describe('DesktopBackgroundTaskStore', () => {
  let database: DataSource;
  let directory: string | undefined;
  afterEach(async () => {
    if (database?.isInitialized) await database.destroy();
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('retries a rolled back first use, serializes competing stores and restores the winning batch', async () => {
    directory = await mkdtemp(join(tmpdir(), 'tidgi-background-'));
    database = new DataSource({ type: 'better-sqlite3', database: join(directory, 'tasks.sqlite') });
    const first = new DesktopBackgroundTaskStore(database);
    const second = new DesktopBackgroundTaskStore(database);
    await database.initialize();
    await expect(first.commit([ledger('parent'), ledger('child', 2)])).rejects.toThrow('background_version_conflict');
    expect(await first.listConversationIds()).toEqual([]);
    const winner = first.commit([ledger('parent'), ledger('child')]);
    const loser = second.commit([ledger('other'), ledger('child')]);
    await expect(Promise.allSettled([winner, loser])).resolves.toMatchObject([
      { status: 'fulfilled' },
      { status: 'rejected', reason: { message: 'background_version_conflict' } },
    ]);
    const next = ledger('child', 2);
    next.transfer = { conversationId: 'child', transferId: 'handoff', fromNodeId: 'a', toNodeId: 'b', phase: 'accepted' };
    const writing = second.commit([next]);
    next.transfer.phase = 'released';
    await writing;
    await database.destroy();
    await database.initialize();
    const restored = new DesktopBackgroundTaskStore(database);
    expect(await restored.listConversationIds()).toEqual(['child', 'parent']);
    expect(await restored.load('child')).toEqual({ ...next, transfer: { ...next.transfer, phase: 'accepted' } });
    await expect(restored.commit([ledger('parent', 2), ledger('child', 2)])).rejects.toThrow('background_version_conflict');
    expect(await restored.load('parent')).toEqual(ledger('parent'));
  });

  it('reclaims the matching ledger when a volatile preview is physically deleted', async () => {
    database = await new DataSource({ type: 'better-sqlite3', database: ':memory:' }).initialize();
    await database.query('CREATE TABLE agent_instances (id TEXT PRIMARY KEY)');
    await database.query("INSERT INTO agent_instances VALUES ('preview')");
    const store = new DesktopBackgroundTaskStore(database);
    await store.commit([ledger('preview'), ledger('keep')]);
    await database.query("DELETE FROM agent_instances WHERE id = 'preview'");
    expect(await store.listConversationIds()).toEqual(['keep']);
    expect(await store.load('preview')).toBeUndefined();
  });

  it('erases atomically with a newly inserted purge marker and rejects late writes', async () => {
    database = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [ConversationMetadataFieldEntity],
      synchronize: true,
    }).initialize();
    const store = new DesktopBackgroundTaskStore(database);
    await store.commit([ledger('c')]);
    const purge = {
      conversationId: 'c',
      field: 'lifecycle',
      valueJson: JSON.stringify({ state: 'purged', at: 1 }),
      lamportClock: 1,
      originNodeId: 'desktop',
      eventId: 'purge',
    };
    await expect(withAgentTransaction(database, async manager => {
      await manager.insert(ConversationMetadataFieldEntity, purge);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await store.load('c')).toEqual(ledger('c'));
    await database.manager.insert(ConversationMetadataFieldEntity, purge);
    expect(await store.load('c')).toBeUndefined();
    await expect(store.commit([ledger('c')])).rejects.toThrow('conversation_purged');
    expect(await store.listConversationIds()).toEqual([]);
  });
});
