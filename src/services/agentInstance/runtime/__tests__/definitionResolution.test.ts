import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import { type AgentDefinition, type AgentRuntimeView, CONVERSATION_READ_TOOL_ID, CONVERSATION_SEND_TOOL_ID, toPersona } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';
import type { IAgentInstanceService } from '../../interface';
import { defaultWorkflowId, desktopWorkflowSettings } from '../../workflowSettings';
import { createDesktopAgentDefinitionResolver } from '../runtime';

function fixture(base: Partial<AgentDefinition> = {}, local: Partial<AgentRuntimeView> = {}, format?: 'wikitext') {
  const definition: AgentDefinition = {
    id: 'assistant',
    name: 'Assistant',
    description: '',
    workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
    contributions: {
      prompts: [{ id: 'system', text: 'base' }],
      settings: { count: 1, enabled: true },
      promptTrees: { context: [{ id: 'context' }], notes: [{ id: 'notes' }] },
    },
    workflowInputs: { scope: 'base', locale: 'en' },
    modelConfig: { providerId: 'provider', modelId: 'base' },
    ...base,
  };
  const instance: AgentRuntimeView = {
    id: 'chat',
    agentDefId: definition.id,
    created: new Date(0),
    status: { state: 'idle' },
    closed: false,
    volatile: false,
    preview: false,
    ...local,
  };
  const getAgentMetadata = vi.fn(async () => instance);
  const getAgentDef = vi.fn(async () => definition);
  const resolve = createDesktopAgentDefinitionResolver({
    fallbackAgentId: 'fallback',
    agentDefinitionService: { getAgentDef } as unknown as IAgentDefinitionService,
    agentInstanceService: { getAgentMetadata } as unknown as IAgentInstanceService,
    ...(format && { getMessageFormat: () => format }),
  });
  return { definition, instance, getAgentMetadata, getAgentDef, read: () => resolve(definition.id, { conversationId: instance.id }) };
}

describe('Desktop Persona resolution', () => {
  it('keeps local handoff consent and target authoritative over Persona and conversation settings', async () => {
    const settings = { noteHandoff: true, knowledgeWorkspaceId: 'other', threshold: 0.7 };
    const f = fixture({ contributions: { settings } }, { contributions: { settings: { knowledgeWorkspaceId: 'third' } } });
    const profile = (await f.read())!;
    expect(profile.contributions?.settings).toEqual({ threshold: 0.7 });
    expect(f.definition.contributions?.settings?.knowledgeWorkspaceId).toBe('other');
    expect(f.instance.contributions?.settings?.knowledgeWorkspaceId).toBe('third');

    const get = vi.fn().mockResolvedValue({ id: 'selected', wikiFolderLocation: 'mock' });
    const selected = { noteHandoff: true, knowledgeWorkspaceId: 'selected' };
    const preferences = { [defaultWorkflowId]: selected };
    expect(await desktopWorkflowSettings(profile, {}, { get })).toEqual({ noteHandoff: false });
    expect(await desktopWorkflowSettings(profile, preferences, { get })).toEqual(selected);
    f.instance.toolPolicy = { disabledTools: ['tiddler-read'] };
    expect(await desktopWorkflowSettings((await f.read())!, preferences, { get })).toEqual({ noteHandoff: false });
    expect(get.mock.calls).toEqual([['selected']]);
  });

  it('does not let a chat re-enable a handoff the Persona declined', async () => {
    const f = fixture({ contributions: { settings: { noteHandoff: false } } }, { contributions: { settings: { noteHandoff: true } } });
    expect((await f.read())?.contributions?.settings).toEqual({ noteHandoff: false });
  });

  it.each([
    { preview: true },
    { volatile: true },
    { agentDefId: 'different' },
    { contributions: { settings: { noteHandoff: false } } },
  ])('withholds handoff settings for %j', async local => {
    const f = fixture({}, local);
    const get = vi.fn();
    const preferences = { [defaultWorkflowId]: { noteHandoff: true, knowledgeWorkspaceId: 'selected' } };
    expect(await desktopWorkflowSettings((await f.read())!, preferences, { get })).toEqual({ noteHandoff: false });
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['spawnAgent', 'spawn-agent', 'runChildAgent'])('applies saved %s permissions before intersecting with current selections', async oldName => {
    const approval = { mode: 'confirm' as const };
    const f = fixture({
      toolPolicy: { allowedTools: [oldName], options: { [oldName]: { approval } } },
    }, {
      toolPolicy: { allowedTools: ['agent-delegate'], options: { 'agent-delegate': { approval: { mode: 'auto' } } } },
    });
    expect((await f.read())?.toolPolicy).toMatchObject({ allowedTools: ['agent-delegate'], options: { 'agent-delegate': { approval } } });
    f.instance.toolPolicy = { disabledTools: [oldName] };
    expect((await f.read())?.toolPolicy).toMatchObject({ allowedTools: [], disabledTools: ['agent-delegate'], options: {} });
    f.definition.toolPolicy = { disabledTools: [oldName] };
    f.instance.toolPolicy = { allowedTools: ['agent-delegate'] };
    expect((await f.read())?.toolPolicy).toMatchObject({ allowedTools: [], disabledTools: ['agent-delegate'], options: {} });
    expect(f.definition.toolPolicy.disabledTools).toEqual([oldName]);
  });

  it('inherits by key, treats empty trees as intentional and keeps host fields out of the script projection', async () => {
    const f = fixture({}, {
      contributions: { prompts: [], settings: { enabled: false }, promptTrees: { notes: [] } },
      workflowInputs: { scope: 'local' },
    });
    const resolved = await f.read();
    expect(resolved?.contributions).toEqual({
      prompts: [],
      settings: { count: 1, enabled: false },
      promptTrees: { context: [{ id: 'context' }], notes: [] },
    });
    expect(resolved?.workflowInputs).toEqual({ scope: 'local', locale: 'en' });
    expect(toPersona(resolved!)).toEqual({
      id: 'assistant',
      name: 'Assistant',
      description: '',
      workflow: f.definition.workflow,
      contributions: resolved?.contributions,
    });
    expect(f.definition.contributions?.prompts).toHaveLength(1);
  });

  it('re-reads the actual conversation every turn and appends formatting without mutating either input', async () => {
    const f = fixture({}, { contributions: { settings: { count: 2 } } }, 'wikitext');
    const first = await f.read();
    f.instance.contributions = { prompts: [{ id: 'local', text: 'new' }] };
    f.instance.modelConfig = { providerId: 'provider', modelId: 'new' };
    const second = await f.read();
    expect(f.getAgentMetadata).toHaveBeenCalledWith('chat');
    expect(f.getAgentDef).toHaveBeenCalledWith('assistant', 'chat');
    expect(first?.contributions?.prompts?.map(node => node.id)).toEqual(['system', 'workflow:reply-format']);
    expect(second?.contributions?.prompts?.map(node => node.id)).toEqual(['local', 'workflow:reply-format']);
    expect(second?.modelConfig).toEqual(f.instance.modelConfig);
    expect(f.instance.contributions.prompts).toHaveLength(1);
    expect(f.definition.contributions?.prompts).toHaveLength(1);
  });

  it('ignores overrides from another definition and rejects a closed conversation', async () => {
    const f = fixture({}, {
      agentDefId: 'another',
      contributions: { prompts: [] },
      workflowInputs: { secret: 'local' },
      toolPolicy: { allowedTools: [] },
      modelConfig: { providerId: 'wrong', modelId: 'wrong' },
    });
    const resolved = await f.read();
    expect(resolved).toMatchObject(f.definition);
    expect(resolved?.workflowInputs).toEqual(f.definition.workflowInputs);
    expect(resolved?.toolPolicy?.allowedTools).toContain('wikiSearch');
    f.instance.closed = true;
    expect(await f.read()).toBeNull();
  });

  it('keeps host exclusions and approval constraints even when a session tries to grant access', async () => {
    const f = fixture({
      toolPolicy: {
        allowedTools: ['git', 'wikiSearch', 'zxScript'],
        disabledTools: ['git'],
        options: { wikiSearch: { approval: { mode: 'confirm' }, limit: 10 }, zxScript: { approval: { denyPatterns: ['blocked'] } } },
      },
    }, {
      toolPolicy: {
        allowedTools: ['git', 'wikiSearch', 'zxScript', 'other'],
        disabledTools: [],
        options: { wikiSearch: { approval: { mode: 'auto' }, hint: 'local' }, zxScript: { approval: { mode: 'auto', allowPatterns: ['*'] } } },
      },
    });
    const policy = (await f.read())?.toolPolicy;
    expect(policy?.allowedTools).toEqual(['wikiSearch', 'zxScript']);
    expect(policy?.disabledTools).toEqual(['git', 'git-run']);
    expect(policy?.options?.wikiSearch).toMatchObject({ approval: { mode: 'confirm' }, limit: 10, hint: 'local' });
    expect(policy?.options?.zxScript.approval).toEqual({ mode: 'confirm', denyPatterns: ['blocked'] });
  });

  it('preserves image selection and narrows volatile previews even with an explicit empty selection', async () => {
    const allowedTools = ['image-generate', 'conversation-set-avatar'];
    const f = fixture({ toolPolicy: { allowedTools } });
    expect((await f.read())?.toolPolicy?.allowedTools).toEqual(allowedTools);
    f.instance.volatile = true;
    f.instance.toolPolicy = { allowedTools: [] };
    const policy = (await f.read())?.toolPolicy;
    expect(policy?.allowedTools).toEqual([]);
    expect(policy?.options).toEqual({});
    expect(policy?.disabledTools).toEqual(expect.arrayContaining([CONVERSATION_SEND_TOOL_ID, CONVERSATION_READ_TOOL_ID]));
    expect(f.definition.toolPolicy?.allowedTools).toEqual(allowedTools);
  });

  it('does not grant tools through stale parameters or a selection outside the host allowlist', async () => {
    const options = { editTiddler: {}, wikiSearch: { sourceType: 'wiki' } };
    const f = fixture({ toolPolicy: { allowedTools: ['wikiSearch'], options } }, {
      toolPolicy: { allowedTools: ['editTiddler', 'wikiSearch'], disabledTools: [], options },
    });
    expect((await f.read())?.toolPolicy).toMatchObject({ allowedTools: ['wikiSearch'], options: { wikiSearch: options.wikiSearch } });
    expect((await f.read())?.toolPolicy?.options).not.toHaveProperty('editTiddler');
    f.definition.toolPolicy = { allowedTools: [], options };
    expect((await f.read())?.toolPolicy).toMatchObject({ allowedTools: [], options: {} });
  });
});
