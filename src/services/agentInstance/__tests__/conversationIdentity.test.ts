// @vitest-environment node
import 'reflect-metadata';
import { mergeDesktopAgentToolsIntoFrameworkConfig } from '@services/agentDefinition/frameworkConfig';
import { container } from '@services/container';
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
import { type AgentDefinition, createAgentLoopRunner, type ILLMProvider, type PortableLlmRequest, ProviderRegistry } from 'memeloop';
import { DataSource } from 'typeorm';
import { afterEach, expect, it, vi } from 'vitest';
import { appendLocalConversationEvent } from '../conversationEventStore';
import { hydrateConversationIdentity } from '../conversationIdentity';
import { getConversationMeta } from '../conversationListQueries';
import * as conversationTitle from '../conversationTitle';
import { AgentInstanceService } from '../index';
import { MemeLoopDesktopToolRegistry } from '../runtime/toolRegistry';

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
  vi.restoreAllMocks();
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
  const service = new AgentInstanceService();
  const updateTabsObservable = vi.fn();
  Object.assign(service, {
    dataSource: db,
    agentInstanceRepository: db.getRepository(AgentInstanceEntity),
    agentMessageRepository: db.getRepository(AgentInstanceMessageEntity),
    attachmentUploadStore: {},
    agentBrowserService: { tabs$: { observed: true }, updateTabsObservable },
    deviceNetworkService: { getLocalIdentity: async () => ({ peerId: 'desktop' }) },
    externalAPIService: external,
  });
  return { db, service, updateTabsObservable, external, generate, requests };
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

it('leaves the default identity and algorithmic avatar alone on new user messages, then names only on request', async () => {
  const f = await fixture();
  const naming = vi.spyOn(conversationTitle, 'generateConversationTitle');
  await f.service.appendLocalConversationEvent({
    kind: 'message',
    eventId: 'follow-up',
    conversationId: 'conversation',
    originNodeId: 'desktop',
    timestamp: 3,
    message: { messageId: 'follow-up', turnId: 'follow-up', role: 'user', content: 'New topic', parts: [{ type: 'text', text: 'New topic' }] },
  });
  const metadata = await f.service.getAgentMetadata('conversation');
  expect(metadata?.name).toBe('Task');
  expect(metadata?.shortName).toBeUndefined();
  expect(metadata?.avatarUrl).toBeFalsy();
  expect(naming).not.toHaveBeenCalled();
  expect(f.external.getAIConfig).not.toHaveBeenCalled();
  await f.service.regenerateConversationTitle('conversation');
  expect(naming).toHaveBeenCalledOnce();
  expect(f.generate).toHaveBeenCalledTimes(1);
  expect(f.requests[0].signal).toBeUndefined();
  expect(f.requests[0].messages[0].content).toContain('"shortName"');
  expect(f.requests[0].messages[0].content).toContain('New topic');
  expect(f.updateTabsObservable).toHaveBeenCalledOnce();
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
  await f.service.regenerateConversationTitle('conversation');
  expect(f.generate).toHaveBeenCalledOnce();
  expect(f.updateTabsObservable).not.toHaveBeenCalled();
  expect(await getConversationMeta(f.db, 'desktop', 'conversation')).toMatchObject({ title: 'Task' });
  expect((await hydrateConversationIdentity(f.db, 'conversation')).shortName).toBeUndefined();
});

it('updates only requested fields, allows revising tool names and avoids duplicate events and refreshes', async () => {
  const { db, service, updateTabsObservable } = await fixture();
  const signal = new AbortController().signal;
  const names = { title: 'Release notes', shortName: 'Astra' };
  const update = (input: Partial<typeof names>) => service.updateConversationIdentity('conversation', input, signal);
  const events = db.getRepository(ConversationEventEntity);
  expect(await update(names)).toEqual({ updated: names, protectedFields: [] });
  expect(await events.countBy({ kind: 'metadataPatch' })).toBe(2);
  const latest = await events.findOneByOrFail({ conversationId: 'conversation', originNodeId: 'desktop', originSequence: 3 });
  expect(JSON.parse(latest.eventJson).patch).toEqual(names);
  expect(await update(names)).toEqual({ updated: {}, protectedFields: [] });
  expect(await events.countBy({ kind: 'metadataPatch' })).toBe(2);
  expect(updateTabsObservable).toHaveBeenCalledOnce();
  await update({ title: 'Publish release' });
  expect(await service.getAgentMetadata('conversation')).toMatchObject({ name: 'Publish release', shortName: 'Astra' });
  await update({ shortName: 'Nova' });
  expect(await service.getConversationMeta('conversation')).toMatchObject({ title: 'Publish release', shortName: 'Nova' });
});

it('protects even a same-text manual rename and an independently synchronized short name', async () => {
  const { service, db } = await fixture();
  const signal = new AbortController().signal;
  await service.updateAgent('conversation', { name: 'Task' });
  const input = { title: 'Agent title', shortName: 'Astra' };
  expect(await service.updateConversationIdentity('conversation', input, signal)).toEqual({ updated: { shortName: 'Astra' }, protectedFields: ['title'] });
  expect(await service.getConversationMeta('conversation')).toMatchObject({ title: 'Task', shortName: 'Astra' });
  await appendLocalConversationEvent(db, {
    kind: 'metadataPatch',
    eventId: 'metadata:manual-short-name',
    conversationId: 'conversation',
    originNodeId: 'phone',
    timestamp: Date.now(),
    patch: { shortName: 'My choice' },
  });
  expect(await service.updateConversationIdentity('conversation', input, signal)).toEqual({ updated: {}, protectedFields: ['title', 'shortName'] });
  expect(await service.getAgentMetadata('conversation')).toMatchObject({ name: 'Task', shortName: 'My choice' });
});

it('does not write identity events for aborted, missing, volatile or closed conversations', async () => {
  const { db, service, updateTabsObservable } = await fixture();
  const update = (id: string, signal = new AbortController().signal) => service.updateConversationIdentity(id, { title: 'New' }, signal);
  await expect(update('conversation', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  await expect(update('missing')).rejects.toThrow('unavailable');
  const instances = db.getRepository(AgentInstanceEntity);
  await instances.update('conversation', { volatile: true });
  await expect(update('conversation')).rejects.toThrow('unavailable');
  await instances.update('conversation', { volatile: false, closed: true });
  await expect(update('conversation')).rejects.toThrow('unavailable');
  expect(await db.getRepository(ConversationEventEntity).countBy({ kind: 'metadataPatch' })).toBe(1);
  expect(updateTabsObservable).not.toHaveBeenCalled();
});

it('runs updateConversationIdentity from runToolScript in the current conversation without image tools', async () => {
  const { service, external } = await fixture();
  vi.spyOn(container, 'get').mockReturnValue(service);
  const tools = new MemeLoopDesktopToolRegistry();
  const agentTools = [{ toolId: 'updateConversationIdentity', parameters: { updateConversationIdentityParam: {} } }];
  const definition: AgentDefinition = {
    id: 'definition',
    name: 'Definition',
    description: 'Conversation identity test',
    version: '1',
    systemPrompt: 'Test',
    tools: [],
    agentTools,
    agentFrameworkConfig: mergeDesktopAgentToolsIntoFrameworkConfig(undefined, agentTools),
  };
  vi.spyOn(service, 'getAgentDefinition').mockResolvedValue(definition);
  const requests: PortableLlmRequest[] = [];
  const provider: ILLMProvider = {
    name: 'test',
    async *chat(request) {
      requests.push(request);
      if (requests.length === 1) {
        const source = `export default async function({ tools }) {
          return await tools.call('updateConversationIdentity', { title: '  Release notes  ', shortName: '小栈' });
        }`;
        yield { type: 'tool-call', toolCallId: 'script', toolName: 'runToolScript', input: { source } };
        yield { type: 'finish', finishReason: 'tool-calls' };
      } else {
        yield { type: 'text-delta', id: 'answer', text: 'Done' };
        yield { type: 'finish', finishReason: 'stop' };
      }
    },
  };
  const modelProviderRegistry = new ProviderRegistry();
  modelProviderRegistry.register({ ownerId: 'host', kind: 'host' }, provider, { models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'chat-completions' }] });
  try {
    const runner = await createAgentLoopRunner({
      storage: service,
      localNodeId: 'desktop',
      llmProvider: provider,
      modelProviderRegistry,
      defaultModelConfig: { providerId: 'test', modelId: 'model' },
      tools,
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
    }, { conversationId: 'conversation', definitionId: 'definition' });
    const steps = [];
    for await (const step of runner!({ conversationId: 'conversation', message: 'Name this conversation' })) steps.push(step);
    expect(requests[0]?.tools?.map(tool => tool.name), JSON.stringify(steps)).toContain('runToolScript');
    expect(await service.getConversationMeta('conversation'), JSON.stringify(steps)).toMatchObject({ title: 'Release notes', shortName: '小栈' });
    expect(external.getAIConfig).not.toHaveBeenCalled();
  } finally {
    tools.dispose();
  }
});
