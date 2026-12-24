/**
 * Integration test: verify that builtin agent definitions with agentTools
 * produce prompt output with tool descriptions.
 *
 * This covers the exact host pipeline: builtin Core profile -> persisted
 * Desktop conversation -> Core-owned preview session -> prompt plugin output.
 */
import { mergeDesktopAgentToolsIntoFrameworkConfig } from '@services/agentDefinition/frameworkConfig';
import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { conversationTrashDefinition } from '@services/agentInstance/tools/conversationTrash';
import { container } from '@services/container';
import type { IDatabaseService } from '@services/database/interface';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import { i18n } from '@services/libs/i18n';
import serviceIdentifier from '@services/serviceIdentifier';
import { type IWorkspaceService, wikiWorkspaceDefaultValues } from '@services/workspaces/interface';
import { createInstance } from 'i18next';
import type { AgentDefinition, PromptPreviewPreparedExecution, ToolExecutionResult } from 'memeloop';
import { getBuiltinLoopProfiles } from 'memeloop';
import { nanoid } from 'nanoid';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import english from '../../../../localization/locales/en/agent.json';
import chinese from '../../../../localization/locales/zh-Hans/agent.json';

const translations = createInstance();

function toAgentDefinition(profile: ReturnType<typeof getBuiltinLoopProfiles>[number]): AgentDefinition {
  return {
    systemPrompt: '',
    tools: [],
    version: '1',
    ...profile,
  };
}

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

  it('reflects the general-assistant agentTools in the exact Core preview result', async () => {
    const profile = await agentDefinitionService.getAgentDef('memeloop:general-assistant');
    if (!profile) throw new Error('Missing built-in general assistant profile');
    const definition: AgentDefinition = {
      ...profile,
      modelConfig: { providerId: 'mock', modelId: 'mock-model' },
    };
    vi.spyOn(agentDefinitionService, 'getAgentDef').mockResolvedValue(definition);

    const agent = await agentInstanceService.createAgent(definition.id, { id: nanoid() });
    const mergedConfig = mergeDesktopAgentToolsIntoFrameworkConfig(
      definition.agentFrameworkConfig,
      definition.agentTools,
    );
    const pluginToolIds = mergedConfig.plugins.map(plugin => plugin.toolId);
    for (const tool of definition.agentTools ?? []) expect(pluginToolIds).toContain(tool.toolId);
    expect(pluginToolIds).toContain('fullReplacement');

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

    expect(allContent).toContain('spawn-agent');
    const { tools } = JSON.parse(allContent) as { tools: Array<{ name: string }> };
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['conversation_trash', 'schedule-task', 'list-schedules', 'remove-schedule', 'update-schedule']));
    expect(allContent).toContain('## ask-question');
    expect(allContent).toContain('**Description**');
    expect(allContent).toContain('**Example arguments**');
    expect(allContent).not.toContain('<tool_use');
  }, 30_000);

  it.each(['before', 'after', 'disabled'] as const)('respects the workspace list template position (%s)', async mode => {
    const profile = await agentDefinitionService.getAgentDef('memeloop:general-assistant');
    if (!profile) throw new Error('Missing built-in general assistant profile');
    vi.spyOn(container.get<IWorkspaceService>(serviceIdentifier.Workspace), 'getWorkspacesAsList').mockResolvedValue([
      { ...wikiWorkspaceDefaultValues, id: 'notes', name: 'Project notes', homeUrl: 'tidgi://notes', wikiFolderLocation: '/notes' },
    ]);
    vi.spyOn(agentDefinitionService, 'getAgentDef').mockResolvedValue({
      ...profile,
      modelConfig: { providerId: 'mock', modelId: 'mock-model' },
      agentTools: [],
      agentFrameworkConfig: {
        ...profile.agentFrameworkConfig,
        prompts: [{ id: 'target', text: 'Project guidelines.', enabled: mode !== 'disabled' }],
        plugins: [{
          id: 'workspace-list',
          toolId: 'workspacesList',
          enabled: true,
          workspacesListParam: { targetId: 'target', position: mode === 'before' ? 'before' : 'after' },
        }],
      },
    });
    const agent = await agentInstanceService.createAgent(profile.id, { id: nanoid() });
    const execution = await agentInstanceService.preparePromptPreviewExecutionModelRequest({
      requestId: `workspace-list:${nanoid()}`,
      conversationId: agent.id,
      inputText: 'List workspaces',
    });
    try {
      const { messages } = JSON.parse(await readRequest(agentInstanceService, execution)) as { messages: Array<{ role: string; content: string }> };
      const list = 'Available Wiki Workspaces:\n- Project notes (ID: notes)';
      const guidelines = 'Project guidelines.';
      const injected = messages.filter(message => message.content.includes('Available Wiki Workspaces:') || message.content.includes(guidelines));
      const order = { before: [list, guidelines], after: [guidelines, list], disabled: [] };
      expect(injected).toEqual(order[mode].map(content => ({ role: 'system', content })));
    } finally {
      await agentInstanceService.releasePromptPreviewAuditSession({ sessionId: execution.sessionId, expectedRevision: execution.revision });
    }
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
    const profile = getBuiltinLoopProfiles().find(agent => agent.id === 'memeloop:general-assistant');
    if (!profile) throw new Error('Missing built-in general assistant profile');
    const definition: AgentDefinition = {
      ...toAgentDefinition(profile),
      modelConfig: { providerId: 'mock', modelId: 'mock-model' },
      agentTools: [{ toolId: 'wikiSearch', enabled: true }],
      agentFrameworkConfig: {
        ...profile.agentFrameworkConfig,
        prompts: profile.agentFrameworkConfig?.prompts ?? [],
        plugins: [{ id: 'wiki-search-editor', toolId: 'wikiSearch', enabled: false }],
      },
    };
    vi.spyOn(agentDefinitionService, 'getAgentDef').mockResolvedValue(definition);

    const agent = await agentInstanceService.createAgent(definition.id, { id: nanoid() });
    const mergedConfig = mergeDesktopAgentToolsIntoFrameworkConfig(
      definition.agentFrameworkConfig,
      definition.agentTools,
    );
    expect(mergedConfig.plugins.find(plugin => plugin.toolId === 'wikiSearch')).toMatchObject({ enabled: false });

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

  it.each(['en', 'zh-Hans'])('prepares readable tool descriptions in both request messages and native tools (%s)', async language => {
    await translations.changeLanguage(language);
    const profile = getBuiltinLoopProfiles().find(agent => agent.id === 'memeloop:general-assistant');
    if (!profile) throw new Error('Missing built-in general assistant profile');
    const definition: AgentDefinition = {
      ...toAgentDefinition(profile),
      modelConfig: { providerId: 'mock', modelId: 'mock-model' },
      agentTools: [],
      agentFrameworkConfig: {
        ...profile.agentFrameworkConfig,
        prompts: [{ id: 'localized-tools', text: 'Available tools', enabled: true }],
        plugins: [{
          id: 'localized-wiki-search',
          toolId: 'wikiSearch',
          enabled: true,
          wikiSearchParam: { sourceType: 'wiki', toolListPosition: { targetId: 'localized-tools', position: 'after' } },
        }],
      },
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
      for (const value of [request.messages, request.tools]) {
        const text = JSON.stringify(value);
        expect(text).toContain(description);
        expect(text).toContain(parameterDescription);
        expect(text).not.toContain('Schema.WikiSearch.');
      }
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
