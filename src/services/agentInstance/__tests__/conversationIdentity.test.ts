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
import type { IExternalAPIService } from '@services/externalAPI/interface';
import { waitForAIStreamResult } from '@services/externalAPI/waitForAIStreamResult';
import type { PortableLlmRequest } from 'memeloop';
import { DataSource } from 'typeorm';
import { afterEach, expect, it, vi } from 'vitest';
import { appendLocalConversationEvent } from '../conversationEventStore';
import { hydrateConversationIdentity } from '../conversationIdentity';
import { getConversationMeta } from '../conversationListQueries';
import { generateConversationTitle } from '../conversationTitle';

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

const databases: DataSource[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map(db => db.destroy()));
});
async function fixture() {
  const db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities, synchronize: true });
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
  await appendLocalConversationEvent(db, {
    kind: 'metadataPatch',
    eventId: 'metadata:create:conversation',
    conversationId: 'conversation',
    originNodeId: 'desktop',
    timestamp: 1,
    patch: { definitionId: 'definition', title: 'Task' },
  });
  await appendLocalConversationEvent(db, {
    kind: 'message',
    eventId: 'question',
    conversationId: 'conversation',
    originNodeId: 'desktop',
    timestamp: 2,
    message: { messageId: 'question', turnId: 'question', role: 'user', content: 'Task', parts: [{ type: 'text', text: 'Task' }] },
  });
  const generate = vi.fn<() => Promise<string>>(async () => '{"title":"Task","shortName":"小栈"}');
  const requests: PortableLlmRequest[] = [];
  const external = {
    getAIConfig: vi.fn(async () => ({ free: { providerId: 'test', modelId: 'small' } })),
    getProviderAccounts: vi.fn(async () => [{ providerId: 'test', models: [{ modelId: 'small', wireModelId: 'small', apiMode: 'chat-completions' }] }]),
    async *generatePortableLlm(request: PortableLlmRequest) {
      requests.push(request);
      yield { type: 'text-delta', id: 'title', text: await generate() };
      yield { type: 'finish', finishReason: 'stop' };
    },
  } as unknown as IExternalAPIService;
  return { db, external, generate, requests };
}

it('preserves the selected host independently of metadata author and later title changes', async () => {
  const { db } = await fixture();
  await appendLocalConversationEvent(db, {
    kind: 'metadataPatch',
    eventId: 'host',
    conversationId: 'conversation',
    originNodeId: 'phone',
    timestamp: 3,
    patch: { executionPeerId: 'mac' },
  });
  await appendLocalConversationEvent(db, {
    kind: 'metadataPatch',
    eventId: 'title',
    conversationId: 'conversation',
    originNodeId: 'relay',
    timestamp: 4,
    patch: { title: 'Updated' },
  });
  expect(await getConversationMeta(db, 'desktop', 'conversation')).toMatchObject({ title: 'Updated', executionPeerId: 'mac' });
  expect(await hydrateConversationIdentity(db, 'conversation')).toEqual({ executionPeerId: 'mac' });
});

it('writes both fields from one request even if the title is unchanged', async () => {
  const f = await fixture();
  expect(await generateConversationTitle(f.db, f.external, 'conversation', 'desktop', 'initial')).toBe(true);
  expect(f.generate).toHaveBeenCalledTimes(1);
  expect(f.requests[0].signal).toBeUndefined();
  expect(f.requests[0].messages[0].content).toContain('"shortName"');
  expect(await getConversationMeta(f.db, 'desktop', 'conversation')).toMatchObject({ title: 'Task', shortName: '小栈' });
  expect((await hydrateConversationIdentity(f.db, 'conversation')).shortName).toBe('小栈');
});

it('propagates cancellation to a pending summary and discards late text', async () => {
  const f = await fixture();
  const controller = new AbortController();
  f.generate.mockImplementation(async () => {
    controller.abort();
    return 'late';
  });
  await expect(waitForAIStreamResult('summary', await f.external.getAIConfig(), f.external, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.requests[0].signal).toBe(controller.signal);
});

it('preserves a same-text manual title event while the identity request is pending', async () => {
  const f = await fixture();
  f.generate.mockImplementation(async () => {
    await appendLocalConversationEvent(f.db, {
      kind: 'metadataPatch',
      eventId: 'metadata:manual',
      conversationId: 'conversation',
      originNodeId: 'desktop',
      timestamp: 3,
      patch: { title: 'Task' },
    });
    return '{"title":"Generated","shortName":"Astra"}';
  });
  expect(await generateConversationTitle(f.db, f.external, 'conversation', 'desktop', 'initial')).toBe(false);
  expect(await getConversationMeta(f.db, 'desktop', 'conversation')).toMatchObject({ title: 'Task' });
  expect((await hydrateConversationIdentity(f.db, 'conversation')).shortName).toBeUndefined();
});
