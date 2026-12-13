/** @vitest-environment node */
import 'reflect-metadata';
import { TabState, TabType } from '@/pages/Agent/types/tab';
import { AgentDefinitionService } from '@services/agentDefinition';
import { AgentInstanceService } from '@services/agentInstance';
import { appendLocalConversationEvent } from '@services/agentInstance/conversationEventStore';
import { getConversationMeta } from '@services/agentInstance/conversationListQueries';
import { createDesktopAgentDefinitionResolver } from '@services/agentInstance/runtime/runtime';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '@services/database/schema/agent';
import { AgentBrowserTabEntity } from '@services/database/schema/agentBrowser';
import * as eventEntities from '@services/database/schema/conversationEvent';
import {
  type AgentDefinition,
  type AgentFrameworkContext,
  type AgentLoopStep,
  createAgentInstanceFromDefinition,
  createAgentLoopRunner,
  materializeAgentInstanceModel,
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
  systemPrompt: '',
  tools: [],
  version: '1',
  loopId: 'agent-tool-loop',
  agentFrameworkConfig: { prompts: [{ id: 'system', text: 'original' }], plugins: [] },
};
const nextDefinition: AgentDefinition = {
  ...oldDefinition,
  id: 'new-assistant',
  name: 'New assistant',
  loopId: 'agent-agent-loop',
  scriptReference: { kind: 'source', source: 'export default async function* () {}', name: 'new-assistant.mjs' },
  agentFrameworkConfig: { prompts: [{ id: 'system', text: 'new template' }], plugins: [] },
};
const request = { tabId: 'chat', expectedConversationId: 'old-conversation', expectedDefinitionId: oldDefinition.id, definitionId: nextDefinition.id };

describe('persisted prompt-editor assistant selection', () => {
  let dataSource: DataSource;
  let databasePath: string;
  beforeEach(async () => {
    databasePath = join(tmpdir(), `tidgi-assistant-switch-${crypto.randomUUID()}.sqlite`);
    dataSource = await new DataSource({
      type: 'better-sqlite3',
      database: databasePath,
      synchronize: true,
      entities: [AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, AgentBrowserTabEntity, ...Object.values(eventEntities)],
    }).initialize();
    await dataSource.getRepository(AgentDefinitionEntity).save([oldDefinition, nextDefinition]);
    const previous = createAgentInstanceFromDefinition(oldDefinition, { id: request.expectedConversationId });
    await dataSource.getRepository(AgentInstanceEntity).save({
      ...previous,
      preview: false,
      agentFrameworkConfig: { prompts: [{ id: 'system', text: 'private override' }], plugins: [] },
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

  it('keeps identity, title, pending draft and explicit prompt overrides while binding the selected MJS', async () => {
    const oldBefore = await dataSource.getRepository(AgentInstanceEntity).findOneByOrFail({ id: request.expectedConversationId });
    const result = await switchChatAssistant(dataSource, request, nextDefinition, 'local-peer');
    const fresh = await dataSource.getRepository(AgentInstanceEntity).findOneByOrFail({ id: result.agentId });
    expect(fresh.agentDefId).toBe(nextDefinition.id);
    expect(result.agentId).toBe(request.expectedConversationId);
    expect(fresh.agentFrameworkConfig).toEqual(oldBefore.agentFrameworkConfig);
    expect(fresh.name).toBe(oldBefore.name);
    expect(fresh.created).toEqual(oldBefore.created);
    const effective = materializeAgentInstanceModel(fresh, nextDefinition, []);
    expect(effective.loopId).toBe('agent-agent-loop');
    expect(effective.scriptReference).toEqual(nextDefinition.scriptReference);
    expect(effective.agentFrameworkConfig).toEqual(oldBefore.agentFrameworkConfig);
    expect(await dataSource.getRepository(AgentInstanceEntity).count()).toBe(1);
    const tab = await dataSource.getRepository(AgentBrowserTabEntity).findOneByOrFail({ id: 'chat' });
    expect(tab.data).toEqual({ agentId: result.agentId, agentDefId: nextDefinition.id, initialMessage: 'pending', initialWikiTiddlers: [], workspaceId: 'wiki' });
    expect(tab.title).toBe('Old conversation');
    expect(await dataSource.getRepository(eventEntities.ConversationEventEntity).countBy({ conversationId: fresh.id })).toBe(1);
  });

  it('reopens the same history and executes the newly selected persisted MJS on the next turn', async () => {
    const definitions = new AgentDefinitionService();
    Object.assign(definitions, { dataSource, agentDefRepository: dataSource.getRepository(AgentDefinitionEntity) });
    await definitions.saveAgentLoopScript({
      id: nextDefinition.id,
      loopId: 'agent-tool-loop',
      source: 'export default function run(ctx) { ctx.finish("new-script:" + ctx.input.message); }',
    });
    await appendLocalConversationEvent(dataSource, {
      kind: 'message',
      eventId: 'old-message',
      conversationId: request.expectedConversationId,
      originNodeId: 'local-peer',
      timestamp: 1,
      message: { messageId: 'old-message', turnId: 'old-message', role: 'user', content: 'Existing history', parts: [{ type: 'text', text: 'Existing history' }] },
    });
    const savedDefinition = (await definitions.getAgentDef(nextDefinition.id))!;
    await switchChatAssistant(dataSource, request, savedDefinition, 'local-peer');
    await dataSource.destroy();
    await dataSource.initialize();
    const reopened = await getConversationMeta(dataSource, 'local-peer', request.expectedConversationId);
    expect(reopened?.definitionId).toBe(nextDefinition.id);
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
    const context: AgentFrameworkContext = {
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
    const steps: AgentLoopStep[] = [];
    for await (const step of runner!({ conversationId: request.expectedConversationId, message: 'next turn' })) steps.push(step);
    expect(steps).toContainEqual({ type: 'message', data: 'new-script:next turn' });
    expect(llmChat).not.toHaveBeenCalled();
  });

  it('replaces an unchanged inherited template with the new defaults', async () => {
    await dataSource.getRepository(AgentInstanceEntity).update(request.expectedConversationId, {
      agentFrameworkConfig: { prompts: [{ id: 'system', text: 'original' }], plugins: [] },
    });
    await switchChatAssistant(dataSource, request, nextDefinition, 'local-peer');
    const persisted = await dataSource.getRepository(AgentInstanceEntity).findOneByOrFail({ id: request.expectedConversationId });
    expect(persisted.agentFrameworkConfig).toBeNull();
    persisted.agentFrameworkConfig ??= undefined;
    expect(materializeAgentInstanceModel(persisted, nextDefinition, []).agentFrameworkConfig).toEqual(
      nextDefinition.agentFrameworkConfig,
    );
  });

  it('replaces inherited templates materialized with enabled defaults', async () => {
    await dataSource.getRepository(AgentInstanceEntity).update(request.expectedConversationId, {
      agentFrameworkConfig: { prompts: [{ id: 'system', text: 'original', enabled: true }], plugins: [] },
    });
    await switchChatAssistant(dataSource, request, nextDefinition, 'local-peer');
    const persisted = await dataSource.getRepository(AgentInstanceEntity).findOneByOrFail({ id: request.expectedConversationId });
    expect(persisted.agentFrameworkConfig).toBeNull();
    persisted.agentFrameworkConfig ??= undefined;
    expect(materializeAgentInstanceModel(persisted, nextDefinition, []).agentFrameworkConfig).toEqual(
      nextDefinition.agentFrameworkConfig,
    );
  });

  it('rolls back the binding and inherited-template cleanup when the event cannot commit', async () => {
    await dataSource.getRepository(AgentInstanceEntity).update(request.expectedConversationId, {
      agentFrameworkConfig: { prompts: [{ id: 'system', text: 'original' }], plugins: [] },
    });
    await expect(switchChatAssistant(dataSource, request, nextDefinition, '')).rejects.toThrow();
    const preserved = await dataSource.getRepository(AgentInstanceEntity).findOneByOrFail({ id: request.expectedConversationId });
    expect(preserved.agentDefId).toBe(oldDefinition.id);
    expect(preserved.agentFrameworkConfig).toEqual(oldDefinition.agentFrameworkConfig);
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
