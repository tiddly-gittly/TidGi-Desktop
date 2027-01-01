/**
 * Integration test: every agent tool exercised with mocked AI + real tool execution.
 * Verifies the Desktop Wiki worker calls and the results returned to the model.
 */
import { WikiChannel } from '@/constants/channels';
import { Client } from '@modelcontextprotocol/sdk/client';
import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import type { AgentDefinition, AgentRuntimeView, PortableLlmJsonValue, PortableLlmStreamPart } from 'memeloop';
import path from 'node:path';

import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { cleanupMCPClient } from '@services/agentInstance/tools/modelContextProtocol';
import { container } from '@services/container';
import type { IDatabaseService } from '@services/database/interface';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import type { IPreferenceService } from '@services/preferences/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import { SupportedStorageServices } from '@services/types';
import type { IWikiService } from '@services/wiki/interface';
import type { IWorkspaceService } from '@services/workspaces/interface';
import { getBuiltinPersona } from 'memeloop';
import { nanoid } from 'nanoid';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

function testWorkspace() {
  return {
    id: 'CJXwbR91GJmElyURHiGA1',
    name: 'wiki',
    wikiFolderLocation: path.resolve('test-artifacts', 'all-tools-integration', 'wiki'),
    homeUrl: 'http://localhost:5213/',
    port: 5213,
    isSubWiki: false,
    tagNames: [],
    lastUrl: null,
    active: true,
    hibernated: false,
    order: 1,
    enableHTTPAPI: false,
    gitUrl: null,
    readOnlyMode: false,
    storageService: SupportedStorageServices.local,
    syncOnInterval: false,
    syncOnStartup: false,
    tokenAuth: false,
    transparentBackground: false,
    userName: '',
    picturePath: null,
  };
}

describe('all tools integration', () => {
  let agentInstanceService: IAgentInstanceService;
  let testAgentInstance: AgentRuntimeView;
  let mockExternalAPIService: Partial<IExternalAPIService>;
  let mockWikiService: Partial<IWikiService>;
  let mockWorkspaceService: Partial<IWorkspaceService>;

  beforeAll(async () => {
    await container.get<IDatabaseService>(serviceIdentifier.Database).initializeForApp();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    mockExternalAPIService = container.get(serviceIdentifier.ExternalAPI);
    mockWikiService = container.get(serviceIdentifier.Wiki);
    mockWorkspaceService = container.get(serviceIdentifier.Workspace);

    agentInstanceService = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
    const definition = container.get<IAgentDefinitionService>(serviceIdentifier.AgentDefinition);
    await definition.initialize();
    await agentInstanceService.initialize();

    const defaultProfile = getBuiltinPersona('memeloop:general-assistant');
    if (!defaultProfile) throw new Error('Missing built-in general assistant profile');
    const defaultAgent: AgentDefinition = {
      ...defaultProfile,
      modelConfig: {
        providerId: 'mock',
        modelId: 'mock-model',
        parameters: { temperature: 0.7 },
      },
      toolPolicy: { allowedTools: ['workspacesList', 'wikiSearch', 'wikiOperation', 'editTiddler', 'ask-question', 'webFetch'] },
    };

    vi.spyOn(definition, 'getAgentDef').mockResolvedValue(defaultAgent);
    testAgentInstance = await agentInstanceService.createAgent(defaultAgent.id, { id: nanoid() });
    await agentInstanceService.updateAgent(testAgentInstance.id, { name: 'Tool integration fixture' });

    mockExternalAPIService.getAIConfig = vi.fn().mockResolvedValue({
      default: { providerId: 'mock', modelId: 'mock-model', parameters: { temperature: 0.7 } },
    });
    mockExternalAPIService.getProviderAccounts = vi.fn().mockResolvedValue([{
      providerId: 'mock',
      providerType: 'openai-compatible',
      enabled: true,
      secretRef: 'test://mock/api-key',
      models: [{ modelId: 'mock-model', wireModelId: 'mock-model', apiMode: 'chat-completions' }],
    }]);

    mockWorkspaceService.getWorkspacesAsList = vi.fn().mockResolvedValue([testWorkspace()]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function* mockChunk(content: string): AsyncGenerator<PortableLlmStreamPart> {
    yield { type: 'text-delta' as const, id: 'r-' + Math.random().toString(36).slice(2, 8), text: content };
    yield { type: 'finish' as const, finishReason: 'stop' };
  }

  async function* mockToolCall(
    toolName: string,
    input: Record<string, PortableLlmJsonValue>,
    toolCallId = `call-${nanoid()}`,
  ): AsyncGenerator<PortableLlmStreamPart> {
    yield { type: 'tool-call' as const, toolCallId, toolName, input };
    yield { type: 'finish' as const, finishReason: 'tool-calls' };
  }

  async function executeMessage(text: string) {
    const requestId = `all-tools:request:${nanoid()}`;
    const turnId = `all-tools:turn:${nanoid()}`;
    return agentInstanceService.executeLocalAgentMessage({
      target: { kind: 'local' },
      provenance: {
        conversationId: testAgentInstance.id,
        definitionId: testAgentInstance.agentDefId,
        requestId,
        turnId,
      },
      message: text,
    });
  }

  async function getPersistedMessages() {
    const page = await agentInstanceService.getAgentMessagePage(testAgentInstance.id, {
      limit: 80,
      maxBytes: 4 * 1024 * 1024,
      direction: 'forward',
    });
    if (page.reset) throw new Error('unexpected conversation page reset');
    return page.items;
  }

  it.each([
    { mode: 'native', host: true },
    { mode: 'script', host: true },
    { mode: 'native', host: false },
    { mode: 'script', host: false },
  ])('offers and executes only the discovered MCP name ($mode, host: $host)', async ({ mode, host }) => {
    const preferences = container.get<IPreferenceService>(serviceIdentifier.Preference);
    const settings = { ...preferences.getPreferences(), mcpServerEnabled: true, mcpServerPort: 28285, mcpServerRequireToken: false };
    const get = vi.spyOn(preferences, 'get').mockImplementation(async key => settings[key]);
    const name = host ? 'tidgi-ui-snapshot' : 'mcp-server-ui-snapshot';
    const wrongName = host ? 'mcp-server-ui-snapshot' : 'tidgi-ui-snapshot';
    const definitions = container.get<IAgentDefinitionService>(serviceIdentifier.AgentDefinition);
    const definition = await definitions.getAgentDef(testAgentInstance.agentDefId);
    if (!definition) throw new Error('Missing test definition');
    vi.mocked(definitions.getAgentDef).mockResolvedValue({
      ...definition,
      toolPolicy: {
        allowedTools: ['mcpClient'],
        disabledTools: mode === 'native' ? ['run-tool-script'] : [],
        options: { mcpClient: host ? { useHostServer: true } : { command: 'test-mcp' } },
      },
    });
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    const list = vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({ tools: [{ name: 'ui-snapshot', inputSchema: { type: 'object' } }] });
    const call = vi.spyOn(Client.prototype, 'callTool').mockResolvedValue({ content: [{ type: 'text', text: 'Snapshot result' }] });
    const runtime = await agentInstanceService.getDurableAgentRuntime();
    const id = testAgentInstance.id;
    const catalog = async () => {
      const { prepared } = await runtime.preparePromptPreview({ conversationId: id, signal: new AbortController().signal });
      return prepared.executionTools.map(tool => tool.name).filter(tool => tool === 'mcpClient' || tool.startsWith('mcp-server-') || tool.startsWith('tidgi-'));
    };
    try {
      await agentInstanceService.updateAgent(id, { toolPolicy: { disabledTools: ['mcpClient'] } });
      expect(await runtime.getConversationToolGroups(id)).toContain('mcpClient');
      expect(await catalog()).toEqual([]);
      expect(list).not.toHaveBeenCalled();
      const disabled = mode === 'native' ? 'mcp-server-ui-snapshot' : 'mcp-ui_snapshot';
      await agentInstanceService.updateAgent(id, { toolPolicy: { disabledTools: [disabled] } });
      expect(await catalog()).toEqual([]);
      expect(list).toHaveBeenCalledOnce();
      await agentInstanceService.updateAgent(id, { toolPolicy: { disabledTools: [] } });
      expect(await catalog()).toEqual([name]);

      const source = `export default async function({ tools }) {
        const { items: hits } = await tools.search('${host ? '太记快照' : 'MCP'}');
        const { items: unrelated } = await tools.search('${host ? 'MCP' : '太记快照'}');
        const target = hits.find(hit => hit.name === '${name}');
        if (!target || unrelated.some(hit => hit.name === target.name)) throw Error('Wrong discovery category');
        return tools.call(target.name, { workspaceId: 'main-window' });
      }`;
      const generate = vi.fn<IExternalAPIService['generatePortableLlm']>();
      if (mode === 'native') {
        // Native models can emit names outside the advertised catalog.
        generate.mockReturnValueOnce(mockToolCall(wrongName, {}))
          .mockReturnValueOnce(mockToolCall(host ? 'tidgi-ui-click' : 'mcp-server-ui-click', {}));
      }
      generate
        .mockReturnValueOnce(mode === 'script' ? mockToolCall('run-tool-script', { source }) : mockToolCall(name, { workspaceId: 'main-window' }))
        .mockReturnValueOnce(mockChunk('Done'));
      mockExternalAPIService.generatePortableLlm = generate;
      await executeMessage('Take a snapshot');
      const names = generate.mock.calls[0][0].tools?.map(tool => tool.name);
      expect(names).not.toContain('mcpClient');
      expect(names).not.toContain(wrongName);
      expect(names).toContain(mode === 'script' ? 'run-tool-script' : name);
      expect(call).toHaveBeenCalledOnce();
      expect(call.mock.calls[0][0]).toMatchObject({ name: 'ui-snapshot', arguments: { workspaceId: 'main-window' } });
      expect(JSON.stringify(generate.mock.calls.at(-1)?.[0].messages)).toContain('Snapshot result');
    } finally {
      get.mockRestore();
      await cleanupMCPClient(id);
    }
  });

  it('omits the unconfigured MCP proxy from discovery and rejects a direct call even when the group is selected', async () => {
    const definitions = container.get<IAgentDefinitionService>(serviceIdentifier.AgentDefinition);
    const definition = await definitions.getAgentDef(testAgentInstance.agentDefId);
    if (!definition) throw new Error('Missing test definition');
    vi.mocked(definitions.getAgentDef).mockResolvedValue({ ...definition, toolPolicy: { allowedTools: ['mcpClient'] } });
    const runtime = await agentInstanceService.getDurableAgentRuntime();
    const { prepared } = await runtime.preparePromptPreview({ conversationId: testAgentInstance.id, signal: new AbortController().signal });
    expect(prepared.executionTools.map(tool => tool.name)).not.toContain('mcpClient');
    expect(prepared.acceptsCall('mcpClient')).toBe(false);

    const generatePortableLlm = vi.fn<IExternalAPIService['generatePortableLlm']>()
      .mockReturnValueOnce(mockToolCall('mcpClient', {
        nodeId: 'unavailable-test-peer',
        serverName: 'test-server',
        toolName: 'test-tool',
        args: {},
      }, 'call-registry-mcp'))
      .mockReturnValueOnce(mockChunk('MCP 远程代理不可用。'));
    mockExternalAPIService.generatePortableLlm = generatePortableLlm;

    await executeMessage('调用 MCP 工具');

    const persisted = await getPersistedMessages();
    expect(persisted.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    const result = persisted.find(message => message.role === 'tool');
    if (!result) throw new Error('Missing persisted MCP tool result');
    const fullResult = await agentInstanceService.getAgentMessage(result.messageId);
    expect(fullResult?.content).toBe('Tool is not available for this turn: mcpClient');
    expect(generatePortableLlm).toHaveBeenCalledTimes(2);
    expect(generatePortableLlm.mock.calls[0][0].tools?.map(tool => tool.name)).not.toContain('mcpClient');
    expect(generatePortableLlm.mock.calls[1][0].messages).toContainEqual({
      role: 'tool',
      content: [expect.objectContaining({
        type: 'tool-result',
        toolCallId: 'call-registry-mcp',
        toolName: 'mcpClient',
        output: expect.objectContaining({ type: 'error-text' }),
      })],
    });
    expect(persisted.at(-1)?.content).toBe('MCP 远程代理不可用。');
  });

  // ── tiddler-search ─────────────────────────────────────────

  it.each([testWorkspace().id, 'calendar-child'])('tiddler-search: scopes results to requested workspace %s', async workspaceId => {
    const mainWorkspace = testWorkspace();
    const calendarWorkspace = {
      ...mainWorkspace,
      id: 'calendar-child',
      name: 'Calendar',
      isSubWiki: true,
      mainWikiID: mainWorkspace.id,
      wikiFolderLocation: path.join(mainWorkspace.wikiFolderLocation, 'calendar'),
      tagNames: ['Calendar'],
    };
    mockWorkspaceService.getWorkspacesAsList = vi.fn().mockResolvedValue([mainWorkspace, calendarWorkspace]);
    mockExternalAPIService.generatePortableLlm = vi.fn()
      .mockReturnValueOnce(mockToolCall('tiddler-search', {
        workspaceId,
        mode: 'filter',
        filter: '[tag[test]]',
        limit: 10,
      }))
      .mockReturnValueOnce(mockChunk('搜索完成：找到了 2 条笔记。'));

    mockWikiService.wikiOperationInServer = vi.fn()
      .mockResolvedValueOnce(['TestNote1', 'TestNote2'])
      .mockResolvedValueOnce([
        { title: 'TestNote1', text: 'First note body' },
        { title: 'TestNote2', text: 'Second note body' },
        { title: 'SiblingNote', text: 'Not in the filtered set' },
      ]);

    await executeMessage('搜索 wiki 中 tag 为 test 的笔记');

    const filter = expect.stringContaining(encodeURIComponent('[tag[test]]'));
    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledTimes(2);
    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledWith(
      WikiChannel.runFilter,
      mainWorkspace.id,
      workspaceId === calendarWorkspace.id
        ? [filter, { wikiFolderLocation: calendarWorkspace.wikiFolderLocation, excludedWikiFolderLocations: [] }]
        : [filter],
      expect.any(AbortSignal),
    );
    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledWith(
      WikiChannel.getTiddlersAsJson,
      mainWorkspace.id,
      ['[[TestNote1]decodeuricomponent[]] [[TestNote2]decodeuricomponent[]]'],
      expect.any(AbortSignal),
    );

    const persisted = await getPersistedMessages();
    const toolMessage = persisted.find(message => message.role === 'tool');
    if (!toolMessage) throw new Error('Missing persisted tiddler-search result');
    const fullResult = await agentInstanceService.getAgentMessage(toolMessage.messageId);
    expect(fullResult?.content).toContain('First note body');
    expect(fullResult?.content).toContain('Second note body');
    expect(fullResult?.content).not.toContain('SiblingNote');
    const assistant = persisted.filter(m => m.role === 'assistant');
    expect(assistant[assistant.length - 1].content).toBe('搜索完成：找到了 2 条笔记。');
  }, 30000);

  it('tiddler-search: reports filter parse errors instead of treating them as notes', async () => {
    mockExternalAPIService.generatePortableLlm = vi.fn()
      .mockReturnValueOnce(
        mockToolCall('tiddler-search', {
          workspaceId: testWorkspace().id,
          mode: 'filter',
          filter: '[title=Broken]',
        }),
      )
      .mockReturnValueOnce(mockChunk('搜索条件无效，尚未完成验证。'));

    mockWikiService.wikiOperationInServer = vi.fn()
      .mockResolvedValueOnce(['筛选器错误: Missing [ in filter expression']);
    await executeMessage('精确查找 Broken');
    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledTimes(1);

    const toolMessage = (await getPersistedMessages())
      .find(message => message.role === 'tool');
    if (!toolMessage) throw new Error('Missing persisted tiddler-search result');
    const fullResult = await agentInstanceService.getAgentMessage(toolMessage.messageId);
    expect(fullResult?.content).toContain('Invalid TiddlyWiki filter');
    expect(fullResult?.content).toContain('[title[Exact Title]]');
  }, 30000);

  // ── tiddler-put / tiddler-read / tiddler-patch / tiddler-delete ──

  it('tiddler-put: agent writes the complete tiddler with structured tags and fields', async () => {
    const testTitle = `AI-Test-${Date.now()}`;
    const testText = '这是 AI 创建的测试笔记';
    const tags = ['AI notes'];
    const fields = { caption: 'New note', type: 'text/plain' };

    mockExternalAPIService.generatePortableLlm = vi.fn()
      .mockReturnValueOnce(
        mockToolCall('tiddler-put', {
          workspaceId: testWorkspace().id,
          title: testTitle,
          text: testText,
          tags,
          fields,
        }),
      )
      .mockReturnValueOnce(mockChunk('已创建笔记。'));

    mockWikiService.wikiOperationInServer = vi.fn().mockResolvedValue(undefined);

    await executeMessage(`在 wiki 中创建笔记 ${testTitle}`);

    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledWith(
      WikiChannel.addTiddler,
      testWorkspace().id,
      [testTitle, testText, JSON.stringify({ ...fields, tags }), JSON.stringify({ withDate: true })],
      expect.any(AbortSignal),
    );

    const assistant = (await getPersistedMessages()).filter(m => m.role === 'assistant');
    expect(assistant[assistant.length - 1].content).toBe('已创建笔记。');
  }, 30000);

  it('tiddler-read and tiddler-patch: agent reads an exact title and replaces only the requested text', async () => {
    const testTitle = `AI-Edit-${Date.now()}`;
    const note = { workspaceId: testWorkspace().id, title: testTitle };
    const text = '正文：更新前内容';
    const generate = vi.fn<IExternalAPIService['generatePortableLlm']>()
      .mockReturnValueOnce(mockToolCall('tiddler-read', note))
      .mockReturnValueOnce(mockToolCall('tiddler-patch', { ...note, oldString: '更新前', newString: '更新后' }))
      .mockReturnValueOnce(mockChunk('已更新。'));
    mockExternalAPIService.generatePortableLlm = generate;
    mockWikiService.wikiOperationInServer = vi.fn()
      .mockResolvedValueOnce([{ title: testTitle, text }])
      .mockResolvedValueOnce(text)
      .mockResolvedValueOnce(undefined);

    await executeMessage(`更新笔记 ${testTitle}`);

    expect(JSON.stringify(generate.mock.calls[1][0].messages)).toContain(text);
    expect(mockWikiService.wikiOperationInServer).toHaveBeenNthCalledWith(
      1,
      WikiChannel.getTiddlersAsJson,
      note.workspaceId,
      [`[[${testTitle}]decodeuricomponent[]]`],
      expect.any(AbortSignal),
    );
    expect(mockWikiService.wikiOperationInServer).toHaveBeenNthCalledWith(
      3,
      WikiChannel.setTiddlerText,
      note.workspaceId,
      [testTitle, '正文：更新后内容'],
      expect.any(AbortSignal),
    );
  }, 30000);

  it('tiddler-delete: agent deletes a tiddler by exact title', async () => {
    const testTitle = `AI-Delete-${Date.now()}`;

    mockExternalAPIService.generatePortableLlm = vi.fn()
      .mockReturnValueOnce(mockToolCall('tiddler-delete', {
        workspaceId: testWorkspace().id,
        title: testTitle,
      }))
      .mockReturnValueOnce(mockChunk('已删除。'));

    mockWikiService.wikiOperationInServer = vi.fn().mockResolvedValue(undefined);

    await executeMessage(`删除笔记 ${testTitle}`);

    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledWith(
      WikiChannel.deleteTiddler,
      testWorkspace().id,
      [testTitle],
      expect.any(AbortSignal),
    );
  }, 30000);

  // ── ask-question ───────────────────────────────────────────

  it('askQuestion: agent yields to human for input', async () => {
    mockExternalAPIService.generatePortableLlm = vi.fn()
      .mockReturnValueOnce(mockToolCall('ask-question', {
        question: 'Which workspace?',
        inputType: 'single-select',
        options: [{ label: 'wiki' }],
      }));

    await executeMessage('帮我搜笔记');

    const agent = await agentInstanceService.getAgentMetadata(testAgentInstance.id);
    if (!agent) throw new Error('Expected the created agent runtime metadata');
    expect(agent.status.state).toBe('input-required');
  }, 30000);

  it('sends the first turn as context in the second model request', async () => {
    mockExternalAPIService.generatePortableLlm = vi.fn()
      .mockReturnValueOnce(mockChunk('Paris is the capital.'))
      .mockReturnValueOnce(mockChunk('You asked about France.'));

    await executeMessage('What is the capital of France?');
    await executeMessage('Which country did I ask about?');

    expect(mockExternalAPIService.generatePortableLlm).toHaveBeenCalledTimes(2);
    const secondRequest = vi.mocked(mockExternalAPIService.generatePortableLlm).mock.calls[1]?.[0];
    expect(secondRequest?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: 'What is the capital of France?' }),
      expect.objectContaining({ role: 'assistant', content: 'Paris is the capital.' }),
      expect.objectContaining({ role: 'user', content: 'Which country did I ask about?' }),
    ]));

    const history = secondRequest?.messages.filter(message =>
      typeof message.content === 'string' && [
        'What is the capital of France?',
        'Paris is the capital.',
        'Which country did I ask about?',
      ].includes(message.content)
    );
    expect(history?.map(message => message.content)).toEqual([
      'What is the capital of France?',
      'Paris is the capital.',
      'Which country did I ask about?',
    ]);
  }, 30000);
});
