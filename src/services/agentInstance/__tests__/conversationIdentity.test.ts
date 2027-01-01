// @vitest-environment node
import 'reflect-metadata';
import { container } from '@services/container';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '@services/database/schema/agent';
import { ConversationWorkspaceChoiceEntity } from '@services/database/schema/conversationEditing';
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
import serviceIdentifier from '@services/serviceIdentifier';
import { type AgentDefinition, createAgentLoopRunner, type ILLMProvider, type PortableLlmRequest, ProviderRegistry, type ToolDefinition } from 'memeloop';
import { mkdir, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DataSource } from 'typeorm';
import { afterEach, expect, it, vi } from 'vitest';
import { appendLocalConversationEvent, rebuildConversationEventProjection } from '../conversationEventStore';
import { hydrateConversationIdentity } from '../conversationIdentity';
import { getConversationMeta } from '../conversationListQueries';
import * as conversationTitle from '../conversationTitle';
import { conversationToolSelection } from '../conversationToolSelection';
import { AgentInstanceService } from '../index';
import { MemeLoopDesktopToolRegistry } from '../runtime/toolRegistry';
import { updateConversationIdentityDefinition } from '../tools/updateConversationIdentity';
import { wikiCreateDefinition } from '../tools/wikiCreate';

const entities = [
  AgentDefinitionEntity,
  AgentInstanceEntity,
  AgentInstanceMessageEntity,
  AgentLoopCheckpointEntity,
  ConversationAttachmentReferenceEntity,
  ConversationWorkspaceChoiceEntity,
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
async function fixture({ title = 'Task', withQuestion = true } = {}) {
  const db = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities, synchronize: true });
  await db.initialize();
  databases.push(db);
  await db.getRepository(AgentDefinitionEntity).save({
    id: 'definition',
    name: 'Definition',
    description: '',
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
    patch: { definitionId: 'definition', title },
  });
  if (withQuestion) await appendLocalConversationEvent(db, userMessage('question', 'Task'));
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

function userMessage(id: string, content: string) {
  return {
    kind: 'message' as const,
    eventId: id,
    conversationId: 'conversation',
    originNodeId: 'desktop',
    timestamp: 2,
    message: { messageId: id, turnId: id, role: 'user' as const, content, parts: [{ type: 'text' as const, text: content }] },
  };
}

it('publishes the opening visible text as a replaceable title without a model call or wiki context', async () => {
  const { service, db, generate, external, updateTabsObservable } = await fixture({ title: 'Definition', withQuestion: false });
  const hidden = userMessage('hidden', 'Internal setup');
  await service.appendLocalConversationEvent({ ...hidden, message: { ...hidden.message, hidden: true } });
  expect(updateTabsObservable).not.toHaveBeenCalled();
  const prefix = '[Wiki Entry from wiki: Note]\nPrivate context\n[End Wiki Entry]\n\n';
  const question = userMessage('opening', `${prefix}Show the WikiText review table\nSecond line`);
  const opening = { ...question, message: { ...question.message, metadata: { wikiContextPrefixLength: prefix.length } } };
  expect(await service.appendLocalConversationEvent(opening)).toMatchObject({ kind: 'message', eventId: 'opening' });
  await service.appendLocalConversationEvent(opening);
  await service.appendLocalConversationEvent(userMessage('later', 'A different topic'));
  expect(await service.getAgentMetadata('conversation')).toMatchObject({ name: 'Show the WikiText review table' });
  expect(await service.getConversationMeta('conversation')).toMatchObject({ title: 'Show the WikiText review table' });
  const events = await db.getRepository(ConversationEventEntity).findBy({ kind: 'metadataPatch' });
  expect(events).toHaveLength(2);
  expect(JSON.parse(events.find(event => event.eventId !== 'metadata:create:conversation')!.eventJson).patch).toEqual({ title: 'Show the WikiText review table' });
  expect(updateTabsObservable).toHaveBeenCalledOnce();
  expect(external.getAIConfig).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
  const input = { title: 'Review', shortName: 'R' };
  expect(await service.updateConversationIdentity('conversation', input, new AbortController().signal)).toEqual({ updated: input, protectedFields: [] });
  expect(await service.getConversationMeta('conversation')).toMatchObject(input);
});

it.each(['manual', 'tool', 'custom', 'follow-up'])('keeps a %s title when appending visible text', async source => {
  const title = source === 'custom' ? 'Assigned by caller' : 'Definition';
  const { service, updateTabsObservable, external, db } = await fixture({ title, withQuestion: source === 'follow-up' });
  if (source === 'manual') await service.updateAgent('conversation', { name: title });
  if (source === 'tool') {
    const signal = new AbortController().signal;
    await service.updateConversationIdentity('conversation', { title: 'Tool title' }, signal);
    await service.updateConversationIdentity('conversation', { title }, signal);
  }
  const events = db.getRepository(ConversationEventEntity);
  const before = await events.countBy({ kind: 'metadataPatch' });
  updateTabsObservable.mockClear();
  await service.appendLocalConversationEvent(userMessage('new', 'Different title'));
  expect((await service.getAgentMetadata('conversation'))?.name).toBe(title);
  expect(await events.countBy({ kind: 'metadataPatch' })).toBe(before);
  expect(updateTabsObservable).not.toHaveBeenCalled();
  expect(external.getAIConfig).not.toHaveBeenCalled();
});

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

it('distinguishes an absent selection from an explicit clear and canonicalizes IDs', async () => {
  expect(conversationToolSelection({})).toBeUndefined();
  expect(conversationToolSelection({ disabledTools: [] })).toEqual([]);
  expect(conversationToolSelection({ disabledTools: ['wikiSearch', 'git', 'git'] })).toEqual(['git', 'wikiSearch']);
  expect(() => conversationToolSelection({ disabledTools: [''] })).toThrow();
  const { service } = await fixture();
  await service.updateAgent('conversation', { toolPolicy: { disabledTools: ['git'] } });
  await service.updateAgent('conversation', { toolPolicy: { disabledTools: [] } });
  expect((await service.getConversationMeta('conversation'))?.disabledTools).toEqual([]);
});

function mockExecutor(service: AgentInstanceService, sendRpc: () => Promise<{ groups: string[] }>) {
  const move = vi.fn(async (_input: { conversationId: string; fromNodeId: string; toNodeId: string }) => {});
  const syncWithDevice = vi.fn(async () => ({ complete: true }));
  Object.assign(service, {
    backgroundNode: { move },
    deviceNetworkService: { getLocalIdentity: async () => ({ peerId: 'desktop' }), syncWithDevice, sendRpc },
  });
  return { move, syncWithDevice };
}

it('pins an implicit local executor before sync and never transfers execution on failed handoff', async () => {
  const { service } = await fixture();
  const { move, syncWithDevice } = mockExecutor(service, async () => ({ groups: [] }));
  syncWithDevice.mockResolvedValueOnce({ complete: false });
  await expect(service.setConversationExecutionPeer('conversation', 'mwc')).rejects.toThrow('sync_incomplete');
  expect(move).not.toHaveBeenCalled();
  expect((await service.getConversationMeta('conversation'))?.executionPeerId).toBe('desktop');
  move.mockRejectedValueOnce(new Error('offline'));
  await expect(service.setConversationExecutionPeer('conversation', 'mwc')).rejects.toThrow('offline');
  expect(move).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'conversation', fromNodeId: 'desktop', toNodeId: 'mwc' }));
  expect((await service.getConversationMeta('conversation'))?.executionPeerId).toBe('desktop');
});

it('persists attached resources through location events without selecting defaults or refreshing tabs', async () => {
  const { db, service, updateTabsObservable } = await fixture({ withQuestion: false });
  Object.assign(service, { preferenceService: { getPreferences: () => ({ autoDownloadConversationAttachments: false }) } });
  const id = 'conversation';
  const wiki = { nodeId: 'desktop', type: 'wiki' as const, workspaceId: 'notes' };
  const peer = { ...wiki, nodeId: 'cli', name: 'Remote notes' };
  const folder = { nodeId: 'cli', type: 'folder' as const, path: '/repo' };
  const changed = vi.fn();
  const defaults = vi.fn();
  service.conversationLocationsChanged$.subscribe(changed);
  service.conversationFolderChanged$.subscribe(defaults);
  service.conversationWorkspaceChanged$.subscribe(defaults);
  await expect(service.setConversationResources(id, [{ ...peer, nodeId: '' }])).rejects.toThrow('invalid_conversation_resources');
  await service.setConversationResources(id, [wiki, peer, folder, peer]);
  await service.setConversationResources(id, [wiki, peer, folder]);
  expect(changed).toHaveBeenCalledExactlyOnceWith(id);
  expect((await service.getConversationLocations(id)).resources).toEqual([wiki, peer, folder]);
  await service.setConversationResources(id, [peer, folder]);
  await rebuildConversationEventProjection(db, id);
  expect((await service.getConversationMeta(id))?.resources).toEqual([peer, folder]);
  await service.insertConversationEventsIfAbsent([{
    kind: 'metadataPatch',
    conversationId: id,
    originNodeId: 'cli',
    eventId: 'remote:clear',
    originSequence: 1,
    lamportClock: 10,
    timestamp: 10,
    patch: { resources: [] },
  }]);
  expect(changed).toHaveBeenCalledTimes(3);
  expect(await service.getConversationLocations(id)).toMatchObject({ resources: [] });
  expect(defaults).not.toHaveBeenCalled();
  expect(updateTabsObservable).not.toHaveBeenCalled();
});

it.each(['new', 'empty', 'cloned'])('binds a %s project Wiki through the actual conversation workspace setter', async kind => {
  const { service } = await fixture();
  const temporary = await mkdtempDisposable(path.join(tmpdir(), 'tidgi-project-wiki-'));
  const records = new Map<string, object>();
  const workspaceService = {
    getWorkspacesAsList: async () => [...records.values()],
    get: async (id: string) => records.get(id),
    create: async (config: object) => {
      const workspace = { ...config, id: 'project-id' };
      records.set(workspace.id, workspace);
      return workspace;
    },
  };
  Object.assign(service, { workspaceService });
  const copyWikiTemplate = vi.fn();
  const initializeWorkspaceView = vi.fn();
  const services = new Map<unknown, unknown>([
    [serviceIdentifier.AgentInstance, service],
    [serviceIdentifier.Workspace, workspaceService],
    [serviceIdentifier.Wiki, { copyWikiTemplate }],
    [serviceIdentifier.WorkspaceView, { initializeWorkspaceView }],
  ]);
  vi.spyOn(container, 'get').mockImplementation(id => services.get(id));
  async function execute(definition: ToolDefinition, input: object) {
    const toolId = definition.toolId;
    let result: Record<string, unknown> = {};
    await definition.onResponseComplete?.({
      toolCall: { found: true, toolId },
      workflowContext: { agent: { id: 'conversation' } },
      async executeToolCall(name: string, run: (parameters: unknown, signal: AbortSignal) => Promise<{ data: string }>) {
        result = JSON.parse((await run(definition.llmToolSchemas![name].parse(input), new AbortController().signal)).data);
      },
    } as never);
    return result;
  }
  try {
    const parent = path.join(await realpath(temporary.path), 'projects', 'nested');
    const folder = path.join(parent, 'Project');
    const info = path.join(folder, 'tiddlywiki.info');
    const config = path.join(folder, 'tidgi.config.json');
    const original = JSON.stringify({ description: 'Cloned project', plugins: [] }, null, 2);
    if (kind !== 'new') await mkdir(folder, { recursive: true });
    if (kind === 'cloned') {
      await writeFile(info, original);
      await writeFile(config, '{"id":"foreign"}');
    }
    const { workspaceId } = await execute(wikiCreateDefinition, { folder });
    expect(workspaceId).toBe('project-id');
    if (kind === 'new') {
      expect(await realpath(parent)).toBe(parent);
      expect(copyWikiTemplate).toHaveBeenCalledExactlyOnceWith(parent, 'Project');
    } else {
      expect(copyWikiTemplate).not.toHaveBeenCalled();
      if (kind === 'cloned') {
        expect(await readFile(info, 'utf8')).toBe(original);
        expect(await readFile(config, 'utf8')).toBe('{"id":"foreign"}');
        expect(records.get('project-id')).toMatchObject({ useTidgiConfig: false, hibernateWhenUnused: true });
        expect(initializeWorkspaceView).toHaveBeenCalledWith(expect.anything(), { isNew: false, from: 'load-existing', syncImmediately: false });
      } else {
        expect(JSON.parse(await readFile(info, 'utf8'))).toMatchObject({ description: 'Project' });
      }
    }
    expect(await execute(wikiCreateDefinition, { folder })).toMatchObject({ workspaceId });
    expect(initializeWorkspaceView).toHaveBeenCalledTimes(1);
    expect(await service.getConversationWorkspace('conversation')).toBeUndefined();
    await execute(updateConversationIdentityDefinition, { wiki: workspaceId });
    expect(await service.getConversationWorkspace('conversation')).toBe(workspaceId);
    expect(await service.getConversationLocations('conversation')).toMatchObject({ wiki: { nodeId: 'desktop', workspaceId } });
  } finally {
    await temporary.remove();
  }
});

it('asks the selected executor for tool groups without transmitting local prompts or settings', async () => {
  const { service } = await fixture();
  const sendRpc = vi.fn(async () => ({ groups: ['bash', 'readFile'] }));
  mockExecutor(service, sendRpc);
  await service.setConversationExecutionPeer('conversation', 'mwc');
  expect(await service.getConversationToolGroups('conversation')).toEqual({ remote: true, groups: ['bash', 'readFile'] });
  expect(sendRpc).toHaveBeenCalledWith('mwc', 'memeloop.chat.getConversationToolGroups', { conversationId: 'conversation' });
});

it('projects only registered call names and scopes remote metadata to advertised groups', async () => {
  const { service } = await fixture();
  const groups = ['wikiSearch', 'tiddler-search', 'git', 'todoWrite', 'conversation-update'];
  Object.assign(service, { memeLoopRuntime: { getCoreRuntime: async () => ({ getConversationToolGroups: async () => groups }) } });
  const registry = new MemeLoopDesktopToolRegistry();
  try {
    const local = await service.getConversationToolGroups('conversation');
    expect(local).toMatchObject({ remote: false, groups });
    expect(local.callsByGroup?.wikiSearch).toEqual(registry.getToolCallNames('wikiSearch'));
    expect(local.callsByGroup?.git).toEqual(registry.getToolCallNames('git'));
    expect(local.callsByGroup).not.toHaveProperty('conversation-update');
    const remoteGroups = ['git', 'tiddler-search', 'todoWrite'];
    mockExecutor(service, async () => ({ groups: remoteGroups }));
    await service.setConversationExecutionPeer('conversation', 'mwc');
    expect(await service.getConversationToolGroups('conversation')).toEqual({
      remote: true,
      groups: remoteGroups,
      callsByGroup: { git: registry.getToolCallNames('git') },
    });
  } finally {
    registry.dispose();
  }
});

it('publishes only tool IDs, preserves the selection across prompt edits and honors a remote clear', async () => {
  const { db, service } = await fixture();
  const options = { git: { approval: { mode: 'confirm' } } };
  const toolPolicy = { disabledTools: ['wikiSearch', 'git'], options };
  const workflowInputs = { folder: 'private folder' };
  await service.updateAgent('conversation', { contributions: { prompts: [{ id: 'local', text: 'private draft' }] }, toolPolicy, workflowInputs });
  await service.updateAgent('conversation', { contributions: { prompts: [] }, toolPolicy });
  const events = await service.getConversationEventPage('conversation', {
    limit: 10,
    ranges: [{ originNodeId: 'desktop', fromExclusive: 2, toInclusive: 4 }],
  });
  expect(events.items.map(event => event.kind === 'metadataPatch' && event.patch)).toEqual([{ disabledTools: ['git', 'wikiSearch'] }]);
  expect((await service.getAgentMetadata('conversation'))?.toolPolicy?.disabledTools).toEqual(['git', 'wikiSearch']);
  expect(await service.getConversationMeta('conversation')).not.toHaveProperty('instanceDelta');
  await appendLocalConversationEvent(db, {
    kind: 'metadataPatch',
    eventId: 'clear',
    conversationId: 'conversation',
    originNodeId: 'phone',
    timestamp: 5,
    patch: { disabledTools: [] },
  });
  expect((await getConversationMeta(db, 'desktop', 'conversation'))?.disabledTools).toEqual([]);
  const current = await service.getAgentMetadata('conversation');
  expect(current).toMatchObject({ contributions: { prompts: [] }, toolPolicy: { disabledTools: [], options }, workflowInputs });
});

it('leaves the opening title and algorithmic avatar alone on follow-ups, then regenerates only on request', async () => {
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

it('runs updateConversationIdentity from run-tool-script in the current conversation without image tools', async () => {
  const { service, external } = await fixture({ title: 'Definition', withQuestion: false });
  vi.spyOn(container, 'get').mockReturnValue(service);
  const tools = new MemeLoopDesktopToolRegistry();
  const definition: AgentDefinition = {
    id: 'definition',
    name: 'Definition',
    description: 'Conversation identity test',
    version: '1',
    workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
    contributions: { prompts: [{ id: 'system', role: 'system', text: 'Test' }] },
    toolPolicy: { allowedTools: ['conversation-update'], options: { 'conversation-update': {} } },
  };
  vi.spyOn(service, 'getAgentDefinition').mockResolvedValue(definition);
  const requests: PortableLlmRequest[] = [];
  let titleBeforeModel: string | undefined;
  const provider: ILLMProvider = {
    name: 'test',
    async *chat(request) {
      requests.push(request);
      if (requests.length === 1) {
        titleBeforeModel = (await service.getAgentMetadata('conversation'))?.name;
        const source = `export default async function({ tools }) {
          return await tools.call('conversation-update', { title: '  Release notes  ', shortName: '小栈' });
        }`;
        yield { type: 'tool-call', toolCallId: 'script', toolName: 'run-tool-script', input: { source } };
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
    for await (const step of runner!({ conversationId: 'conversation', message: 'Task Agent测试' })) steps.push(step);
    expect(titleBeforeModel).toBe('Task Agent测试');
    expect(requests[0]?.tools?.map(tool => tool.name), JSON.stringify(steps)).toContain('run-tool-script');
    expect(await service.getConversationMeta('conversation'), JSON.stringify(steps)).toMatchObject({ title: 'Release notes', shortName: '小栈' });
    expect(external.getAIConfig).not.toHaveBeenCalled();
  } finally {
    tools.dispose();
  }
});
