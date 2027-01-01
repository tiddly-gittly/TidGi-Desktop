/** @vitest-environment node */
import 'reflect-metadata';
import { TabState, TabType } from '@/pages/Agent/types/tab';
import { AgentDefinitionService } from '@services/agentDefinition';
import { getDefaultAgentDefinitionId } from '@services/agentDefinition/defaults';
import { WikiWorkflowBindings } from '@services/agentDefinition/wikiWorkflowBindings';
import { AgentInstanceService } from '@services/agentInstance';
import { appendLocalConversationEvent } from '@services/agentInstance/conversationEventStore';
import { getConversationMeta } from '@services/agentInstance/conversationListQueries';
import { createDesktopAgentDefinitionResolver } from '@services/agentInstance/runtime/runtime';
import { desktopWorkflowId } from '@services/agentInstance/workflowSettings';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '@services/database/schema/agent';
import { AgentBrowserTabEntity } from '@services/database/schema/agentBrowser';
import { ConversationWorkspaceChoiceEntity } from '@services/database/schema/conversationEditing';
import * as eventEntities from '@services/database/schema/conversationEvent';
import { WikiWorkflowBindingEntity } from '@services/database/schema/wikiWorkflowBinding';
import type { IWikiWorkspace } from '@services/workspaces/interface';
import {
  type AgentDefinition,
  type AgentLoopStep,
  createAgentInstanceFromDefinition,
  createAgentLoopRunner,
  materializeAgentInstanceModel,
  resolveAgentLoopCapabilities,
  type WorkflowContext,
} from 'memeloop';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { switchChatAssistant } from '../switchChatAssistant';

const oldDefinition: AgentDefinition = {
  id: 'old-assistant',
  description: 'test assistant',
  name: 'Old assistant',
  workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
  version: '1',
  contributions: { prompts: [{ id: 'system', text: 'original' }] },
};
const nextDefinition: AgentDefinition = {
  ...oldDefinition,
  id: 'new-assistant',
  name: 'New assistant',
  workflow: { kind: 'source', source: 'export default async function* () {}', name: 'new-assistant.mjs' },
  contributions: { prompts: [{ id: 'system', text: 'new template' }] },
};
const request = { tabId: 'chat', expectedConversationId: 'old-conversation', expectedDefinitionId: oldDefinition.id, definitionId: nextDefinition.id };
const workspaces = { get: async (id: string) => ({ id, name: `Wiki ${id}`, wikiFolderLocation: 'unused' } as IWikiWorkspace) };

describe('persisted prompt-editor assistant selection', () => {
  let dataSource: DataSource;
  let databasePath: string;
  const localDefinitions = () => {
    const service = new AgentDefinitionService();
    const wikiWorkflows = new WikiWorkflowBindings(dataSource, {
      workspaces,
      localPeerId: async () => 'local-peer',
      wiki: { wikiOperationInServer: vi.fn().mockResolvedValue([]) },
      confirm: vi.fn(),
    });
    Object.assign(service, {
      dataSource,
      agentDefRepository: dataSource.getRepository(AgentDefinitionEntity),
      workspaceService: workspaces,
      deviceNetwork: { getLocalIdentity: async () => ({ peerId: 'local-peer' }) },
      wikiWorkflows,
    });
    return service;
  };
  beforeEach(async () => {
    databasePath = join(tmpdir(), `tidgi-assistant-switch-${crypto.randomUUID()}.sqlite`);
    dataSource = await new DataSource({
      type: 'better-sqlite3',
      database: databasePath,
      synchronize: true,
      entities: [
        AgentDefinitionEntity,
        AgentInstanceEntity,
        AgentInstanceMessageEntity,
        AgentBrowserTabEntity,
        ConversationWorkspaceChoiceEntity,
        WikiWorkflowBindingEntity,
        ...Object.values(eventEntities),
      ],
    }).initialize();
    // save() fills nullable columns on its inputs. Keep the IPC fixtures free of SQLite nulls.
    await dataSource.getRepository(AgentDefinitionEntity).save([{ ...oldDefinition }, { ...nextDefinition }]);
    const previous = createAgentInstanceFromDefinition(oldDefinition, { id: request.expectedConversationId });
    await dataSource.getRepository(AgentInstanceEntity).save({
      ...previous,
      preview: false,
      contributions: { prompts: [{ id: 'system', text: 'private override' }] },
    });
    await dataSource.getRepository(AgentBrowserTabEntity).save({
      id: 'chat',
      title: 'Old conversation',
      tabType: TabType.CHAT,
      state: TabState.ACTIVE,
      opened: true,
      data: { agentId: previous.id, agentDefId: previous.agentDefId, initialMessage: 'pending', initialWikiTiddlers: [], workspaceId: 'wiki' },
    });
  });
  afterEach(async () => {
    await dataSource.destroy();
    await unlink(databasePath);
  });

  it('rejects a stale composer workflow before committing the prompt-editor binding', async () => {
    const definitions = new AgentDefinitionService();
    Object.assign(definitions, { dataSource, agentDefRepository: dataSource.getRepository(AgentDefinitionEntity) });
    await definitions.updateAgentDef({ id: oldDefinition.id, workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' } });
    const target = await definitions.saveAgentLoopScript({
      id: nextDefinition.id,
      source: 'export default function run(ctx) { ctx.finish("result"); }',
    });
    const choices = await definitions.getWorkflowChoices(request.expectedConversationId, oldDefinition.id);
    const currentKey = choices.find(item => item.definitionId === oldDefinition.id)!.key;
    const targetKey = choices.find(item => item.definitionId === target.id)!.key;
    const stale = { ...request, workflow: { scope: {}, currentKey, targetKey: 'previous' } };
    await expect(switchChatAssistant(dataSource, stale, target, 'local-peer')).rejects.toThrow('workflow has changed');
    const wrongWorkspace = { ...request, workflow: { scope: { workspaceId: 'other' }, currentKey, targetKey } };
    await expect(switchChatAssistant(dataSource, wrongWorkspace, target, 'local-peer')).rejects.toThrow('workspace has changed');
    expect(await dataSource.getRepository(eventEntities.ConversationEventEntity).count()).toBe(0);
    const result = await switchChatAssistant(dataSource, { ...request, workflow: { scope: {}, currentKey, targetKey } }, target, 'local-peer');
    expect(result).toEqual({ agentId: request.expectedConversationId, agentDefinitionId: oldDefinition.id });
    expect(await dataSource.getRepository(AgentInstanceEntity).count()).toBe(1);
    expect(await dataSource.getRepository(eventEntities.ConversationEventEntity).count()).toBe(0);
    expect((await dataSource.getRepository(AgentBrowserTabEntity).findOneByOrFail({ id: request.tabId })).data?.agentDefId).toBe(oldDefinition.id);
    await expect(switchChatAssistant(dataSource, { ...request, workflow: { scope: {}, currentKey, targetKey } }, target, 'local-peer')).rejects.toThrow('workflow has changed');
  });

  it('switches a Wiki workflow in place without opening a tab or bypassing stale-tab and workflow checks', async () => {
    const tabs = dataSource.getRepository(AgentBrowserTabEntity);
    await tabs.delete(request.tabId);
    const conversationId = request.expectedConversationId;
    const scope = { workspaceId: 'wiki' };
    await dataSource.getRepository(ConversationWorkspaceChoiceEntity).save({ conversationId, ...scope });
    await appendLocalConversationEvent(dataSource, {
      kind: 'message',
      eventId: 'history',
      conversationId,
      originNodeId: 'local-peer',
      timestamp: 1,
      message: { messageId: 'history', turnId: 'history', role: 'user', content: 'Keep this', parts: [{ type: 'text', text: 'Keep this' }] },
    });
    const definitions = new AgentDefinitionService();
    Object.assign(definitions, { dataSource, agentDefRepository: dataSource.getRepository(AgentDefinitionEntity), workspaceService: workspaces });
    await definitions.updateAgentDef({ id: oldDefinition.id, workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' } });
    const target = await definitions.saveAgentLoopScript({
      id: nextDefinition.id,
      source: 'export default function run(ctx) { ctx.finish("wiki"); }',
      metadata: { workspaceName: 'Wiki wiki' },
    });
    const choices = await definitions.getWorkflowChoices(conversationId, oldDefinition.id);
    const workflow = {
      scope,
      currentKey: choices.find(item => item.definitionId === oldDefinition.id)!.key,
      targetKey: choices.find(item => item.definitionId === target.id)!.key,
    };
    const wiki = { ...request, tabId: null };
    await expect(switchChatAssistant(dataSource, { ...request, workflow }, target, 'local-peer')).rejects.toThrow('tab has changed');
    await expect(switchChatAssistant(dataSource, wiki, target, 'local-peer')).rejects.toThrow('requires a workflow');
    await expect(switchChatAssistant(dataSource, { ...wiki, workflow: { ...workflow, targetKey: 'stale' } }, target, 'local-peer', workspaces)).rejects.toThrow(
      'workflow has changed',
    );
    await switchChatAssistant(dataSource, { ...wiki, workflow }, target, 'local-peer', workspaces);
    expect(await tabs.count()).toBe(0);
    expect(await dataSource.getRepository(AgentInstanceEntity).find()).toMatchObject([{
      id: conversationId,
      agentDefId: oldDefinition.id,
      contributions: { prompts: [{ id: 'system', text: 'private override' }] },
    }]);
    expect(await dataSource.getRepository(AgentInstanceMessageEntity).findBy({ conversationId })).toMatchObject([{ content: 'Keep this' }]);
  });

  it('follows the source Wiki only on an unused, unpinned landing conversation', async () => {
    const storage = new AgentInstanceService();
    const instances = dataSource.getRepository(AgentInstanceEntity);
    const agentDefId = getDefaultAgentDefinitionId();
    await dataSource.getRepository(AgentDefinitionEntity).save({ ...oldDefinition, id: agentDefId });
    Object.assign(storage, {
      dataSource,
      deviceNetworkService: { getLocalIdentity: async () => ({ peerId: 'local-peer' }) },
      workspaceService: { get: (id: string) => id === 'removed' ? undefined : workspaces.get(id) },
      agentInstanceRepository: instances,
      agentMessageRepository: dataSource.getRepository(AgentInstanceMessageEntity),
      getAgentMetadata: (id: string) => instances.findOneBy({ id }),
    });
    const id = 'landing';
    await instances.insert({ id, agentDefId, startupDraft: true, status: { state: 'idle' } });
    await appendLocalConversationEvent(dataSource, {
      kind: 'metadataPatch',
      eventId: `metadata:create:${id}`,
      conversationId: id,
      originNodeId: 'local-peer',
      timestamp: 1,
      patch: { definitionId: agentDefId, title: 'New chat', executionPeerId: 'local-peer', isUserInitiated: true },
    });
    await expect(storage.getOrCreateStartupDraft('a')).resolves.toMatchObject({ id });
    await expect(storage.getConversationWorkspace(id)).resolves.toBe('a');
    await expect(instances.findOneByOrFail({ id })).resolves.toMatchObject({ startupDraft: true });
    await expect(storage.getOrCreateStartupDraft('b')).resolves.toMatchObject({ id });
    await expect(storage.setConversationWorkspace(id, 'a', 'initial')).resolves.toBe('b');
    await storage.getOrCreateStartupDraft('removed');
    await expect(storage.setConversationWorkspace(id, 'removed')).rejects.toThrow('conversation_workspace_not_found');
    await expect(storage.getConversationWorkspace(id)).resolves.toBe('b');

    const choices = dataSource.getRepository(ConversationWorkspaceChoiceEntity);
    const { revision } = await choices.findOneByOrFail({ conversationId: id });
    await storage.setConversationWorkspace(id, 'b');
    await expect(choices.findOneByOrFail({ conversationId: id })).resolves.toMatchObject({ pinned: true, revision });
    await storage.getOrCreateStartupDraft('a');
    await expect(storage.getConversationWorkspace(id)).resolves.toBe('b');
    await storage.setConversationWorkspace(id, null);
    await expect(storage.getOrCreateStartupDraft('a')).resolves.toMatchObject({ id });
    await expect(storage.getConversationWorkspace(id)).resolves.toBeNull();

    const next = 'next-landing';
    await appendLocalConversationEvent(dataSource, {
      kind: 'message',
      eventId: 'first-message',
      conversationId: id,
      originNodeId: 'local-peer',
      timestamp: 1,
      message: { messageId: 'first-message', turnId: 'first-message', role: 'user', content: 'First', parts: [{ type: 'text', text: 'First' }] },
    });
    await expect(instances.findOneByOrFail({ id })).resolves.toMatchObject({ startupDraft: false });
    await instances.insert({ id: next, agentDefId, startupDraft: true, status: { state: 'idle' } });
    await expect(storage.getOrCreateStartupDraft('a')).resolves.toMatchObject({ id: next });
    await expect(storage.getConversationWorkspace(id)).resolves.toBeNull();
  });

  it('uses the saved Wiki for listing, switching and runtime resolution, then recovers in place', async () => {
    const conversationId = request.expectedConversationId;
    const definitions = localDefinitions();
    const storage = new AgentInstanceService();
    const instances = dataSource.getRepository(AgentInstanceEntity);
    Object.assign(storage, {
      dataSource,
      deviceNetworkService: { getLocalIdentity: async () => ({ peerId: 'local-peer' }) },
      workspaceService: workspaces,
      agentInstanceRepository: instances,
      agentMessageRepository: dataSource.getRepository(AgentInstanceMessageEntity),
      getAgentMetadata: async (id: string) => instances.findOneBy({ id }),
    });
    const resolve = createDesktopAgentDefinitionResolver({ agentDefinitionService: definitions, agentInstanceService: storage, fallbackAgentId: conversationId });
    const fallback = await definitions.createAgentDef({ ...oldDefinition, id: getDefaultAgentDefinitionId() });
    const target = await definitions.saveAgentLoopScript({
      id: nextDefinition.id,
      metadata: { workspaceName: 'Wiki a' },
      source: 'export default function run(ctx) { ctx.finish("A"); }',
    });
    const changed = vi.fn();
    const subscription = storage.conversationWorkspaceChanged$.subscribe(changed);
    await storage.setConversationWorkspace(conversationId, 'a');
    expect(await definitions.getWorkflowChoices(conversationId, target.id)).toEqual([]);
    const choices = await definitions.getWorkflowChoices(conversationId, oldDefinition.id);
    const workflow = {
      currentKey: choices.find(item => item.definitionId === oldDefinition.id)!.key,
      targetKey: choices.find(item => item.definitionId === target.id)!.key,
      scope: { workspaceId: 'a', workspaceName: 'Wiki a' },
    };
    await expect(switchChatAssistant(dataSource, request, target, 'local-peer', workspaces)).rejects.toThrow('workflow picker');
    await storage.setConversationWorkspace(conversationId, 'b');
    expect(await definitions.getWorkflowChoices(conversationId, oldDefinition.id)).toEqual([]);
    await expect(switchChatAssistant(dataSource, { ...request, workflow }, target, 'local-peer', workspaces)).rejects.toThrow('workspace has changed');
    const spoofed = { ...workflow, scope: { workspaceId: 'b', workspaceName: 'Wiki a' } };
    await expect(switchChatAssistant(dataSource, { ...request, workflow: spoofed }, target, 'local-peer', workspaces)).rejects.toThrow('workspace has changed');
    await storage.setConversationWorkspace(conversationId, 'a');
    await switchChatAssistant(dataSource, { ...request, workflow }, target, 'local-peer', workspaces);
    const selected = (await resolve(oldDefinition.id))!;
    expect(selected).toMatchObject({ id: oldDefinition.id, workflow: { kind: 'source', source: 'export default function run(ctx) { ctx.finish("A"); }' } });
    expect(desktopWorkflowId(selected)).toBe(`profile:${target.id}`);
    await storage.setConversationWorkspace(conversationId, 'b');
    expect((await resolve(oldDefinition.id))?.workflow).toEqual(oldDefinition.workflow);
    await storage.setConversationWorkspace(conversationId, 'a');
    expect((await resolve(oldDefinition.id))?.workflow).toEqual(oldDefinition.workflow);
    // A scoped identity must have a safe recovery path when the workspace changes.
    await instances.update(conversationId, { agentDefId: target.id });
    const runs = dataSource.getRepository(eventEntities.AgentRunStateEntity);
    await runs.save({
      conversationId,
      definitionId: target.id,
      runId: 'busy',
      turnId: 'turn',
      requestPeerId: 'peer',
      requestId: 'request',
      payloadDigest: 'digest',
      state: 'queued',
      acceptedAt: 1,
      updatedAt: 1,
    });
    await expect(storage.setConversationWorkspace(conversationId, 'b')).rejects.toThrow('current workflow');
    expect(await storage.getConversationWorkspace(conversationId)).toBe('a');
    await runs.delete({ runId: 'busy' });
    await storage.setConversationWorkspace(conversationId, 'b');
    expect(changed).toHaveBeenLastCalledWith({ conversationId, workspaceId: 'b' });
    subscription.unsubscribe();
    const rawLookup = vi.spyOn(storage, 'getAgentDefinition').mockResolvedValue(target);
    await expect(resolveAgentLoopCapabilities({ storage, resolveAgentDefinition: resolve }, { conversationId, definitionId: target.id }))
      .rejects.toThrow('Workflow unavailable');
    expect(rawLookup).not.toHaveBeenCalled();
    const recovery = await definitions.getWorkflowChoices(conversationId, target.id);
    expect(recovery).toMatchObject([{ definitionId: target.id, unavailable: true }, { definitionId: fallback.id }]);
    const restore = {
      ...request,
      expectedDefinitionId: target.id,
      definitionId: fallback.id,
      workflow: { currentKey: recovery[0].key, targetKey: recovery[1].key, scope: { workspaceId: 'b' } },
    };
    await expect(switchChatAssistant(dataSource, { ...restore, definitionId: oldDefinition.id }, oldDefinition, 'local-peer', workspaces)).rejects.toThrow('workflow has changed');
    await switchChatAssistant(dataSource, restore, fallback, 'local-peer', workspaces);
    expect(await instances.find()).toMatchObject([{ id: conversationId, agentDefId: fallback.id }]);
    expect((await resolve(fallback.id))?.workflow).toEqual(oldDefinition.workflow);
    expect(await definitions.getWorkflowChoices(conversationId, fallback.id)).toEqual([]);
  });

  it('does not use approval on another definition to admit a scoped script copy', async () => {
    const definitions = new AgentDefinitionService();
    Object.assign(definitions, { dataSource, agentDefRepository: dataSource.getRepository(AgentDefinitionEntity), workspaceService: workspaces });
    const conversationId = request.expectedConversationId;
    await dataSource.getRepository(ConversationWorkspaceChoiceEntity).save({ conversationId, workspaceId: 'a' });
    const approved = await definitions.saveAgentLoopScript({
      id: nextDefinition.id,
      source: 'export default function run(ctx) { ctx.finish("done"); }',
    });
    await definitions.updateAgentDef({ id: oldDefinition.id, metadata: { workspaceId: 'a' }, workflow: approved.workflow });
    await expect(definitions.getAgentDef(oldDefinition.id, conversationId)).rejects.toThrow('not approved');
    await dataSource.getRepository(ConversationWorkspaceChoiceEntity).save({ conversationId, workspaceId: null });
    await expect(definitions.getAgentDef(oldDefinition.id, conversationId)).rejects.toThrow('Workflow unavailable');
  });

  it('keeps identity, title, pending draft and explicit prompt overrides while binding the selected MJS', async () => {
    const oldBefore = await dataSource.getRepository(AgentInstanceEntity).findOneByOrFail({ id: request.expectedConversationId });
    const result = await switchChatAssistant(dataSource, request, nextDefinition, 'local-peer');
    const fresh = await dataSource.getRepository(AgentInstanceEntity).findOneByOrFail({ id: result.agentId });
    expect(fresh.agentDefId).toBe(nextDefinition.id);
    expect(result.agentId).toBe(request.expectedConversationId);
    expect(fresh.contributions).toEqual(oldBefore.contributions);
    expect(fresh.name).toBe(oldBefore.name);
    expect(fresh.created).toEqual(oldBefore.created);
    const effective = materializeAgentInstanceModel(fresh, nextDefinition, []);
    expect(effective.workflow).toEqual(nextDefinition.workflow);
    expect(effective.contributions).toEqual(oldBefore.contributions);
    expect(await dataSource.getRepository(AgentInstanceEntity).count()).toBe(1);
    const tab = await dataSource.getRepository(AgentBrowserTabEntity).findOneByOrFail({ id: 'chat' });
    expect(tab.data).toEqual({ agentId: result.agentId, agentDefId: nextDefinition.id, initialMessage: 'pending', initialWikiTiddlers: [], workspaceId: 'wiki' });
    expect(tab.title).toBe('Old conversation');
    expect(await dataSource.getRepository(eventEntities.ConversationEventEntity).countBy({ conversationId: fresh.id })).toBe(1);
  });

  it('reopens the same history and executes the newly selected persisted MJS on the next turn', async () => {
    let definitions = localDefinitions();
    const config = { prompts: [{ id: 'system', text: 'private override' }] };
    const toolPolicy = { disabledTools: ['wikiSearch'] };
    const workflowInputs = { topic: 'private' };
    await dataSource.getRepository(AgentInstanceEntity).update(request.expectedConversationId, { contributions: config, toolPolicy, workflowInputs });
    await definitions.updateAgentDef({ id: oldDefinition.id, toolPolicy: { allowedTools: ['wikiSearch'] } });
    await definitions.updateAgentDef({ id: nextDefinition.id, toolPolicy: { allowedTools: ['git'] } });
    await definitions.saveAgentLoopScript({
      id: nextDefinition.id,
      source: `export const capabilities = { sendModes: [{id: 'first', label: 'First'}, {id: 'second', label: 'Second'}] };
        export default function run(ctx) { ctx.finish(ctx.input.workflowSettings.defaultSendMode + ":" + ctx.input.message); }`,
    });
    await appendLocalConversationEvent(dataSource, {
      kind: 'message',
      eventId: 'old-message',
      conversationId: request.expectedConversationId,
      originNodeId: 'local-peer',
      timestamp: 1,
      message: { messageId: 'old-message', turnId: 'old-message', role: 'user', content: 'Existing history', parts: [{ type: 'text', text: 'Existing history' }] },
    });
    const choices = await definitions.getWorkflowChoices(request.expectedConversationId, oldDefinition.id);
    const selection = {
      tabId: request.tabId,
      conversationId: request.expectedConversationId,
      expectedDefinitionId: oldDefinition.id,
      workspaceId: '',
      currentKey: choices.find(item => item.definitionId === oldDefinition.id)!.key,
      targetKey: choices.find(item => item.definitionId === nextDefinition.id)!.key,
      targetDefinitionId: nextDefinition.id,
    };
    await definitions.selectWorkflow(selection);
    await dataSource.destroy();
    await dataSource.initialize();
    definitions = localDefinitions();
    const reopened = await getConversationMeta(dataSource, 'local-peer', request.expectedConversationId);
    expect(reopened?.definitionId).toBe(oldDefinition.id);
    const history = await dataSource.getRepository(AgentInstanceMessageEntity).findBy({ conversationId: request.expectedConversationId });
    expect(history).toHaveLength(1);
    expect(history[0].content).toBe('Existing history');
    const storage = new AgentInstanceService();
    Object.assign(storage, {
      getAgentDefinition: async (id: string) => await definitions.getAgentDef(id) ?? null,
      getAgentMetadata: async (id: string) => await dataSource.getRepository(AgentInstanceEntity).findOneBy({ id }) ?? undefined,
      getConversationMeta: async (id: string) => getConversationMeta(dataSource, 'local-peer', id),
    });
    const llmChat = vi.fn();
    const preferences: Record<string, { defaultSendMode: string }> = {
      [`profile:${oldDefinition.id}`]: { defaultSendMode: 'first' },
      [`profile:${nextDefinition.id}`]: { defaultSendMode: 'second' },
    };
    const context: WorkflowContext = {
      getWorkflowSettings: profile => preferences[desktopWorkflowId(profile)],
      storage,
      localNodeId: 'local-peer',
      llmProvider: { name: 'unused', chat: llmChat },
      network: { start: vi.fn(), stop: vi.fn() },
      syncAdapters: [],
      tools: { registerTool: vi.fn(), getTool: vi.fn(), listTools: () => [] },
      loopScriptPolicy: definitions.getLoopScriptPolicy(),
      resolveAgentDefinition: createDesktopAgentDefinitionResolver({
        fallbackAgentId: request.expectedConversationId,
        agentInstanceService: storage,
        agentDefinitionService: definitions,
      }),
    };
    const runner = await createAgentLoopRunner(context, { conversationId: request.expectedConversationId, definitionId: reopened!.definitionId });
    const resolved = await context.resolveAgentDefinition!(oldDefinition.id);
    expect(resolved).toMatchObject({
      id: oldDefinition.id,
      name: oldDefinition.name,
      contributions: config,
      toolPolicy: { disabledTools: ['wikiSearch'], allowedTools: [] },
      workflowInputs,
    });
    const steps: AgentLoopStep[] = [];
    for await (const step of runner!({ conversationId: request.expectedConversationId, message: 'next turn' })) steps.push(step);
    expect(steps).toContainEqual({ type: 'message', data: 'second:next turn' });
    preferences[`profile:${nextDefinition.id}`].defaultSendMode = 'first';
    for await (const step of runner!({ conversationId: request.expectedConversationId, message: 'updated preference' })) steps.push(step);
    expect(steps).toContainEqual({ type: 'message', data: 'first:updated preference' });
    expect(llmChat).not.toHaveBeenCalled();
    const restored = await definitions.getWorkflowChoices(selection.conversationId, oldDefinition.id);
    expect(restored).toMatchObject([{ key: selection.targetKey, current: true }, { key: selection.currentKey, restoreBase: true }]);
    await definitions.selectWorkflow({ ...selection, targetDefinitionId: oldDefinition.id, currentKey: selection.targetKey, targetKey: selection.currentKey });
    expect(await dataSource.getRepository(WikiWorkflowBindingEntity).count()).toBe(0);
    expect((await definitions.getAgentDef(oldDefinition.id, selection.conversationId))?.workflow).toEqual(oldDefinition.workflow);
    expect(await dataSource.getRepository(AgentInstanceEntity).findOneByOrFail({ id: selection.conversationId })).toMatchObject({
      contributions: config,
      toolPolicy,
      workflowInputs,
    });
    expect((await context.resolveAgentDefinition!(oldDefinition.id))?.toolPolicy?.allowedTools).toEqual([]);
  });

  it('inherits the new defaults only when the conversation has no override', async () => {
    await dataSource.getRepository(AgentInstanceEntity).update(request.expectedConversationId, {
      contributions: () => 'NULL',
    });
    await switchChatAssistant(dataSource, request, nextDefinition, 'local-peer');
    const persisted = await dataSource.getRepository(AgentInstanceEntity).findOneByOrFail({ id: request.expectedConversationId });
    expect(persisted.contributions).toBeNull();
    persisted.contributions ??= undefined;
    expect(materializeAgentInstanceModel(persisted, nextDefinition, []).contributions).toEqual(
      nextDefinition.contributions,
    );
  });

  it.each([
    { prompts: [] },
    { prompts: [{ id: 'system', text: 'original' }] },
    { prompts: [{ id: 'system', text: 'original', enabled: true }] },
  ])('retains an explicit override even when empty or equal to the old template: %o', async contributions => {
    const toolPolicy = { disabledTools: ['git'] };
    const workflowInputs = { query: 'unchanged' };
    await dataSource.getRepository(AgentInstanceEntity).update(request.expectedConversationId, { contributions, toolPolicy, workflowInputs });
    await switchChatAssistant(dataSource, request, nextDefinition, 'local-peer');
    const persisted = await dataSource.getRepository(AgentInstanceEntity).findOneByOrFail({ id: request.expectedConversationId });
    expect(persisted).toMatchObject({ contributions, toolPolicy, workflowInputs });
    expect(materializeAgentInstanceModel(persisted, nextDefinition, []).contributions).toEqual(contributions);
  });

  it('rolls back the binding and preserves overrides when the event cannot commit', async () => {
    await dataSource.getRepository(AgentInstanceEntity).update(request.expectedConversationId, {
      contributions: { prompts: [{ id: 'system', text: 'original' }] },
    });
    await expect(switchChatAssistant(dataSource, request, nextDefinition, '')).rejects.toThrow();
    const preserved = await dataSource.getRepository(AgentInstanceEntity).findOneByOrFail({ id: request.expectedConversationId });
    expect(preserved.agentDefId).toBe(oldDefinition.id);
    expect(preserved.contributions).toEqual(oldDefinition.contributions);
    expect((await dataSource.getRepository(AgentBrowserTabEntity).findOneByOrFail({ id: 'chat' })).data?.agentDefId).toBe(oldDefinition.id);
  });

  it('rejects stale editor windows without creating orphan conversations', async () => {
    await switchChatAssistant(dataSource, request, nextDefinition, 'local-peer');
    await expect(switchChatAssistant(dataSource, request, nextDefinition, 'local-peer')).rejects.toThrow('assistant has changed');
    expect(await dataSource.getRepository(AgentInstanceEntity).count()).toBe(1);
  });

  it.each(['accepted', 'queued', 'running'] as const)('rejects an %s run even before renderer status updates', async state => {
    await dataSource.getRepository(eventEntities.AgentRunStateEntity).save({
      runId: 'run',
      conversationId: request.expectedConversationId,
      definitionId: oldDefinition.id,
      turnId: 'turn',
      requestPeerId: 'peer',
      requestId: 'request',
      payloadDigest: 'digest',
      state,
      acceptedAt: 1,
      updatedAt: 1,
    });
    await expect(switchChatAssistant(dataSource, request, nextDefinition, 'local-peer')).rejects.toThrow('current response');
    expect(await dataSource.getRepository(AgentInstanceEntity).count()).toBe(1);
  });

  it('updates a split child binding while retaining its title, draft and siblings', async () => {
    const tabs = dataSource.getRepository(AgentBrowserTabEntity);
    await tabs.delete('chat');
    const sibling = { id: 'sibling', type: TabType.CHAT, agentId: 'other', title: 'Other' };
    await tabs.save({
      id: 'split',
      title: 'Split',
      tabType: TabType.SPLIT_VIEW,
      state: TabState.ACTIVE,
      opened: true,
      data: {
        childTabs: [{ id: 'chat', type: TabType.CHAT, agentId: request.expectedConversationId, agentDefId: oldDefinition.id, title: 'Old', initialMessage: 'pending' }, sibling],
      },
    });
    const result = await switchChatAssistant(dataSource, request, nextDefinition, 'local-peer');
    const persisted = await tabs.findOneByOrFail({ id: 'split' });
    expect(persisted.data?.childTabs).toEqual([
      { id: 'chat', type: TabType.CHAT, agentId: result.agentId, agentDefId: nextDefinition.id, title: 'Old', initialMessage: 'pending' },
      sibling,
    ]);
    expect(await dataSource.getRepository(AgentInstanceEntity).count()).toBe(1);
  });
});
