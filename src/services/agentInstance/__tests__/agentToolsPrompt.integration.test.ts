/**
 * Built-in Persona -> Desktop conversation -> Core preview -> execution catalog.
 */
import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import type { MemeLoopDesktopRuntime } from '@services/agentInstance/runtime/runtime';
import { conversationTrashDefinition } from '@services/agentInstance/tools/conversationTrash';
import { container } from '@services/container';
import type { IDatabaseService } from '@services/database/interface';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import { i18n } from '@services/libs/i18n';
import serviceIdentifier from '@services/serviceIdentifier';
import { type IWorkspaceService, wikiWorkspaceDefaultValues } from '@services/workspaces/interface';
import { createInstance } from 'i18next';
import type { AgentDefinition, PromptPreviewPreparedExecution, ToolExecutionResult } from 'memeloop';
import { getBuiltinPersona } from 'memeloop';
import { nanoid } from 'nanoid';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import english from '../../../../localization/locales/en/agent.json';
import chinese from '../../../../localization/locales/zh-Hans/agent.json';

const translations = createInstance();

describe('default agent tools -> prompt integration', () => {
  let agentDefinitionService: IAgentDefinitionService;
  let agentInstanceService: IAgentInstanceService;
  let externalAPIService: Partial<IExternalAPIService>;

  beforeAll(async () => {
    await translations.init({
      lng: 'en',
      defaultNS: 'agent',
      resources: { en: { agent: english }, 'zh-Hans': { agent: chinese } },
      interpolation: { escapeValue: false },
    });
    await container.get<IDatabaseService>(serviceIdentifier.Database).initializeForApp();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(i18n, 't').mockImplementation(translations.t.bind(translations));
    agentDefinitionService = container.get<IAgentDefinitionService>(serviceIdentifier.AgentDefinition);
    agentInstanceService = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
    externalAPIService = container.get<IExternalAPIService>(serviceIdentifier.ExternalAPI);
    await agentDefinitionService.initialize();
    await agentInstanceService.initialize();

    externalAPIService.getAIConfig = vi.fn().mockResolvedValue({
      default: { providerId: 'mock', modelId: 'mock-model' },
    });
    externalAPIService.getProviderAccounts = vi.fn().mockResolvedValue([{
      providerId: 'mock',
      providerType: 'openai-compatible',
      enabled: true,
      secretRef: 'test://mock/api-key',
      models: [{ modelId: 'mock-model', wireModelId: 'mock-model', apiMode: 'chat-completions' }],
    }]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reflects the general assistant tool catalog in the exact Core preview result', async () => {
    const profile = await agentDefinitionService.getAgentDef('memeloop:general-assistant');
    if (!profile) throw new Error('Missing built-in general assistant profile');
    const definition: AgentDefinition = {
      ...profile,
      modelConfig: { providerId: 'mock', modelId: 'mock-model' },
    };
    vi.spyOn(agentDefinitionService, 'getAgentDef').mockResolvedValue(definition);

    const agent = await agentInstanceService.createAgent(definition.id, { id: nanoid() });
    const runtime = await agentInstanceService.getDurableAgentRuntime();
    const preview = await runtime.preparePromptPreview({ conversationId: agent.id, signal: new AbortController().signal });
    expect(preview.prepared.executionTools.map(tool => tool.name)).toContain('updateConversationIdentity');

    const prepared = await agentInstanceService.preparePromptPreviewExecutionModelRequest({
      requestId: `agent-tools-prompt:${nanoid()}`,
      conversationId: agent.id,
      inputText: '帮我搜一下 wiki 里的笔记',
    });
    let allContent: string;
    try {
      allContent = await readRequest(agentInstanceService, prepared);
    } finally {
      await agentInstanceService.releasePromptPreviewAuditSession({
        sessionId: prepared.sessionId,
        expectedRevision: prepared.revision,
      });
    }

    const { tools } = JSON.parse(allContent) as { tools: Array<{ name: string }> };
    expect(tools.map(tool => tool.name)).toEqual(['runToolScript']);
    expect(allContent).toContain('tools.describe');
    expect(allContent).not.toContain('## ask-question');
    expect(allContent).not.toContain('MCP native tools available');
    expect(allContent).not.toContain('<tool_use');
  }, 30_000);

  it.each(['script', 'native'] as const)('offers workspacesList without reading workspaces during preview (%s)', async mode => {
    const profile = await agentDefinitionService.getAgentDef('memeloop:general-assistant');
    if (!profile) throw new Error('Missing built-in general assistant profile');
    const listWorkspaces = vi.spyOn(container.get<IWorkspaceService>(serviceIdentifier.Workspace), 'getWorkspacesAsList').mockResolvedValue([
      { ...wikiWorkspaceDefaultValues, id: 'notes', name: 'Project notes', homeUrl: 'tidgi://notes', wikiFolderLocation: '/notes' },
    ]);
    vi.spyOn(agentDefinitionService, 'getAgentDef').mockResolvedValue({
      ...profile,
      modelConfig: { providerId: 'mock', modelId: 'mock-model' },
      contributions: { ...profile.contributions, prompts: [{ id: 'guidelines', text: 'Project guidelines.' }] },
      toolPolicy: {
        allowedTools: ['workspacesList'],
        disabledTools: mode === 'script' ? [] : ['runToolScript'],
      },
    });
    const agent = await agentInstanceService.createAgent(profile.id, { id: nanoid() });
    const execution = await agentInstanceService.preparePromptPreviewExecutionModelRequest({
      requestId: `workspace-list:${nanoid()}`,
      conversationId: agent.id,
      inputText: 'List workspaces',
    });
    try {
      const request = await readRequest(agentInstanceService, execution);
      const { messages, tools } = JSON.parse(request) as { messages: unknown[]; tools: Array<{ name: string }> };
      expect(messages).toContainEqual({ role: 'system', content: 'Project guidelines.' });
      expect(request).not.toContain('Project notes');
      expect(request).not.toContain('/notes');
      if (mode === 'script') {
        expect(tools.map(tool => tool.name)).toEqual(['runToolScript']);
      } else {
        const workspaceTools = tools.filter(tool => tool.name === 'workspacesList');
        expect(workspaceTools).toHaveLength(1);
        expect(JSON.stringify(workspaceTools[0])).toContain(translations.t('Schema.WorkspacesList.Description'));
        expect(tools.map(tool => tool.name)).not.toContain('runToolScript');
      }
      const runtime = await agentInstanceService.getDurableAgentRuntime();
      const { prepared } = await runtime.preparePromptPreview({ conversationId: agent.id, signal: new AbortController().signal });
      expect(prepared.executionTools.filter(tool => tool.name === 'workspacesList')).toHaveLength(1);
      expect(listWorkspaces).not.toHaveBeenCalled();
    } finally {
      await agentInstanceService.releasePromptPreviewAuditSession({ sessionId: execution.sessionId, expectedRevision: execution.revision });
    }
  });

  it.each(['script', 'native'] as const)('reads only current wiki IDs and names when workspacesList is called (%s)', async mode => {
    const profile = await agentDefinitionService.getAgentDef('memeloop:general-assistant');
    if (!profile) throw new Error('Missing built-in general assistant profile');
    vi.spyOn(agentDefinitionService, 'getAgentDef').mockResolvedValue({
      ...profile,
      modelConfig: { providerId: 'mock', modelId: 'mock-model' },
      toolPolicy: { allowedTools: ['workspacesList'], disabledTools: mode === 'script' ? [] : ['runToolScript'] },
      contributions: { prompts: [] },
    });
    const listWorkspaces = vi.spyOn(container.get<IWorkspaceService>(serviceIdentifier.Workspace), 'getWorkspacesAsList').mockResolvedValue([]);
    const agent = await agentInstanceService.createAgent(profile.id, { id: nanoid() });
    let first = true;
    vi.spyOn(container.get<IExternalAPIService>(serviceIdentifier.ExternalAPI), 'generatePortableLlm').mockImplementation(async function*() {
      if (first) {
        first = false;
        // The turn's rollback snapshot has already been taken. Only the tool can see this newly opened wiki.
        listWorkspaces.mockClear().mockResolvedValue([
          { ...wikiWorkspaceDefaultValues, id: 'notes', name: 'Project notes', wikiFolderLocation: '/private/notes' },
          { id: 'help', name: 'Help', active: false, order: 2, picturePath: null },
        ]);
        const source = `export default async function({ tools }) { return await tools.call('workspacesList', {}); }`;
        const input: Record<string, string> = mode === 'script' ? { source } : {};
        yield { type: 'tool-call' as const, toolCallId: 'list', toolName: mode === 'script' ? 'runToolScript' : 'workspacesList', input };
        yield { type: 'finish' as const, finishReason: 'tool-calls' };
      } else {
        yield { type: 'text-delta' as const, id: 'answer', text: 'Done' };
        yield { type: 'finish' as const, finishReason: 'stop' };
      }
    });
    await agentInstanceService.executeLocalAgentMessage({
      target: { kind: 'local' },
      provenance: { conversationId: agent.id, definitionId: profile.id, requestId: nanoid(), turnId: nanoid() },
      message: 'List workspaces',
    });
    expect(listWorkspaces).toHaveBeenCalledOnce();
    const page = await agentInstanceService.getAgentStorageFullContentMessagePage(agent.id, { limit: 10, maxBytes: 64 * 1024, direction: 'forward' });
    if (page.reset) throw new Error('Unexpected page reset');
    const result = page.items.flatMap(message => message.parts).find(part => part.type === 'tool-result' && part.toolCallId === 'list');
    if (result?.type !== 'tool-result') throw new Error('Missing workspace list result');
    expect(result.isError).toBe(false);
    expect(result.payload).toEqual([{ id: 'notes', name: 'Project notes' }]);
    expect(JSON.stringify(result)).not.toContain('/private/notes');
  });

  it('lets a second assistant inspect, restore and purge only conversations in the trash', async () => {
    const { id } = await agentInstanceService.createAgent('memeloop:general-assistant', { id: nanoid() });
    const messageId = nanoid();
    await agentInstanceService.appendLocalConversationEvent({
      kind: 'message',
      conversationId: id,
      originNodeId: 'local',
      eventId: messageId,
      timestamp: Date.now(),
      message: { messageId, turnId: messageId, role: 'user', content: 'Test note', parts: [{ type: 'text', text: 'Test note' }] },
    });
    async function invoke(action: string) {
      let result: ToolExecutionResult | undefined;
      await conversationTrashDefinition.onResponseComplete?.({
        toolCall: { found: true, toolId: 'conversation_trash' },
        executeToolCall: async (_name: string, execute: (input: { action: string; conversationId: string }) => Promise<ToolExecutionResult>) => {
          result = await execute({ action, conversationId: id });
          return true;
        },
      } as never);
      return JSON.parse(result!.data!) as unknown;
    }
    await agentInstanceService.deleteAgent(id);
    expect(await invoke('list')).toMatchObject({ items: [{ conversationId: id }] });
    expect(await invoke('read')).toEqual([{ messageId, role: 'user', content: 'Test note' }]);
    await invoke('restore');
    await expect(invoke('purge')).rejects.toThrow('conversation_not_in_trash');
    await agentInstanceService.deleteAgent(id);
    await invoke('purge');
    expect(await invoke('list')).toMatchObject({ items: [] });
    expect(await agentInstanceService.getAgentMessageIdentity(id, messageId)).toBeNull();
  });

  it('removes an explicitly disabled Desktop wiki tool from the generated request', async () => {
    const profile = getBuiltinPersona('memeloop:general-assistant');
    if (!profile) throw new Error('Missing built-in general assistant profile');
    const definition: AgentDefinition = {
      ...profile,
      modelConfig: { providerId: 'mock', modelId: 'mock-model' },
      toolPolicy: { disabledTools: ['wikiSearch'] },
    };
    vi.spyOn(agentDefinitionService, 'getAgentDef').mockResolvedValue(definition);

    const agent = await agentInstanceService.createAgent(definition.id, { id: nanoid() });
    await agentInstanceService.updateAgent(agent.id, { toolPolicy: { allowedTools: ['wikiSearch'], disabledTools: [] } });
    const runtime = await agentInstanceService.getDurableAgentRuntime();
    const preview = await runtime.preparePromptPreview({ conversationId: agent.id, signal: new AbortController().signal });
    expect(preview.prepared.executionTools.map(tool => tool.name)).not.toContain('wiki-search');

    const prepared = await agentInstanceService.preparePromptPreviewExecutionModelRequest({
      requestId: `agent-tools-disabled:${nanoid()}`,
      conversationId: agent.id,
      inputText: '帮我搜一下 wiki 里的笔记',
    });
    let allContent: string;
    try {
      allContent = await readRequest(agentInstanceService, prepared);
    } finally {
      await agentInstanceService.releasePromptPreviewAuditSession({
        sessionId: prepared.sessionId,
        expectedRevision: prepared.revision,
      });
    }

    expect(allContent).not.toContain('wiki-search');
  }, 30_000);

  it('keeps unchecked groups editable without exposing them or option-only handlers to the model', async () => {
    const persona = getBuiltinPersona('memeloop:general-assistant')!;
    const options = { editTiddler: {}, workspacesList: {}, wikiSearch: { sourceType: 'wiki' } };
    vi.spyOn(agentDefinitionService, 'getAgentDef').mockResolvedValue({
      ...persona,
      modelConfig: { providerId: 'mock', modelId: 'mock-model' },
      toolPolicy: { allowedTools: ['wikiSearch', 'git'], disabledTools: ['git'], options },
    });
    const { id } = await agentInstanceService.createAgent(persona.id, { id: nanoid() });
    const runtime = await agentInstanceService.getDurableAgentRuntime();
    const tools = async () => {
      const { prepared } = await runtime.preparePromptPreview({ conversationId: id, signal: new AbortController().signal });
      return prepared.executionTools.map(tool => tool.name);
    };
    await agentInstanceService.updateAgent(id, { toolPolicy: { disabledTools: ['wikiSearch'], options } });
    expect(await runtime.getConversationToolGroups(id)).toEqual(['wikiSearch']);
    expect(await tools()).not.toContain('wiki-search');
    await agentInstanceService.updateAgent(id, { toolPolicy: { disabledTools: [], options } });
    const enabled = await tools();
    expect(enabled).toContain('wiki-search');
    expect(enabled).not.toContain('edit-tiddler');
    expect(enabled).not.toContain('workspacesList');
    expect(enabled).not.toContain('git-log');
    await agentInstanceService.updateAgent(id, { toolPolicy: { allowedTools: [], options } });
    expect(await runtime.getConversationToolGroups(id)).toEqual([]);
    expect(await tools()).not.toContain('wiki-search');
  });

  it.each(['en', 'zh-Hans'])('keeps localized descriptions in the local catalog only (%s)', async language => {
    await translations.changeLanguage(language);
    const profile = getBuiltinPersona('memeloop:general-assistant');
    if (!profile) throw new Error('Missing built-in general assistant profile');
    const definition: AgentDefinition = {
      ...profile,
      modelConfig: { providerId: 'mock', modelId: 'mock-model' },
      toolPolicy: { allowedTools: ['wikiSearch', 'workspacesList'], options: { wikiSearch: { sourceType: 'wiki' } } },
    };
    vi.spyOn(agentDefinitionService, 'getAgentDef').mockResolvedValue(definition);
    const agent = await agentInstanceService.createAgent(definition.id, { id: nanoid() });
    const execution = await agentInstanceService.preparePromptPreviewExecutionModelRequest({
      requestId: `localized-tools:${nanoid()}`,
      conversationId: agent.id,
      inputText: 'Show the available wiki tools',
    });
    try {
      const request = JSON.parse(await readRequest(agentInstanceService, execution)) as { messages: unknown; tools: unknown };
      const description = translations.t('Schema.WikiSearch.Tool.Description');
      const parameterDescription = translations.t('Schema.WikiSearch.Tool.Parameters.workspaceName.Description');
      const workspaceDescription = translations.t('Schema.WorkspacesList.Description');
      expect(JSON.stringify(request)).not.toContain(description);
      expect(JSON.stringify(request)).not.toContain(parameterDescription);
      expect(JSON.stringify(request)).not.toContain(workspaceDescription);
      const host = agentInstanceService as unknown as { getMemeLoopRuntime(): MemeLoopDesktopRuntime };
      const runtime = await host.getMemeLoopRuntime().getCoreRuntime();
      const { prepared } = await runtime.preparePromptPreview({ conversationId: agent.id, signal: new AbortController().signal });
      const text = JSON.stringify(prepared.executionTools.find(tool => tool.name === 'wiki-search'));
      expect(text).toContain(description);
      expect(text).toContain(parameterDescription);
      expect(text).not.toContain('Schema.WikiSearch.');
      expect(JSON.stringify(prepared.executionTools.find(tool => tool.name === 'workspacesList'))).toContain(workspaceDescription);
    } finally {
      await agentInstanceService.releasePromptPreviewAuditSession({ sessionId: execution.sessionId, expectedRevision: execution.revision });
    }
  }, 30_000);
});

async function readRequest(service: IAgentInstanceService, execution: PromptPreviewPreparedExecution): Promise<string> {
  let text = '';
  let cursor: string | undefined;
  do {
    const chunk = await service.getPromptPreviewAuditDetail({
      sessionId: execution.sessionId,
      expectedRevision: execution.revision,
      target: { kind: 'request' },
      maxBytes: 64 * 1_024,
      ...(cursor === undefined ? {} : { cursor }),
    });
    text += new TextDecoder().decode(chunk.canonicalUtf8);
    cursor = chunk.nextCursor;
  } while (cursor !== undefined);
  return text;
}
