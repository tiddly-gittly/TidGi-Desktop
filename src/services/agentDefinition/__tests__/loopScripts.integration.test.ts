/** @vitest-environment node */
import 'reflect-metadata';

import {
  type AgentDefinition,
  type AgentLoopStep,
  buildConversationMessagePage,
  BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID,
  type ChatMessage,
  type ConversationEventDraft,
  conversationEventToMessage,
  type ConversationMeta,
  createAgentLoopRunner,
  digestNormalizedScript,
  getBuiltinPersonas,
  type GetMessagePageOptions,
  loadAgentAgentLoopScript,
  normalizeScript,
  resolveAgentLoopCapabilities,
  type WorkflowContext,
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
  return { id, name: id, description: id, version: '1', ...overrides };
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
    const workflow = { kind: 'builtin' as const, id: defaultWorkflowId };
    await definitions.createAgentDef(definition('no-workflow'));
    await definitions.createAgentDef(definition('a', { workflow }));
    await definitions.createAgentDef(definition(getDefaultAgentDefinitionId(), { workflow }));
    await definitions.createAgentDef(definition('current', { workflow, contributions: { prompts: [{ id: 'system', text: 'Different prompt' }] } }));
    const source = "export default function run(ctx) { ctx.finish('ready'); }";
    await definitions.createAgentDef(definition('untrusted', { workflow: { kind: 'source', source } }));
    const list = async (current: string, workspaceId?: string) =>
      workflowChoices(await database.getRepository(AgentDefinitionEntity).find({ order: { id: 'ASC' } }), current, { workspaceId });
    expect(await list('current')).toEqual([]);
    for (const id of ['b', 'c', 'temp-preview']) {
      await definitions.createAgentDef(definition(id));
      await definitions.saveAgentLoopScript({ id, source, metadata: { workspaceId: 'here' } });
    }
    expect(await list('current', 'elsewhere')).toEqual([]);
    expect(await list('no-workflow', 'here')).toEqual([]);
    const choices = await list('current', 'here');
    expect(choices.map(item => item.definitionId)).toEqual(['current', 'b']);
    expect(JSON.stringify(choices)).not.toContain(source);
    const returning = await list('c', 'here');
    expect(returning.map(item => item.definitionId)).toEqual([getDefaultAgentDefinitionId(), 'c']);
  });

  it('refreshes only uncustomized Personas and keeps local tool policy separate', async () => {
    const [first, second, third, fourth] = getBuiltinPersonas();
    const repository = database.getRepository(AgentDefinitionEntity);
    const prompts = [{ id: 'mine', children: [{ id: 'child', text: 'My instructions' }] }];
    const toolPolicy = { disabledTools: ['wikiSearch', 'wikiOperation'] };
    await repository.save([
      { ...first, contributions: { prompts }, toolPolicy, isCustomized: true },
      { ...definition(second.id), toolPolicy, isCustomized: true },
      { ...third, contributions: { prompts: [] }, toolPolicy, isCustomized: true },
      { ...fourth, contributions: { prompts }, toolPolicy, isCustomized: false },
    ]);
    Object.assign(definitions, { databaseService: { initializeDatabase: async () => {}, getDatabase: async () => database } });
    await definitions.initialize();
    await definitions.initialize();
    expect((await definitions.getAgentDef(first.id))?.contributions).toEqual({ prompts });
    expect(await definitions.getAgentDef(second.id)).not.toHaveProperty('contributions');
    expect((await definitions.getAgentDef(third.id))?.contributions).toEqual({ prompts: [] });
    expect(await definitions.getAgentDef(fourth.id)).toEqual({ ...fourth, toolPolicy });
    const fresh = (await definitions.getAgentTemplates()).find(item => item.id === first.id)!;
    expect(fresh).toEqual(first);
    const edited = await definitions.updateAgentDef({ id: first.id, contributions: { prompts, settings: { mode: 'verbose' }, promptTrees: { notes: prompts } } });
    expect(edited.contributions).toEqual({ prompts, settings: { mode: 'verbose' }, promptTrees: { notes: prompts } });
    expect(edited.toolPolicy).toEqual(toolPolicy);
    const enabled = await definitions.updateAgentDef({ id: first.id, toolPolicy: { disabledTools: [] } });
    expect(enabled.toolPolicy?.disabledTools).toEqual([]);
    expect(enabled.contributions).toEqual(edited.contributions);
  });

  it('infers the host from the builtin reference when saving MJS without a second selector', async () => {
    const id = 'host-from-module';
    const workflow = { kind: 'builtin' as const, id: BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID };
    await definitions.createAgentDef(definition(id, { workflow }));
    expect(await definitions.getAgentDef(id)).toMatchObject({ workflow });
    const source = 'export default function run(ctx) { ctx.finish("review"); }';
    await definitions.saveAgentLoopScript({ id, source });
    expect(await definitions.getAgentDef(id)).toMatchObject({ workflow: { kind: 'source', source } });
  });

  it('groups explicit builtin references without inventing workflows for prompt-only definitions', async () => {
    const workflow = { kind: 'builtin' as const, id: defaultWorkflowId };
    await definitions.createAgentDef(definition('no-workflow'));
    await definitions.createAgentDef(definition('one', { name: 'First assistant', workflow }));
    await definitions.createAgentDef(definition('two', { workflow, toolPolicy: { allowedTools: ['wikiSearch', 'wikiOperation'] } }));
    const service = new AgentInstanceService();
    Object.assign(service, { agentDefinitionService: definitions });
    const workflows = await service.listAgentWorkflows();
    expect(workflows).toHaveLength(1);
    expect(workflows.find(item => item.workflowId === defaultWorkflowId)).toMatchObject({
      agents: expect.arrayContaining(['First assistant', 'two']),
      knowledgeAvailable: true,
      settings: { threshold: { default: 0.85 } },
    });
    await definitions.saveAgentLoopScript({
      id: 'one',
      source: "export const capabilities = {sendModes:[{id:'mine',label:'My own mode'},{id:'next',label:'Next'}]}; export default function run(ctx) { ctx.finish('ready'); }",
    });
    const changed = await service.listAgentWorkflows();
    expect(changed.find(item => item.workflowId === defaultWorkflowId)?.agents).toEqual(['two']);
    expect(changed.find(item => item.workflowId === 'profile:one')).toMatchObject({
      name: 'First assistant',
      sendModes: [{ id: 'mine', label: 'My own mode' }, { id: 'next', label: 'Next' }],
      agents: ['First assistant'],
    });
  });

  it('rejects a second selector even from an outdated IPC client', async () => {
    const id = 'no-second-selector';
    await definitions.createAgentDef(definition(id));
    const extra = { loopId: 'agent-agent-loop' };
    await expect(definitions.updateAgentDef({ id, ...extra })).rejects.toThrow('Unsupported Persona field');
    await expect(definitions.saveAgentLoopScript({ id, ...extra, source: 'export default function run() {}' })).rejects.toThrow('Unsupported Persona field');
    expect(await definitions.getAgentDef(id)).not.toHaveProperty('workflow');
  });

  it('rejects fields outside each write protocol before changing the stored definition or approval', async () => {
    const id = 'check-write-protocol';
    const source = 'export default function run(ctx) { ctx.finish("test"); }';
    const forged = { approvedScriptDigest: await digestNormalizedScript(normalizeScript(source)) };
    await expect(definitions.createAgentDef({ ...definition(id), ...forged })).rejects.toThrow('Unsupported Persona field');
    expect(await definitions.getAgentDef(id)).toBeUndefined();
    const original = await definitions.createAgentDef(definition(id, { metadata: { customField: 'preserved' } }));
    await expect(definitions.updateAgentDef({ id, ...forged })).rejects.toThrow('Unsupported Persona field');
    const scriptInput = { id, source, name: 'not an editor field' };
    await expect(definitions.saveAgentLoopScript(scriptInput)).rejects.toThrow('Unsupported Persona field');
    await expect(definitions.updateAgentDef({ id, workflowInputs: { port: 3 } } as unknown as AgentDefinition)).rejects.toThrow('Invalid workflow inputs');
    await expect(definitions.saveAgentLoopScript({ id, source: '  ' })).rejects.toThrow('Invalid workflow reference');
    expect(await definitions.getAgentDef(id)).toEqual(original);
    expect((await database.getRepository(AgentDefinitionEntity).findOneByOrFail({ id })).approvedScriptDigest).toBeNull();
  });

  it('keeps a customized assistant’s explicit workflow and does not restore a removed one', async () => {
    const id = getDefaultAgentDefinitionId();
    const repository = database.getRepository(AgentDefinitionEntity);
    await repository.save({
      ...definition(id, {
        name: 'My default assistant',
        contributions: { prompts: [{ id: 'system', text: 'Use my instructions' }] },
        workflow: { kind: 'builtin', id: defaultWorkflowId },
        modelConfig: { providerId: 'provider', modelId: 'model' },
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
      contributions: { prompts: [{ id: 'system', text: 'Use my instructions' }] },
      modelConfig: { providerId: 'provider', modelId: 'model' },
      isCustomized: true,
    });

    await definitions.saveAgentLoopScript({
      id,
      source: "export default function run(ctx) { ctx.finish('My workflow'); }",
    });
    await definitions.initialize();
    await expect(readCapabilities()).resolves.toEqual({});

    await repository.update(id, { workflow: () => 'NULL' });
    await definitions.initialize();
    expect((await definitions.getAgentDef(id))?.workflow).toBeUndefined();
  });

  it('retains builtin loop family, script and metadata on save and reload', async () => {
    const saved = definition('builtin-parent', {
      workflow: { kind: 'builtin', id: BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID },
      metadata: { childProfile: 'child' },
    });
    await definitions.createAgentDef(saved);
    expect(await definitions.getAgentDef(saved.id)).toMatchObject({
      workflow: saved.workflow,
      metadata: { childProfile: 'child' },
    });
    await definitions.updateAgentDef({ id: saved.id, metadata: { childProfile: 'other-child' } });
    expect((await definitions.getAgentDef(saved.id))?.metadata).toEqual({ childProfile: 'other-child' });
    expect(typeof await loadAgentAgentLoopScript(saved.workflow!, definitions.getLoopScriptPolicy())).toBe('function');
  });

  it('runs saved and reloaded custom mjs through a child loop and its tool', async () => {
    await definitions.createAgentDef(definition('parent'));
    await definitions.createAgentDef(definition('child', { toolPolicy: { allowedTools: ['wiki-search'] } }));
    await definitions.saveAgentLoopScript({
      id: 'parent',
      metadata: { childProfile: 'child' },
      source: `export default async function run(ctx) {
        const child = await ctx.tools.call('agent-delegate', {profileId: 'child', conversationId: 'child-conversation', prompt: ctx.input.message});
        if (child.conversationRef?.conversationId !== 'child-conversation' || !child.conversationRef.messageId) throw new Error('Missing final child message reference');
        ctx.finish('parent:' + child.text);
      }`,
    });
    await definitions.saveAgentLoopScript({
      id: 'child',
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
      getMessagePage: async (id: string, options: GetMessagePageOptions) =>
        buildConversationMessagePage([...messages.values()].filter(message => message.conversationId === id), id, options, String(clock)),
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
    const context: WorkflowContext = {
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
    await definitions.createAgentDef(definition('imported', { workflow: reference }));
    const digest = await digestNormalizedScript(normalizeScript(source));
    const request = { normalizedSource: normalizeScript(source), digest, reference, scriptType: 'test' };
    const policy = definitions.getLoopScriptPolicy();
    expect(await policy.scriptLoadGate!.admitScriptLoad(request)).toMatchObject({ allowed: false });
    const saved = await definitions.saveAgentLoopScript({ id: 'imported', source });
    expect(saved).not.toHaveProperty('approvedScriptDigest');
    expect((await definitions.getAgentDefs())[0]).not.toHaveProperty('approvedScriptDigest');
    expect(await policy.scriptLoadGate!.admitScriptLoad(request)).toMatchObject({ allowed: true });
    // An unrelated autosave keeps the approval; a new executable source requires applying that source.
    await definitions.updateAgentDef({ id: 'imported', name: 'Renamed' });
    expect(await policy.scriptLoadGate!.admitScriptLoad(request)).toMatchObject({ allowed: true });
    await definitions.updateAgentDef({ id: 'imported', workflow: { ...reference, source: `${source}\n// changed` } });
    expect(await policy.scriptLoadGate!.admitScriptLoad(request)).toMatchObject({ allowed: false });
  });
});
