/** @vitest-environment node */
import 'reflect-metadata';

import {
  type AgentDefinition,
  type AgentFrameworkContext,
  type AgentLoopStep,
  BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID,
  type ChatMessage,
  type ConversationEventDraft,
  conversationEventToMessage,
  type ConversationMeta,
  createAgentLoopRunner,
  digestNormalizedScript,
  getBuiltinPersonas,
  loadAgentAgentLoopScript,
  normalizeScript,
  resolveAgentLoopCapabilities,
} from 'memeloop';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentInstanceService } from '@services/agentInstance';
import { defaultWorkflowId } from '@services/agentInstance/workflowSettings';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '@services/database/schema/agent';
import { ConversationWorkspaceChoiceEntity } from '@services/database/schema/conversationEditing';
import { AgentRunStateEntity, ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import { getDefaultAgentDefinitionId } from '../defaults';
import { AgentDefinitionService } from '../index';
import { workflowChoices } from '../workflowChoices';

let database: DataSource;
let definitions: AgentDefinitionService;

function definition(id: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return { id, name: id, description: id, systemPrompt: '', tools: [], version: '1', ...overrides };
}

beforeEach(async () => {
  database = new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: [AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ConversationWorkspaceChoiceEntity, AgentRunStateEntity, ConversationMetadataFieldEntity],
    synchronize: true,
  });
  await database.initialize();
  definitions = new AgentDefinitionService();
  Object.assign(definitions, { dataSource: database, agentDefRepository: database.getRepository(AgentDefinitionEntity) });
});

afterEach(async () => {
  await database.destroy();
});

describe('Desktop loop definition persistence and execution', () => {
  it('offers distinct approved scripts in scope, not prompt variants or unapproved code', async () => {
    const scriptReference = { kind: 'builtin' as const, id: defaultWorkflowId };
    await definitions.createAgentDef(definition('legacy'));
    await definitions.createAgentDef(definition('a', { scriptReference }));
    await definitions.createAgentDef(definition(getDefaultAgentDefinitionId(), { scriptReference }));
    await definitions.createAgentDef(definition('current', { scriptReference, systemPrompt: 'Different prompt' }));
    const source = "export default function run(ctx) { ctx.finish('ready'); }";
    await definitions.createAgentDef(definition('untrusted', { scriptReference: { kind: 'source', source } }));
    const list = async (current: string, workspaceId?: string) =>
      workflowChoices(await database.getRepository(AgentDefinitionEntity).find({ order: { id: 'ASC' } }), current, { workspaceId });
    expect(await list('current')).toEqual([]);
    for (const id of ['b', 'c', 'temp-preview']) {
      await definitions.createAgentDef(definition(id));
      await definitions.saveAgentLoopScript({ id, loopId: 'agent-tool-loop', source, metadata: { workspaceId: 'here' } });
    }
    expect(await list('current', 'elsewhere')).toEqual([]);
    expect(await list('legacy', 'here')).toMatchObject([{ definitionId: 'legacy', builtinId: defaultWorkflowId }, { definitionId: 'b' }]);
    const choices = await list('current', 'here');
    expect(choices.map(item => item.definitionId)).toEqual(['current', 'b']);
    expect(JSON.stringify(choices)).not.toContain(source);
    const returning = await list('c', 'here');
    expect(returning.map(item => item.definitionId)).toEqual([getDefaultAgentDefinitionId(), 'c']);
  });

  it('projects the builtin Persona tree and keeps custom text, explicit empty trees and tool exclusions across refreshes', async () => {
    const [first, second, third, fourth] = getBuiltinPersonas();
    const repository = database.getRepository(AgentDefinitionEntity);
    const prompts = [{ id: 'mine', children: [{ id: 'child', text: 'My instructions' }] }];
    const policy = { disabledTools: ['wikiSearch'], plugins: [{ id: 'off', toolId: 'wikiOperation', enabled: false }] };
    await repository.save([
      { ...definition(first.id), agentFrameworkConfig: { prompts, ...policy }, isCustomized: true },
      { ...definition(second.id), systemPrompt: 'My old instructions', isCustomized: true },
      { ...definition(third.id), agentFrameworkConfig: { prompts: [], ...policy }, isCustomized: true },
      { ...definition(fourth.id), agentFrameworkConfig: { prompts, ...policy }, isCustomized: false },
    ]);
    Object.assign(definitions, { databaseService: { initializeDatabase: async () => {}, getDatabase: async () => database } });
    await definitions.initialize();
    await definitions.initialize();
    expect((await definitions.getAgentDef(first.id))?.agentFrameworkConfig).toEqual({ prompts, ...policy });
    expect(await definitions.getAgentDef(second.id)).toMatchObject({
      systemPrompt: 'My old instructions',
      agentFrameworkConfig: { prompts: [{ role: 'system', text: 'My old instructions' }] },
    });
    expect((await definitions.getAgentDef(third.id))?.agentFrameworkConfig).toEqual({ prompts: [], ...policy });
    expect((await definitions.getAgentDef(fourth.id))?.agentFrameworkConfig).toEqual({ prompts, ...policy });
    const fresh = (await definitions.getAgentTemplates()).find(item => item.id === first.id)!;
    expect(fresh.agentFrameworkConfig?.prompts).toEqual(first.contributions.prompts);
    expect(fresh).not.toHaveProperty('contributions');
    const edited = await definitions.updateAgentDef({ id: first.id, contributions: { prompts, settings: { mode: 'verbose' }, promptTrees: { notes: prompts } } });
    expect(edited.agentFrameworkConfig).toEqual({ prompts, ...policy, settings: { mode: 'verbose' }, promptTrees: { notes: prompts } });
    const legacyEdit = await definitions.updateAgentDef({ id: first.id, agentFrameworkConfig: { prompts, plugins: [] } });
    expect(legacyEdit.agentFrameworkConfig?.disabledTools).toEqual(policy.disabledTools);
    const enabled = await definitions.updateAgentDef({ id: first.id, agentFrameworkConfig: { prompts, plugins: [], disabledTools: [] } });
    expect(enabled.agentFrameworkConfig?.disabledTools).toEqual([]);
  });

  it('infers the host from the builtin reference when saving MJS without a second selector', async () => {
    const id = 'host-from-module';
    const scriptReference = { kind: 'builtin' as const, id: BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID };
    await definitions.createAgentDef(definition(id, { scriptReference }));
    expect(await definitions.getAgentDef(id)).toMatchObject({ scriptReference, loopId: 'agent-agent-loop' });
    const source = 'export default function run(ctx) { ctx.finish("review"); }';
    await definitions.saveAgentLoopScript({ id, source });
    expect(await definitions.getAgentDef(id)).toMatchObject({ loopId: 'agent-agent-loop', scriptReference: { kind: 'source', source } });
  });

  it('groups the implicit default with the same explicit builtin and detects script changes', async () => {
    const scriptReference = { kind: 'builtin' as const, id: defaultWorkflowId };
    await definitions.createAgentDef(definition('legacy'));
    await definitions.createAgentDef(definition('one', { name: 'First assistant', scriptReference }));
    await definitions.createAgentDef(definition('two', { scriptReference, agentTools: [{ toolId: 'wikiSearch' }, { toolId: 'wikiOperation' }] }));
    const service = new AgentInstanceService();
    Object.assign(service, { agentDefinitionService: definitions });
    const workflows = await service.listAgentWorkflows();
    expect(workflows).toHaveLength(1);
    expect(workflows.find(item => item.workflowId === defaultWorkflowId)).toMatchObject({
      agents: expect.arrayContaining(['First assistant', 'two', 'legacy']),
      knowledgeAvailable: true,
      settings: { threshold: { default: 0.85 } },
    });
    await definitions.saveAgentLoopScript({
      id: 'one',
      loopId: 'agent-tool-loop',
      source: "export const capabilities = {sendModes:[{id:'mine',label:'My own mode'},{id:'next',label:'Next'}]}; export default function run(ctx) { ctx.finish('ready'); }",
    });
    const changed = await service.listAgentWorkflows();
    expect(changed.find(item => item.workflowId === defaultWorkflowId)?.agents.sort()).toEqual(['legacy', 'two']);
    expect(changed.find(item => item.workflowId === 'profile:one')).toMatchObject({
      name: 'First assistant',
      sendModes: [{ id: 'mine', label: 'My own mode' }, { id: 'next', label: 'Next' }],
      agents: ['First assistant'],
    });
  });

  it('projects the loop choice from an existing customized Desktop definition', async () => {
    await database.getRepository(AgentDefinitionEntity).save({
      ...definition('previous-customized'),
      loopId: 'agent-agent-loop',
      isCustomized: true,
    });
    expect(await definitions.getAgentDef('previous-customized')).toMatchObject({ loopId: 'agent-agent-loop' });
  });

  it('restores the bundled workflow for a customized legacy default assistant', async () => {
    const id = getDefaultAgentDefinitionId();
    const repository = database.getRepository(AgentDefinitionEntity);
    await repository.save({
      ...definition(id, {
        name: 'My default assistant',
        systemPrompt: 'Use my instructions',
        modelConfig: { providerId: 'provider', modelId: 'model' },
        loopId: 'agent-tool-loop',
      }),
      isCustomized: true,
    });
    Object.assign(definitions, { databaseService: { initializeDatabase: async () => {}, getDatabase: async () => database } });
    const storage = new AgentInstanceService();
    const readCapabilities = () =>
      resolveAgentLoopCapabilities({
        storage,
        resolveAgentDefinition: async definitionId => await definitions.getAgentDef(definitionId) ?? null,
        loopScriptPolicy: definitions.getLoopScriptPolicy(),
      }, { definitionId: id });

    await definitions.initialize();
    await expect(readCapabilities()).resolves.toMatchObject({
      goal: true,
      inbox: true,
      sendModes: [{ id: 'supplement' }, { id: 'queue' }, { id: 'interrupt' }, { id: 'compactFirst', whenIdle: 'distinct' }],
      settings: { threshold: { default: 0.85 }, noteHandoff: { default: false } },
      composerActions: [{ id: 'goal', handler: 'goal', kind: 'text', label: 'Goal' }],
    });
    expect(await repository.findOneByOrFail({ id })).toMatchObject({
      name: 'My default assistant',
      systemPrompt: 'Use my instructions',
      modelConfig: { providerId: 'provider', modelId: 'model' },
      isCustomized: true,
    });

    await definitions.saveAgentLoopScript({
      id,
      loopId: 'agent-tool-loop',
      source: "export default function run(ctx) { ctx.finish('My workflow'); }",
    });
    await definitions.initialize();
    await expect(readCapabilities()).resolves.toEqual({});

    await repository.update(id, { loopId: 'agent-agent-loop', scriptReference: () => 'NULL' });
    await definitions.initialize();
    expect(await definitions.getAgentDef(id)).toMatchObject({ loopId: 'agent-agent-loop' });
    expect((await definitions.getAgentDef(id))?.scriptReference).toBeUndefined();
  });

  it('retains builtin loop family, script and metadata on save and reload', async () => {
    const saved = definition('builtin-parent', {
      loopId: 'agent-agent-loop',
      scriptReference: { kind: 'builtin', id: BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID },
      metadata: { childProfile: 'child' },
    });
    await definitions.createAgentDef(saved);
    expect(await definitions.getAgentDef(saved.id)).toMatchObject({
      loopId: saved.loopId,
      scriptReference: saved.scriptReference,
      metadata: { childProfile: 'child' },
    });
    await definitions.updateAgentDef({ id: saved.id, metadata: { childProfile: 'other-child' } });
    expect((await definitions.getAgentDef(saved.id))?.metadata).toEqual({ childProfile: 'other-child' });
    expect(typeof await loadAgentAgentLoopScript(saved.scriptReference!, definitions.getLoopScriptPolicy())).toBe('function');
  });

  it('runs saved and reloaded custom mjs through a child loop and its tool', async () => {
    await definitions.createAgentDef(definition('parent'));
    await definitions.createAgentDef(definition('child', { tools: ['wiki-search'] }));
    await definitions.saveAgentLoopScript({
      id: 'parent',
      loopId: 'agent-agent-loop',
      metadata: { childProfile: 'child' },
      source: `export default async function run(ctx) {
        const child = await ctx.runAgent({profile: ctx.profile.metadata.childProfile, prompt: ctx.input.message});
        ctx.finish('parent:' + child.text);
      }`,
    });
    await definitions.saveAgentLoopScript({
      id: 'child',
      loopId: 'agent-tool-loop',
      source: `export default async function run(ctx) {
        const result = await ctx.context.tools.getTool('wiki-search').execute({query: ctx.input.message});
        ctx.finish(result.content);
      }`,
    });
    // Use a fresh service instance to ensure execution reads the persisted projection.
    const reloaded = new AgentDefinitionService();
    Object.assign(reloaded, { dataSource: database, agentDefRepository: database.getRepository(AgentDefinitionEntity) });
    const storage = new AgentInstanceService();
    const conversations = new Map<string, ConversationMeta>();
    const messages = new Map<string, ChatMessage>();
    let clock = 0;
    Object.assign(storage, {
      getAgentDefinition: async (id: string) => await reloaded.getAgentDef(id) ?? null,
      getConversationMeta: async (id: string) => conversations.get(id) ?? null,
      getMessageById: async (conversationId: string, messageId: string) => messages.get(`${conversationId}:${messageId}`) ?? null,
      appendLocalEvent: async (draft: ConversationEventDraft) => {
        clock += 1;
        const event = { ...draft, originSequence: clock, lamportClock: clock };
        if (draft.kind === 'metadataPatch') {
          conversations.set(draft.conversationId, {
            conversationId: draft.conversationId,
            definitionId: draft.patch.definitionId!,
            title: draft.patch.title ?? '',
            lastMessagePreview: '',
            lastMessageTimestamp: 0,
            messageCount: 0,
            originNodeId: draft.originNodeId,
            originClock: clock,
            isUserInitiated: false,
          });
        }
        if (event.kind === 'message') {
          const message = conversationEventToMessage(event);
          messages.set(`${message.conversationId}:${message.messageId}`, message);
        }
        return event;
      },
    });
    const execute = vi.fn(async ({ query }: { query: string }) => ({ content: `wiki:${query}` }));
    const tool = { name: 'wiki-search', description: 'Search the test wiki', execute };
    const context: AgentFrameworkContext = {
      storage,
      localNodeId: 'local-test',
      llmProvider: { name: 'unused-script-model', chat: vi.fn() },
      network: { start: vi.fn(), stop: vi.fn() },
      syncAdapters: [],
      tools: {
        registerTool: vi.fn(),
        getTool: id => id === 'wiki-search' ? tool : undefined,
        listTools: () => [tool.name],
      },
      loopScriptPolicy: reloaded.getLoopScriptPolicy(),
    };
    const runner = await createAgentLoopRunner(context, { definitionId: 'parent', conversationId: 'parent-conversation' });
    expect(runner).toBeTruthy();
    const steps: AgentLoopStep[] = [];
    for await (const step of runner!({ conversationId: 'parent-conversation', message: 'calendar' })) steps.push(step);
    expect(execute).toHaveBeenCalledWith({ query: 'calendar' });
    expect(steps).toContainEqual({ type: 'message', data: 'parent:wiki:calendar' });
    expect([...conversations.values()].map(item => item.definitionId)).toContain('child');
    const childMessages = [...messages.values()];
    expect(childMessages.map(message => [message.role, message.content])).toEqual([
      ['user', 'calendar'],
      ['assistant', 'wiki:calendar'],
    ]);
    expect(childMessages[1].turnId).toBe(childMessages[0].messageId);
    expect(childMessages[1].conversationId).toBe(childMessages[0].conversationId);
  });

  it('keeps imported source separate from a local source approval and revokes replaced source', async () => {
    const source = 'export default function run(ctx) { ctx.finish("ready"); }';
    const reference = { kind: 'source' as const, source };
    await definitions.createAgentDef(definition('imported', { loopId: 'agent-agent-loop', scriptReference: reference }));
    const digest = await digestNormalizedScript(normalizeScript(source));
    const request = { normalizedSource: normalizeScript(source), digest, reference, scriptType: 'test' };
    const policy = definitions.getLoopScriptPolicy();
    expect(await policy.scriptLoadGate!.admitScriptLoad(request)).toMatchObject({ allowed: false });
    const saved = await definitions.saveAgentLoopScript({ id: 'imported', loopId: 'agent-agent-loop', source });
    expect(saved).not.toHaveProperty('approvedScriptDigest');
    expect((await definitions.getAgentDefs())[0]).not.toHaveProperty('approvedScriptDigest');
    expect(await policy.scriptLoadGate!.admitScriptLoad(request)).toMatchObject({ allowed: true });
    // An unrelated autosave keeps the approval; a new executable source requires applying that source.
    await definitions.updateAgentDef({ id: 'imported', name: 'Renamed' });
    expect(await policy.scriptLoadGate!.admitScriptLoad(request)).toMatchObject({ allowed: true });
    await definitions.updateAgentDef({ id: 'imported', scriptReference: { ...reference, source: `${source}\n// changed` } });
    expect(await policy.scriptLoadGate!.admitScriptLoad(request)).toMatchObject({ allowed: false });
  });
});
