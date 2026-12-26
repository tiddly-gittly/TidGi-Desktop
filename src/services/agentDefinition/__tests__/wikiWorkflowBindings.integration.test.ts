/** @vitest-environment node */
import 'reflect-metadata';
import { WikiChannel } from '@/constants/channels';
import { TabState, TabType } from '@/pages/Agent/types/tab';
import { AgentInstanceService } from '@services/agentInstance';
import { desktopWorkflowId } from '@services/agentInstance/workflowSettings';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '@services/database/schema/agent';
import { AgentBrowserTabEntity } from '@services/database/schema/agentBrowser';
import { ConversationWorkspaceChoiceEntity } from '@services/database/schema/conversationEditing';
import { AgentRunStateEntity, ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import { WikiWorkflowBindingEntity } from '@services/database/schema/wikiWorkflowBinding';
import type { IWikiService } from '@services/wiki/interface';
import type { IWikiWorkspace } from '@services/workspaces/interface';
import { createAgentInstanceFromDefinition, createAgentLoopRunner, loadAgentToolLoopScript } from 'memeloop';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentDefinitionService } from '../index';
import type { WikiWorkflowSelection } from '../interface';
import { WikiWorkflowBindings } from '../wikiWorkflowBindings';
import { wikiDigest, type WikiOffering } from '../wikiWorkflowSource';

const conversationId = 'chat';
const id = 'assistant';
const entry = '$:/plugins/example/review.mjs';
const source = 'export default function run() { return "review"; }';
const configurable = `${source}
export const capabilities = {settings: {review: {type: "boolean", label: "Review", default: true}}};`;
const workspaces = { get: async (workspaceId: string) => ({ id: workspaceId, name: `Wiki ${workspaceId}`, wikiFolderLocation: 'unused' } as IWikiWorkspace) };
const getFields = (title: string, text: string) => ({ title, text });
const confirm = vi.fn(async (_offer: WikiOffering) => true);
let database: DataSource;
let definitions: AgentDefinitionService;
let declarations: Record<string, unknown>[];
let fields: Map<string, { title: string; text: string }>;
let override: boolean;
let activeWiki: string;
let plugin: string;
const wikiOperation = vi.fn(async (channel: WikiChannel, workspaceId: string, [argument]: string[]) => {
  if (workspaceId !== activeWiki) throw new Error('Unexpected Wiki');
  switch (channel) {
    case WikiChannel.getTiddlersAsJson: {
      if (!argument.includes('tag[$:/tags/AI/Workflow]!is[draft]')) return [];
      const offset = Number(/rest\[(\d+)\]/u.exec(argument)?.[1] ?? 0);
      const page = argument.startsWith('[[')
        ? declarations.filter(item => argument.startsWith(`[[${String(item.title)}]`))
        : declarations.slice(offset, offset + 64);
      return page.map(item => ({ tags: ['$:/tags/AI/Workflow'], ...item }));
    }
    case WikiChannel.getTiddler:
      return { fields: fields.get(argument) };
    case WikiChannel.runFilter:
      return argument.includes(entry) ? [`${override ? 'override' : 'shadow'}:${plugin}`] : [];
    default:
      throw new Error('Unexpected Wiki operation');
  }
});
const list = () => definitions.getWorkflowChoices(conversationId, id);
const resolve = () => definitions.getAgentDef(id, conversationId);
const bindings = (peerId = 'local') =>
  new WikiWorkflowBindings(database, {
    workspaces,
    wiki: { wikiOperationInServer: wikiOperation } as unknown as IWikiService,
    localPeerId: async () => peerId,
    confirm,
  });

async function startRun() {
  const runs = database.getRepository(AgentRunStateEntity);
  await runs.save({
    runId: 'run',
    turnId: 'turn',
    conversationId,
    definitionId: id,
    state: 'running',
    payloadDigest: 'digest',
    requestId: 'request',
    requestPeerId: 'local',
    acceptedAt: 1,
    updatedAt: 1,
  });
  return runs;
}

const selection = async (restore = false): Promise<WikiWorkflowSelection> => {
  const options = await list();
  return {
    conversationId,
    expectedDefinitionId: id,
    workspaceId: activeWiki,
    tabId: null,
    currentKey: options.find(option => option.current)!.key,
    targetKey: options.find(option => restore ? option.restoreBase : option.wiki && !option.current)!.key,
  };
};

beforeEach(async () => {
  vi.clearAllMocks();
  override = false;
  activeWiki = 'a';
  plugin = '$:/plugins/example';
  declarations = [{ title: 'Review', 'ai-workflow': 'mjs@1', entry, metadata: 'Review settings' }];
  fields = new Map([
    [entry, getFields(entry, source)],
    ['Review settings', getFields('Review settings', JSON.stringify({ caption: 'Peer review', version: '1', permissions: ['read'] }))],
  ]);
  database = await new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: [
      AgentDefinitionEntity,
      AgentInstanceEntity,
      AgentInstanceMessageEntity,
      AgentBrowserTabEntity,
      ConversationWorkspaceChoiceEntity,
      AgentRunStateEntity,
      ConversationMetadataFieldEntity,
      WikiWorkflowBindingEntity,
    ],
    synchronize: true,
  }).initialize();
  const wikiWorkflows = bindings();
  definitions = new AgentDefinitionService();
  Object.assign(definitions, {
    dataSource: database,
    agentDefRepository: database.getRepository(AgentDefinitionEntity),
    workspaceService: workspaces,
    deviceNetwork: { getLocalIdentity: async () => ({ peerId: 'local' }) },
    wikiWorkflows,
  });
  const base = await definitions.createAgentDef({
    id,
    name: 'My prompt',
    description: 'Saved assistant',
    version: '1',
    toolPolicy: { allowedTools: ['test'] },
    contributions: { prompts: [{ id: 'system', role: 'system', text: 'Original' }] },
    workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
  });
  await database.getRepository(AgentInstanceEntity).save({ ...createAgentInstanceFromDefinition(base, { id: conversationId }), preview: false, volatile: false });
  await database.getRepository(ConversationWorkspaceChoiceEntity).save({ conversationId, workspaceId: 'a' });
});

afterEach(async () => {
  await database.destroy();
});

describe('Wiki workflow bindings', () => {
  it('looks up live settings by selected origin even for identical labels, file names and inline copies', async () => {
    declarations = [];
    const modes = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];
    const settings = {
      [`profile:${id}`]: { defaultSendMode: 'a' },
      'profile:one': { defaultSendMode: 'b' },
      'profile:two': { defaultSendMode: 'a' },
      'profile:copy': { defaultSendMode: 'a' },
    };
    const service = new AgentInstanceService();
    Object.assign(service, {
      agentDefinitionService: definitions,
      getAgentMetadata: async () => ({ agentDefId: id }),
      getMemeLoopRuntime: () => ({ getLoopCapabilities: async () => ({ sendModes: modes }) }),
      preferenceService: { getPreferences: () => ({ agentWorkflowSettings: settings }) },
    });
    const capabilities = () => service.getConversationWorkflowCapabilities(conversationId, id);
    const original = await definitions.saveAgentLoopScript({ id, source: 'export default () => "original"' });
    for (const owner of ['one', 'two', 'copy']) {
      const script = `export default () => "${owner === 'copy' ? 'one' : owner}"`;
      await definitions.createAgentDef({ ...original, id: owner, name: 'Same label' });
      await definitions.saveAgentLoopScript({ id: owner, source: script });
      await definitions.updateAgentDef({ id: owner, workflow: { kind: 'source', source: script, name: 'same.mjs' } });
    }
    const choose = async (targetDefinitionId: string) => {
      const options = await list();
      const currentKey = (options.find(option => option.current) ?? options.find(option => option.definitionId === id))!.key;
      const targetKey = options.find(option => targetDefinitionId === id ? option.restoreBase : option.definitionId === targetDefinitionId)!.key;
      await definitions.selectWorkflow({ conversationId, expectedDefinitionId: id, targetDefinitionId, workspaceId: activeWiki, tabId: null, currentKey, targetKey });
    };
    expect(await capabilities()).toMatchObject({ workflowId: `profile:${id}`, defaultSendMode: 'a' });
    await choose('two');
    expect(await capabilities()).toMatchObject({ workflowId: 'profile:two', defaultSendMode: 'a' });
    await choose('copy');
    expect(await capabilities()).toMatchObject({ workflowId: 'profile:copy', defaultSendMode: 'a' });
    settings['profile:copy'].defaultSendMode = 'b';
    expect(await capabilities()).toMatchObject({ workflowId: 'profile:copy', defaultSendMode: 'b' });
    await choose(id);
    expect(await capabilities()).toMatchObject({ workflowId: `profile:${id}`, defaultSendMode: 'a' });
    expect(await resolve()).toEqual(original);
  });

  it('switches local MJS → Wiki → local MJS → original without importing another Persona or losing tool policy', async () => {
    const config = {
      prompts: [{ id: 'custom', text: 'Keep these exact instructions' }],
      settings: { mode: 'brief' },
      promptTrees: { notes: [{ id: 'extra', text: 'My notes' }] },
    };
    const base = await definitions.updateAgentDef({
      id,
      contributions: config,
      toolPolicy: { disabledTools: ['test'] },
      workflowInputs: { topic: 'private' },
      metadata: { persona: 'me' },
    });
    await definitions.createAgentDef({
      ...base,
      id: 'other',
      name: 'Another Persona',
      contributions: { prompts: [] },
      toolPolicy: { allowedTools: ['other'] },
      workflowInputs: { topic: 'not inherited' },
    });
    const other = await definitions.saveAgentLoopScript({
      id: 'other',
      source: 'export default function run(ctx) { ctx.finish("local"); }',
      metadata: { workspaceName: 'Wiki a', persona: 'other' },
    });
    const options = await list();
    const request = {
      ...await selection(),
      targetDefinitionId: other.id,
      targetKey: options.find(option => option.definitionId === other.id)!.key,
    };
    const changed = vi.fn();
    const subscription = definitions.workflowChanged$.subscribe(changed);
    await definitions.selectWorkflow(request);
    expect(changed).toHaveBeenCalledWith(id);
    const selected = (await resolve())!;
    expect(desktopWorkflowId(selected)).toBe('profile:other');
    expect(selected).toEqual({ ...base, workflow: { ...other.workflow, name: expect.any(String) } });
    await expect(definitions.updateAgentDef({ id, workflow: selected.workflow })).rejects.toThrow('Reserved');
    expect(await definitions.getAgentDef(other.id)).toEqual(other);
    expect(await definitions.hasLocalWikiWorkflow(conversationId, id)).toBe(false);
    expect((await database.manager.findOneByOrFail(WikiWorkflowBindingEntity, { conversationId })).snapshot).not.toHaveProperty('source');
    await definitions.selectWikiWorkflow(await selection());
    expect(await resolve()).toMatchObject({ id, contributions: config, workflow: { source } });
    expect(confirm).toHaveBeenCalledOnce();
    const fromWiki = (await list()).find(option => option.current)!;
    await definitions.selectWorkflow({ ...request, currentKey: fromWiki.key });
    expect(await resolve()).toEqual(selected);
    expect(await definitions.getAgentDef(id)).toEqual(base);
    await definitions.selectWikiWorkflow(await selection(true));
    expect(await resolve()).toEqual(base);
    expect(await database.manager.count(WikiWorkflowBindingEntity)).toBe(0);
    subscription.unsubscribe();
  });

  it('does not borrow another copy’s approval after the chosen source is revoked', async () => {
    declarations = [];
    for (const other of ['first', 'second']) {
      await definitions.createAgentDef({ id: other, name: other, description: '', contributions: { prompts: [{ id: 'system', text: 'Different' }] } });
      await definitions.saveAgentLoopScript({ id: other, source });
    }
    const options = await list();
    const target = options.find(option => option.definitionId !== id)!;
    const request = {
      tabId: null,
      conversationId,
      expectedDefinitionId: id,
      targetDefinitionId: target.definitionId,
      workspaceId: activeWiki,
      currentKey: options.find(option => option.definitionId === id)!.key,
      targetKey: target.key,
    };
    const runs = await startRun();
    await expect(definitions.selectWorkflow(request)).rejects.toThrow('current response');
    await runs.delete('run');
    await definitions.selectWorkflow(request);
    await database.manager.update(AgentDefinitionEntity, target.definitionId, { approvedScriptDigest: null });
    await expect(resolve()).rejects.toThrow('workflow has changed');
    expect((await list())[0]).toMatchObject({ current: true, unavailable: true });
    await definitions.selectWikiWorkflow(await selection(true));
    await expect(definitions.selectWorkflow(request)).rejects.toThrow('workflow has changed');
    expect((await resolve())?.workflow?.kind).toBe('builtin');
  });

  it('keeps a binding on page two, rejects earlier aliases and stops scanning at a distinct target', async () => {
    const request = await selection();
    await definitions.selectWikiWorkflow(request);
    const approved = await resolve();
    const alias = { title: 'Alias', 'ai-workflow': 'mjs@1', text: source };
    declarations.unshift(
      alias,
      ...Array.from({ length: 63 }, (_, index) => ({
        title: `Flow ${index}`,
        'ai-workflow': 'mjs@1',
        text: `export default () => ${index}`,
      })),
    );
    const choices = await list();
    expect(choices[0]).toMatchObject({ current: true, key: request.targetKey, wiki: { approved: true } });
    expect(choices.some(choice => choice.wiki?.title === alias.title)).toBe(false);
    expect(await resolve()).toEqual(approved);

    const original = declarations.pop()!;
    const duplicate = (await list()).find(choice => choice.wiki?.title === alias.title)!;
    declarations.push(original);
    await expect(definitions.selectWikiWorkflow({ ...request, currentKey: request.targetKey, targetKey: duplicate.key })).rejects.toThrow('changed');
    expect(confirm).toHaveBeenCalledOnce();
    const target = choices.find(choice => choice.wiki?.title === 'Flow 0')!;
    wikiOperation.mockClear();
    expect(await definitions.selectWikiWorkflow({ ...request, currentKey: request.targetKey, targetKey: target.key })).toBe(true);
    const queries = wikiOperation.mock.calls.filter(([channel]) => channel === WikiChannel.getTiddlersAsJson).map(([, , [query]]) => query);
    expect(queries).toEqual([expect.stringContaining('sort[title]limit[64]'), expect.stringContaining('[[Flow 0]tag[')]);
  });

  it('keeps the same declaration title separate across Wiki and plugin origins', async () => {
    await definitions.selectWikiWorkflow(await selection());
    const first = desktopWorkflowId((await resolve())!);
    plugin = '$:/plugins/another';
    await definitions.selectWikiWorkflow(await selection());
    const differentPlugin = desktopWorkflowId((await resolve())!);
    activeWiki = 'b';
    await database.getRepository(ConversationWorkspaceChoiceEntity).save({ conversationId, workspaceId: activeWiki });
    await definitions.selectWikiWorkflow(await selection());
    const differentWiki = desktopWorkflowId((await resolve())!);
    expect(new Set([first, differentPlugin, differentWiki]).size).toBe(3);
  });

  it('shares settings across conversations and revisions, not approval tokens or assistant defaults', async () => {
    fields.set(entry, getFields(entry, configurable));
    const service = new AgentInstanceService();
    const wikiWorkflows = bindings();
    const admit = vi.spyOn(wikiWorkflows, 'admit');
    Object.assign(definitions, { wikiWorkflows });
    Object.assign(service, { agentDefinitionService: definitions });
    const preferences = async () => (await service.listAgentWorkflows()).filter(workflow => workflow.workflowId.startsWith('wiki:'));
    expect(await preferences()).toEqual([]);
    expect(admit).not.toHaveBeenCalled();
    const request = await selection();
    await definitions.selectWikiWorkflow(request);
    const first = (await resolve())!;
    const workflowId = `wiki:${wikiDigest(JSON.stringify(['a', '$:/plugins/example', 'Review']))}`;
    expect(desktopWorkflowId(first)).toBe(workflowId);
    const other = createAgentInstanceFromDefinition((await definitions.getAgentDef(id))!, { id: 'second' });
    await database.getRepository(AgentInstanceEntity).save({ ...other, preview: false, volatile: false });
    await database.getRepository(ConversationWorkspaceChoiceEntity).save({ conversationId: other.id, workspaceId: 'a' });
    await definitions.selectWikiWorkflow({ ...request, conversationId: other.id });
    const second = (await definitions.getAgentDef(id, other.id))!;
    expect(second.workflow).not.toEqual(first.workflow);
    expect(desktopWorkflowId(second)).toBe(workflowId);
    expect(await preferences()).toMatchObject([{
      workflowId,
      name: 'Peer review · Wiki a · $:/plugins/example',
      agents: ['My prompt'],
      settings: { review: { default: true } },
    }]);
    expect(admit).toHaveBeenCalledTimes(1);

    const runs = await startRun();
    expect(await resolve()).toEqual(first);
    fields.set(entry, getFields(entry, `${configurable}\n// revision two`));
    expect(await resolve()).toEqual(first);
    expect(await preferences()).toEqual([]);
    expect(admit).toHaveBeenCalledTimes(1);
    await runs.delete('run');
    await definitions.selectWikiWorkflow(await selection());
    expect(desktopWorkflowId((await resolve())!)).toBe(workflowId);
    expect(await preferences()).toMatchObject([{ workflowId }]);
    await definitions.selectWikiWorkflow(await selection(true));
    expect(await preferences()).toEqual([]);
    await definitions.selectWikiWorkflow(await selection());
    expect(desktopWorkflowId((await resolve())!)).toBe(workflowId);
    declarations[0].title = 'Different declaration';
    await definitions.selectWikiWorkflow(await selection());
    expect(desktopWorkflowId((await resolve())!)).not.toBe(workflowId);
  });

  it('reads the approved conversation workflow settings and excludes paused bindings from preferences', async () => {
    fields.set(entry, getFields(entry, configurable));
    await definitions.selectWikiWorkflow(await selection());
    const service = new AgentInstanceService();
    const workflowId = desktopWorkflowId((await resolve())!);
    const sendModes = [{ id: 'first', label: 'First' }, { id: 'second', label: 'Second' }];
    const settings = { defaultSendMode: { type: 'select', label: 'Mode', options: sendModes, default: 'first' } };
    Object.assign(service, {
      agentDefinitionService: definitions,
      getAgentMetadata: async () => ({ agentDefId: id }),
      getMemeLoopRuntime: () => ({ getLoopCapabilities: async () => ({ sendModes, settings }) }),
      preferenceService: { getPreferences: () => ({ agentWorkflowSettings: { [workflowId]: { defaultSendMode: 'second' } } }) },
    });
    expect(await service.getConversationWorkflowCapabilities(conversationId, id)).toMatchObject({ workflowId, defaultSendMode: 'second' });
    await database.getRepository(ConversationMetadataFieldEntity).save({
      conversationId,
      field: 'executionPeerId',
      valueJson: '"remote"',
      lamportClock: 1,
      originNodeId: 'local',
      eventId: 'event',
    });
    wikiOperation.mockClear();
    expect((await service.listAgentWorkflows()).some(item => item.workflowId === workflowId)).toBe(false);
    expect(wikiOperation).not.toHaveBeenCalled();
  });

  it('shares one binding between the Wiki frontend and the verified Desktop tab in both directions', async () => {
    await database.getRepository(AgentBrowserTabEntity).save({
      id: 'tab',
      title: 'Conversation',
      tabType: TabType.CHAT,
      state: TabState.ACTIVE,
      opened: true,
      data: { agentId: conversationId, agentDefId: id },
    });
    const wiki = await selection();
    const desktop = { ...wiki, tabId: 'tab' };
    await definitions.selectWikiWorkflow(wiki);
    await expect(definitions.selectWikiWorkflow(desktop)).rejects.toThrow('changed');
    await definitions.selectWikiWorkflow({ ...await selection(true), tabId: 'tab' });
    await definitions.selectWikiWorkflow(desktop);
    await definitions.selectWikiWorkflow(await selection(true));
    expect((await resolve())?.workflow?.kind).toBe('builtin');
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('runs the approved source through the Core runner and invalidates it on a synchronized profile switch', async () => {
    fields.set(entry, getFields(entry, 'export default function run(ctx) { ctx.finish("from Wiki"); }'));
    await definitions.selectWikiWorkflow(await selection());
    const runner = await createAgentLoopRunner({
      storage: new AgentInstanceService(),
      resolveAgentDefinition: async () => await resolve() ?? null,
      loopScriptPolicy: definitions.getLoopScriptPolicy(),
      localNodeId: 'local',
      llmProvider: { name: 'unused', chat: vi.fn() },
      network: { start: vi.fn(), stop: vi.fn() },
      tools: { registerTool: vi.fn(), getTool: () => ({ name: 'test', description: 'Fixture', execute: vi.fn() }), listTools: () => ['test'] },
      syncAdapters: [],
    }, { definitionId: id, conversationId });
    const steps = [];
    for await (const step of runner!({ conversationId, message: 'hello' })) steps.push(step);
    expect(steps).toContainEqual({ type: 'message', data: 'from Wiki' });
    await database.getRepository(AgentInstanceEntity).update(conversationId, { agentDefId: 'other' });
    expect(await definitions.hasLocalWikiWorkflow(conversationId, id)).toBe(false);
    expect((await resolve())?.workflow?.kind).toBe('builtin');
  });

  it('lists metadata, not code, and imports via Core only after host consent without changing the assistant', async () => {
    declarations.push({ title: 'Duplicate', 'ai-workflow': 'mjs@1', text: source }, { title: 'Broken', 'ai-workflow': 'mjs@1', entry: 'missing' });
    const choices = await list();
    expect(choices).toHaveLength(2);
    expect(JSON.stringify(choices)).not.toContain(source);
    expect(choices[1]).toMatchObject({
      scriptName: 'Peer review',
      wiki: { title: 'Review', entry, plugin: '$:/plugins/example', override: false, digest: wikiDigest(source), permissions: 'read', version: '1', approved: false },
    });
    const request = await selection();
    confirm.mockResolvedValueOnce(false);
    expect(await definitions.selectWikiWorkflow(request)).toBe(false);
    expect((await resolve())?.workflow?.kind).toBe('builtin');
    const changed = vi.fn();
    const subscription = definitions.workflowChanged$.subscribe(changed);
    expect(await definitions.selectWikiWorkflow(request)).toBe(true);
    expect(changed).toHaveBeenCalledWith(id);
    subscription.unsubscribe();
    const effective = (await resolve())!;
    expect(effective).toMatchObject({ id, toolPolicy: { allowedTools: ['test'] }, contributions: { prompts: [{ text: 'Original' }] } });
    expect((await definitions.getAgentDef(id))?.workflow?.kind).toBe('builtin');
    expect((await list())[0]).toMatchObject({ current: true, wiki: { approved: true } });
    expect(await database.getRepository(AgentInstanceEntity).find()).toMatchObject([{ id: conversationId, agentDefId: id }]);
    const policy = definitions.getLoopScriptPolicy();
    expect(typeof await loadAgentToolLoopScript(effective.workflow!, policy)).toBe('function');
    await expect(definitions.createAgentDef({ ...effective, id: 'copy' })).rejects.toThrow('Reserved');
    await expect(definitions.updateAgentDef({ id, workflow: effective.workflow })).rejects.toThrow('Reserved');
    await expect(loadAgentToolLoopScript({ kind: 'source', source, name: 'copy.mjs' }, policy)).rejects.toThrow();
    await definitions.selectWikiWorkflow(await selection(true));
    expect((await resolve())?.workflow?.kind).toBe('builtin');
    await expect(loadAgentToolLoopScript(effective.workflow!, policy)).rejects.toThrow();
  });

  it('prefers a Wiki workflow over switching to an unrelated assistant with the same script', async () => {
    await definitions.createAgentDef({ id: 'other', name: 'Other', description: '', contributions: { prompts: [{ id: 'system', text: 'Different' }] } });
    await definitions.saveAgentLoopScript({ id: 'other', source });
    expect(await list()).toMatchObject([{ current: true }, { definitionId: id, wiki: { approved: false } }]);
    await definitions.selectWikiWorkflow(await selection());
    expect(confirm).toHaveBeenCalledOnce();
    expect(await resolve()).toMatchObject({ id, contributions: { prompts: [{ text: 'Original' }] } });
  });

  it('requires an explicit protocol before and after native consent and on subsequent admission', async () => {
    const request = await selection();
    const declaration = declarations[0];
    delete declaration['ai-workflow'];
    await expect(definitions.selectWikiWorkflow(request)).rejects.toThrow('changed');
    declaration['ai-workflow'] = 'mjs@2';
    expect(await list()).toEqual([]);
    await expect(definitions.selectWikiWorkflow(request)).rejects.toThrow('changed');
    expect(confirm).not.toHaveBeenCalled();

    declaration['ai-workflow'] = 'mjs@1';
    confirm.mockImplementationOnce(async () => {
      delete declaration['ai-workflow'];
      return true;
    });
    await expect(definitions.selectWikiWorkflow(request)).rejects.toThrow('changed');
    expect(await database.manager.count(WikiWorkflowBindingEntity)).toBe(0);

    declaration['ai-workflow'] = 'mjs@1';
    await definitions.selectWikiWorkflow(request);
    expect(confirm).toHaveBeenCalledTimes(2);
    const reference = (await resolve())!.workflow!;
    declaration['ai-workflow'] = 'mjs@2';
    await expect(bindings().admit(reference)).rejects.toThrow('changed');
    await expect(resolve()).rejects.toThrow('changed');
    expect((await list())[0]).toMatchObject({ current: true, unavailable: true, wiki: { approved: false } });
    await definitions.selectWikiWorkflow(await selection(true));
    expect((await resolve())?.workflow?.kind).toBe('builtin');
  });

  it('never treats a pinned snapshot without the approved protocol as executable', async () => {
    await definitions.selectWikiWorkflow(await selection());
    await startRun();
    const reference = (await resolve())!.workflow!;
    const repository = database.getRepository(WikiWorkflowBindingEntity);
    const bound = await repository.findOneByOrFail({ conversationId });
    expect(bound).toMatchObject({ pinnedRun: 'run', snapshot: { protocol: 'mjs@1' } });
    Reflect.deleteProperty(bound.snapshot, 'protocol');
    await repository.save(bound);
    await expect(bindings().admit(reference)).rejects.toThrow('changed');
    await expect(resolve()).rejects.toThrow('changed');
  });

  it('rechecks exact content, provenance and workspace after consent and rejects stale UI', async () => {
    const request = await selection();
    confirm.mockImplementationOnce(async () => {
      fields.set(entry, getFields(entry, `${source}  `));
      return true;
    });
    await expect(definitions.selectWikiWorkflow(request)).rejects.toThrow('changed');
    await expect(definitions.selectWikiWorkflow(request)).rejects.toThrow('changed');
    expect(confirm).toHaveBeenCalledTimes(1);
    const updated = await selection();
    override = true;
    await expect(definitions.selectWikiWorkflow(updated)).rejects.toThrow('changed');
    const local = await selection();
    expect((await list())[1].wiki?.override).toBe(true);
    confirm.mockImplementationOnce(async () => {
      await database.getRepository(ConversationWorkspaceChoiceEntity).update(conversationId, { workspaceId: 'b' });
      return true;
    });
    await expect(definitions.selectWikiWorkflow(local)).rejects.toThrow('changed');
    expect((await resolve())?.workflow?.kind).toBe('builtin');
  });

  it('pins a running turn, blocks stale code on the next turn, reapproves changes and recovers from removal', async () => {
    await definitions.selectWikiWorkflow(await selection());
    const runs = await startRun();
    const pinned = await resolve();
    fields.set(entry, getFields(entry, `${source}\n// updated`));
    await expect(definitions.selectWikiWorkflow(await selection())).rejects.toThrow('current response');
    expect(await resolve()).toEqual(pinned);
    expect(typeof await loadAgentToolLoopScript(pinned!.workflow!, definitions.getLoopScriptPolicy())).toBe('function');
    await runs.delete('run');
    await expect(loadAgentToolLoopScript(pinned!.workflow!, definitions.getLoopScriptPolicy())).rejects.toThrow('changed');
    await expect(resolve()).rejects.toThrow('changed');
    expect((await list())[0]).toMatchObject({ unavailable: true, current: true, wiki: { version: '1', digest: wikiDigest(source) } });
    await definitions.selectWikiWorkflow(await selection());
    expect(confirm).toHaveBeenCalledTimes(2);
    expect((await resolve())?.workflow).toMatchObject({ source: `${source}\n// updated` });
    declarations = [];
    await expect(resolve()).rejects.toThrow('changed');
    await definitions.selectWikiWorkflow(await selection(true));
    expect(await list()).toEqual([]);
  });

  it('isolates other workspaces, remote hosts and deleted conversations', async () => {
    const request = await selection();
    const peers = database.getRepository(ConversationMetadataFieldEntity);
    await peers.save({ conversationId, field: 'executionPeerId', valueJson: '"remote"', lamportClock: 1, originNodeId: 'local', eventId: 'event' });
    await expect(definitions.selectWikiWorkflow(request)).rejects.toThrow('changed');
    expect(await list()).toEqual([]);
    await peers.delete({ conversationId });
    await definitions.selectWikiWorkflow(request);
    const choices = database.getRepository(ConversationWorkspaceChoiceEntity);
    await choices.update(conversationId, { workspaceId: 'b' });
    expect((await resolve())?.workflow?.kind).toBe('builtin');
    await choices.update(conversationId, { workspaceId: 'a' });
    expect((await resolve())?.workflow?.kind).toBe('builtin');
    await definitions.selectWikiWorkflow(request);
    await choices.delete(conversationId);
    expect(await database.getRepository(WikiWorkflowBindingEntity).count()).toBe(0);
  });

  it('suspends the local binding on remote execution and revalidates it on return without exporting consent', async () => {
    await definitions.selectWikiWorkflow(await selection());
    const reference = (await resolve())!.workflow!;
    const peers = database.getRepository(ConversationMetadataFieldEntity);
    await peers.save({ conversationId, field: 'executionPeerId', valueJson: '"remote"', lamportClock: 1, originNodeId: 'local', eventId: 'event' });
    wikiOperation.mockClear();
    expect(await definitions.hasLocalWikiWorkflow(conversationId, id)).toBe(true);
    expect(await list()).toEqual([]);
    expect((await resolve())?.workflow?.kind).toBe('builtin');
    await expect(loadAgentToolLoopScript(reference, definitions.getLoopScriptPolicy())).rejects.toThrow();
    expect(wikiOperation).not.toHaveBeenCalled();
    await peers.update({ conversationId, field: 'executionPeerId' }, { valueJson: '"local"' });
    expect((await resolve())?.workflow).toEqual(reference);
    fields.set(entry, getFields(entry, `${source}\n// newer`));
    await expect(resolve()).rejects.toThrow('changed');
  });

  it('lets synchronization proceed during a pinned run and never resurrects an obsolete scope', async () => {
    await definitions.selectWikiWorkflow(await selection());
    const runs = await startRun();
    const pinned = await resolve();
    const choices = database.getRepository(ConversationWorkspaceChoiceEntity);
    await choices.save({ conversationId, workspaceId: 'b' });
    await choices.save({ conversationId, workspaceId: 'a' });
    await database.getRepository(ConversationMetadataFieldEntity).save({
      conversationId,
      field: 'definitionId',
      valueJson: JSON.stringify(id),
      lamportClock: 2,
      originNodeId: 'remote',
      eventId: 'new-definition',
    });
    expect(await resolve()).toEqual(pinned);
    await runs.delete('run');
    expect((await resolve())?.workflow?.kind).toBe('builtin');
    expect(await definitions.hasLocalWikiWorkflow(conversationId, id)).toBe(false);
  });

  it('retains the approved revision across service reloads but never transfers it to a different local peer', async () => {
    await definitions.selectWikiWorkflow(await selection());
    const original = await resolve();
    await database.synchronize();
    Object.assign(definitions, { wikiWorkflows: bindings('another-device') });
    expect((await resolve())?.workflow?.kind).toBe('builtin');
    Object.assign(definitions, { wikiWorkflows: bindings() });
    expect(await resolve()).toEqual(original);
    fields.set('Review settings', getFields('Review settings', JSON.stringify({ caption: 'Peer review', version: '2' })));
    await expect(resolve()).rejects.toThrow('changed');
    confirm.mockResolvedValueOnce(false);
    expect(await definitions.selectWikiWorkflow(await selection())).toBe(false);
    expect((await list())[0]).toMatchObject({ unavailable: true, wiki: { version: '1' } });
  });
});
