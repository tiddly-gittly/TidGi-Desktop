// @vitest-environment node
import 'reflect-metadata';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '@services/database/schema/agent';
import {
  AgentLoopCheckpointEntity,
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
import { type ConversationEvent, conversationEventAttachmentReferences } from 'memeloop';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DataSource } from 'typeorm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopAttachmentUploadStore } from '../attachmentUploadStore';
import { hydrateConversationAvatar, setConversationAvatar } from '../conversationAvatar';
import { conversationReferencesAttachment } from '../conversationEventQueries';
import { appendLocalConversationEvent, insertConversationEventsIfAbsent, rebuildConversationEventProjection } from '../conversationEventStore';
import { getConversationMeta } from '../conversationListQueries';

vi.mock('electron', () => ({ nativeImage: {} }));
const entities = [
  AgentDefinitionEntity,
  AgentInstanceEntity,
  AgentInstanceMessageEntity,
  AgentLoopCheckpointEntity,
  ConversationAttachmentReferenceEntity,
  ConversationEventEntity,
  ConversationEventSequenceEntity,
  ConversationListStateEntity,
  ConversationMessageDetailEntity,
  ConversationTurnTombstoneEntity,
  ConversationMetadataFieldEntity,
  ConversationTimelineStateEntity,
  ConversationTimelineEntryEntity,
  ConversationTimelineRankCheckpointEntity,
];

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXFkAAAAASUVORK5CYII=', 'base64');
const reference = { contentHash: 'sha256:' + createHash('sha256').update(png).digest('hex'), filename: 'avatar.png', mimeType: 'image/png', size: png.length };
const render = (bytes: Uint8Array) => 'data:image/png;base64,' + Buffer.from(bytes).toString('base64');
const roots: string[] = [];
const databases: DataSource[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).filter(db => db.isInitialized).map(db => db.destroy()));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function openDevice(root?: string) {
  root ??= await mkdtemp(path.join(tmpdir(), 'tidgi-avatar-sync-'));
  if (!roots.includes(root)) roots.push(root);
  const db = new DataSource({ type: 'better-sqlite3', database: path.join(root, 'isolated.sqlite'), entities, synchronize: true });
  await db.initialize();
  databases.push(db);
  await db.getRepository(AgentDefinitionEntity).save({
    id: 'definition',
    name: 'Definition',
    description: '',
    systemPrompt: '',
    tools: [],
    version: '1',
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
  const store = new DesktopAttachmentUploadStore(path.join(root, 'attachments'));
  await store.initialize();
  const events: ConversationEvent[] = [];
  const appendEvent = async (draft: Parameters<typeof appendLocalConversationEvent>[1]) => {
    const event = await appendLocalConversationEvent(db, draft);
    events.push(event);
    return event;
  };
  const setAvatar = (contentHash: string | null, conversationId = 'conversation') =>
    setConversationAvatar({ dataSource: db, store, conversationId, contentHash, originNodeId: 'source', appendEvent, render });
  return { db, store, root, events, appendEvent, setAvatar, hydrate: () => hydrateConversationAvatar(db, store, 'conversation', render) };
}
async function createConversation(device: Awaited<ReturnType<typeof openDevice>>, id = 'conversation') {
  await device.appendEvent({
    kind: 'metadataPatch',
    eventId: 'create:' + id,
    conversationId: id,
    originNodeId: 'source',
    timestamp: 1,
    patch: { definitionId: 'definition', title: 'Test' },
  });
}
async function upload(device: Awaited<ReturnType<typeof openDevice>>) {
  const session = await device.store.begin({ conversationId: 'conversation', filename: reference.filename, mimeType: reference.mimeType, totalBytes: png.length });
  const scope = { ...session, conversationId: 'conversation' };
  await device.store.write({ ...scope, offset: 0, data: png });
  await device.store.commit(scope);
}

describe('portable conversation avatar', () => {
  it.each(['events-first', 'blob-first'] as const)('hydrates on both devices and after restart (%s)', async order => {
    const source = await openDevice();
    const target = await openDevice();
    await createConversation(source);
    await upload(source);
    expect(await source.setAvatar(reference.contentHash)).toEqual({ avatarUrl: render(png) });
    expect(source.store.hasCommittedScope('conversation', reference)).toBe(false);
    const avatarEvent = source.events[1];
    expect(conversationEventAttachmentReferences(avatarEvent)).toEqual([reference]);
    expect(JSON.stringify(avatarEvent)).not.toContain('data:image/');
    expect(JSON.stringify(avatarEvent)).not.toContain(source.root);
    expect(Buffer.byteLength(JSON.stringify(avatarEvent))).toBeLessThan(1024);
    if (order === 'blob-first') await target.store.save(reference, png);
    await insertConversationEventsIfAbsent(target.db, source.events);
    if (order === 'events-first') {
      expect(await target.hydrate()).toBe('');
      const data = await source.store.readSyncRange(reference.contentHash, 0, png.length);
      await target.store.stageSyncChunk(reference, 0, data!);
      await target.store.commitSyncAttachment(reference.contentHash);
    }
    expect(await target.hydrate()).toBe(render(png));
    expect(await conversationReferencesAttachment(target.db, 'conversation', reference.contentHash)).toBe(true);
    expect((await getConversationMeta(target.db, 'target', 'conversation'))?.avatar).toEqual(reference);
    await target.db.destroy();
    const reopened = await openDevice(target.root);
    expect(await reopened.hydrate()).toBe(render(png));
    await rebuildConversationEventProjection(reopened.db, 'conversation');
    expect(await reopened.hydrate()).toBe(render(png));
    // Existing references remain authorized after the one-shot upload scope is consumed.
    await source.setAvatar(reference.contentHash);
    await source.setAvatar(null);
    await insertConversationEventsIfAbsent(reopened.db, source.events.slice(2).reverse());
    expect(await reopened.hydrate()).toBe('');
    expect((await getConversationMeta(reopened.db, 'target', 'conversation'))?.avatar).toBeNull();
  });
  it('rejects another conversation and arbitrary unreferenced blobs', async () => {
    const source = await openDevice();
    await createConversation(source);
    await createConversation(source, 'other');
    await source.store.save({ ...reference, filename: 'different-local-name.png' }, png);
    await expect(source.setAvatar(reference.contentHash)).rejects.toThrow('not authorized');
    await upload(source);
    await expect(source.setAvatar(reference.contentHash, 'other')).rejects.toThrow('not authorized');
    expect(source.store.hasCommittedScope('conversation', reference)).toBe(true);
    await source.setAvatar(reference.contentHash);
    expect(await source.hydrate()).toBe(render(png));
  });
});
