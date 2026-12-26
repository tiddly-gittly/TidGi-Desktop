/**
 * Integration test: every agent tool exercised with mocked AI + real tool execution.
 * Verifies filesystem side effects for wikiOperation.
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
      toolPolicy: { allowedTools: ['workspacesList', 'wikiSearch', 'wikiOperation', 'ask-question', 'webFetch'] },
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

  it.each(['native', 'script'])('offers and executes discovered MCP tools without offering the group ID (%s)', async mode => {
    const definitions = container.get<IAgentDefinitionService>(serviceIdentifier.AgentDefinition);
    const definition = await definitions.getAgentDef(testAgentInstance.agentDefId);
    if (!definition) throw new Error('Missing test definition');
    vi.mocked(definitions.getAgentDef).mockResolvedValue({
      ...definition,
      toolPolicy: {
        allowedTools: ['mcpClient'],
        disabledTools: mode === 'native' ? ['runToolScript'] : [],
        options: { mcpClient: { useHostServer: false, command: 'test-mcp' } },
      },
    });
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    const list = vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({ tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] });
    const call = vi.spyOn(Client.prototype, 'callTool').mockResolvedValue({ content: [{ type: 'text', text: 'Found note' }] });
    const runtime = await agentInstanceService.getDurableAgentRuntime();
    const id = testAgentInstance.id;
    const catalog = async () => {
      const { prepared } = await runtime.preparePromptPreview({ conversationId: id, signal: new AbortController().signal });
      return prepared.executionTools.map(tool => tool.name).filter(name => name === 'mcpClient' || name.startsWith('mcp-'));
    };
    try {
      await agentInstanceService.updateAgent(id, { toolPolicy: { disabledTools: ['mcpClient'] } });
      expect(await runtime.getConversationToolGroups(id)).toContain('mcpClient');
      expect(await catalog()).toEqual([]);
      expect(list).not.toHaveBeenCalled();
      await agentInstanceService.updateAgent(id, { toolPolicy: { disabledTools: [] } });
      const available = await catalog();

      const source = `export default async function({ tools }) { return await tools.call('mcp-lookup', { topic: 'notes' }); }`;
      const generate = vi.fn<IExternalAPIService['generatePortableLlm']>()
        .mockReturnValueOnce(mode === 'script' ? mockToolCall('runToolScript', { source }) : mockToolCall('mcp-lookup', { topic: 'notes' }))
        .mockReturnValueOnce(mockChunk('Done'));
      mockExternalAPIService.generatePortableLlm = generate;
      await executeMessage('Look up notes');
      const names = generate.mock.calls[0][0].tools?.map(tool => tool.name);
      expect(names).not.toContain('mcpClient');
      expect(names).toContain(mode === 'script' ? 'runToolScript' : 'mcp-lookup');
      expect(call).toHaveBeenCalledOnce();
      expect(call.mock.calls[0][0]).toMatchObject({ name: 'lookup', arguments: { topic: 'notes' } });
      expect(JSON.stringify(generate.mock.calls[1][0].messages)).toContain('Found note');
      expect(available).toEqual(['mcp-lookup']);
    } finally {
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

  // ── wiki-search ────────────────────────────────────────────

  it.each(['wiki', 'Calendar'])('wiki-search: scopes results to requested workspace %s', async (workspaceName) => {
    const mainWorkspace = testWorkspace();
    const calendarWorkspace = { ...mainWorkspace, id: 'calendar-child', name: 'Calendar', isSubWiki: true, mainWikiID: mainWorkspace.id, tagNames: ['Calendar'] };
    mockWorkspaceService.getWorkspacesAsList = vi.fn().mockResolvedValue([mainWorkspace, calendarWorkspace]);
    mockExternalAPIService.generatePortableLlm = vi.fn()
      .mockReturnValueOnce(mockToolCall('wiki-search', {
        workspaceName,
        searchType: 'filter',
        filter: '[tag[test]]',
        limit: 10,
      }))
      .mockReturnValueOnce(mockChunk('搜索完成：找到了 2 条笔记。'));

    mockWikiService.wikiOperationInServer = vi.fn()
      .mockResolvedValueOnce(['TestNote1', 'TestNote2'])
      .mockResolvedValueOnce('First note body')
      .mockResolvedValueOnce('Second note body');

    mockWorkspaceService.exists = vi.fn().mockResolvedValue(true);

    await executeMessage('搜索 wiki 中 tag 为 test 的笔记');

    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledWith(
      WikiChannel.runFilter,
      mainWorkspace.id,
      workspaceName === 'Calendar'
        ? ['[tag[test]]', { wikiFolderLocation: calendarWorkspace.wikiFolderLocation, excludedWikiFolderLocations: [] }]
        : ['[tag[test]]'],
      expect.any(AbortSignal),
    );
    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledWith(
      WikiChannel.getTiddlerText,
      mainWorkspace.id,
      ['TestNote1'],
      expect.any(AbortSignal),
    );
    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledWith(
      WikiChannel.getTiddlerText,
      mainWorkspace.id,
      ['TestNote2'],
      expect.any(AbortSignal),
    );

    expect(mockWikiService.wikiOperationInServer).not.toHaveBeenCalledWith(
      WikiChannel.getTiddlerText,
      expect.any(String),
      ['SiblingNote'],
      expect.any(AbortSignal),
    );
    const persisted = await getPersistedMessages();
    expect(persisted.find(message => message.role === 'tool')?.content).not.toContain('SiblingNote');
    const assistant = (await getPersistedMessages()).filter(m => m.role === 'assistant');
    expect(assistant[assistant.length - 1].content).toBe('搜索完成：找到了 2 条笔记。');
  }, 30000);

  it('wiki-search: reports filter parse errors instead of treating them as notes', async () => {
    mockExternalAPIService.generatePortableLlm = vi.fn()
      .mockReturnValueOnce(
        mockToolCall('wiki-search', {
          workspaceName: 'wiki',
          searchType: 'filter',
          filter: '[title=Broken]',
        }),
      )
      .mockReturnValueOnce(mockChunk('搜索条件无效，尚未完成验证。'));

    mockWikiService.wikiOperationInServer = vi.fn()
      .mockResolvedValueOnce(['筛选器错误: Missing [ in filter expression']);
    mockWorkspaceService.exists = vi.fn().mockResolvedValue(true);

    await executeMessage('精确查找 Broken');

    const toolMessage = (await getPersistedMessages())
      .find(message => message.role === 'tool');
    if (!toolMessage) throw new Error('Missing persisted wiki-search result');
    const fullResult = await agentInstanceService.getAgentMessage(toolMessage.messageId);
    expect(fullResult?.content).toContain('Invalid TiddlyWiki filter');
    expect(fullResult?.content).toContain('[title[Exact Title]]');
  }, 30000);

  // ── wiki-operation add ─────────────────────────────────────

  it('wiki-operation: agent adds a tiddler (mock verified)', async () => {
    const testTitle = `AI-Test-${Date.now()}`;
    const testText = '这是 AI 创建的测试笔记';

    mockExternalAPIService.generatePortableLlm = vi.fn()
      .mockReturnValueOnce(
        mockToolCall('wiki-operation', {
          workspaceName: 'wiki',
          operation: 'wiki-add-tiddler',
          title: testTitle,
          text: testText,
        }),
      )
      .mockReturnValueOnce(mockChunk('已创建笔记。'));

    mockWikiService.wikiOperationInServer = vi.fn().mockResolvedValue(undefined);
    mockWorkspaceService.exists = vi.fn().mockResolvedValue(true);

    await executeMessage(`在 wiki 中创建笔记 ${testTitle}`);

    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledWith(
      WikiChannel.addTiddler,
      'CJXwbR91GJmElyURHiGA1',
      [testTitle, testText, '{}', JSON.stringify({ withDate: true })],
      expect.any(AbortSignal),
    );

    const assistant = (await getPersistedMessages()).filter(m => m.role === 'assistant');
    expect(assistant[assistant.length - 1].content).toBe('已创建笔记。');
  }, 30000);

  // ── wiki-operation set ─────────────────────────────────────

  it('wiki-operation: agent edits tiddler (mock verified)', async () => {
    const testTitle = `AI-Edit-${Date.now()}`;
    const updatedText = '更新后内容';

    mockExternalAPIService.generatePortableLlm = vi.fn()
      .mockReturnValueOnce(
        mockToolCall('wiki-operation', {
          workspaceName: 'wiki',
          operation: 'wiki-set-tiddler-text',
          title: testTitle,
          text: updatedText,
        }),
      )
      .mockReturnValueOnce(mockChunk('已更新。'));

    mockWikiService.wikiOperationInServer = vi.fn().mockResolvedValue(undefined);
    mockWorkspaceService.exists = vi.fn().mockResolvedValue(true);

    await executeMessage(`更新笔记 ${testTitle}`);

    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledWith(
      WikiChannel.setTiddlerText,
      'CJXwbR91GJmElyURHiGA1',
      [testTitle, updatedText],
      expect.any(AbortSignal),
    );
  }, 30000);

  it('wiki-operation: agent deletes tiddler (mock verified)', async () => {
    const testTitle = `AI-Delete-${Date.now()}`;

    mockExternalAPIService.generatePortableLlm = vi.fn()
      .mockReturnValueOnce(mockToolCall('wiki-operation', {
        workspaceName: 'wiki',
        operation: 'wiki-delete-tiddler',
        title: testTitle,
      }))
      .mockReturnValueOnce(mockChunk('已删除。'));

    mockWikiService.wikiOperationInServer = vi.fn().mockResolvedValue(undefined);
    mockWorkspaceService.exists = vi.fn().mockResolvedValue(true);

    await executeMessage(`删除笔记 ${testTitle}`);

    expect(mockWikiService.wikiOperationInServer).toHaveBeenCalledWith(
      WikiChannel.deleteTiddler,
      'CJXwbR91GJmElyURHiGA1',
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
