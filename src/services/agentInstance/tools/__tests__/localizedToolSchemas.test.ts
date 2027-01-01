import { createWikiToolSchemas } from '@memeloop/tiddlywiki';
import { Client } from '@modelcontextprotocol/sdk/client';
import { i18n } from '@services/libs/i18n';
import { createInstance } from 'i18next';
import { promptConcatStream, ToolApprovalBroker, type ToolApprovalRequest, type ToolHandlerContext, type ToolSchema } from 'memeloop';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import english from '../../../../../localization/locales/en/agent.json';
import french from '../../../../../localization/locales/fr/agent.json';
import japanese from '../../../../../localization/locales/ja/agent.json';
import russian from '../../../../../localization/locales/ru/agent.json';
import chinese from '../../../../../localization/locales/zh-Hans/agent.json';
import traditionalChinese from '../../../../../localization/locales/zh-Hant/agent.json';
import { bindDesktopTools, MemeLoopDesktopToolRegistry } from '../../runtime/toolRegistry';
import { askQuestionDefinition } from '../askQuestion';
import { desktopBuiltinToolDefinitions } from '../builtinToolDefinitions';
import { defineDesktopTool } from '../defineToolDefinition';
import { cleanupMCPClient, mcpDefinition } from '../modelContextProtocol';
import { createNativeModelToolDefinitions } from '../nativeModelTools';
import { wikiSearchDefinition } from '../wikiSearch';
import { zxScriptDefinition } from '../zxScript';

const translations = createInstance();
const sharedWikiNames = Object.keys(createWikiToolSchemas()).sort();
const wikiLocales = { en: english, fr: french, ja: japanese, ru: russian, 'zh-Hans': chinese, 'zh-Hant': traditionalChinese };
type RegisterModelTool = ToolHandlerContext<ToolSchema>['registerModelTool'];

beforeAll(async () => {
  await translations.init({
    lng: 'en',
    defaultNS: 'agent',
    resources: Object.fromEntries(Object.entries(wikiLocales).map(([language, agent]) => [language, { agent }])),
    interpolation: { escapeValue: false },
  });
  vi.spyOn(i18n, 't').mockImplementation(translations.t.bind(translations));
});

describe('Desktop tool request localization', () => {
  it.each(['en', 'zh-Hans'])('registers each static model name once with readable metadata (%s)', async language => {
    await translations.changeLanguage(language);
    for (const definition of desktopBuiltinToolDefinitions) {
      if (!definition.llmToolSchemas || definition === zxScriptDefinition) continue;
      const registerModelTool = vi.fn<RegisterModelTool>();
      await definition.onProcessPrompts?.({ registerModelTool } as never);
      expect(registerModelTool.mock.calls.map(([tool]) => tool.name), definition.toolId).toEqual(Object.keys(definition.llmToolSchemas));
      expect(JSON.stringify(registerModelTool.mock.calls), definition.toolId).not.toMatch(/\bSchema\.[A-Za-z]/u);
    }
  });

  it('translates model schemas at request time, including after a language change', async () => {
    for (const [language, resources] of [...Object.entries(wikiLocales), ['en', english] as const]) {
      await translations.changeLanguage(language);
      const registerModelTool = vi.fn<RegisterModelTool>();
      await wikiSearchDefinition.onProcessPrompts?.({ registerModelTool } as never);
      const nativeSchema = registerModelTool.mock.calls.find(([tool]) => tool.name === 'tiddler-search')?.[0].inputSchema;
      const { Parameters } = resources.Schema.WikiSearch.Tool;
      expect(nativeSchema).toMatchObject({
        description: resources.Schema.WikiSearch.Tool.Description,
        properties: {
          workspaceId: { title: Parameters.workspaceId.Title, description: Parameters.workspaceId.Description },
          mode: { title: Parameters.mode.Title, description: Parameters.mode.Description, enum: ['keyword', 'filter', 'vector'], default: 'keyword' },
          query: { title: Parameters.query.Title, description: Parameters.query.Description },
          filter: { title: Parameters.filter.Title, description: Parameters.filter.Description },
        },
        oneOf: ['keyword', 'filter', 'vector'].map(mode => ({
          properties: { mode: { const: mode }, workspaceId: { description: Parameters.workspaceId.Description } },
        })),
      });
      expect(JSON.stringify(nativeSchema)).not.toMatch(/Schema\.WikiSearch\.|workspaceName|searchType/u);
    }
    const schema = wikiSearchDefinition.llmToolSchemas!['tiddler-search'];
    expect(schema.toJSONSchema().description).toBe('Schema.WikiSearch.Tool.Description');
    expect(schema.parse({ query: '早餐' })).toEqual({ query: '早餐' });
    expect(() => schema.parse({ mode: 'filter', query: '早餐' })).toThrow();
  });

  it.each(Object.entries(wikiLocales))('localizes the shared Wiki catalog without changing field types (%s)', async (language, resources) => {
    await translations.changeLanguage(language);
    const registerModelTool = vi.fn<RegisterModelTool>();
    for (const definition of desktopBuiltinToolDefinitions) {
      if (Object.keys(definition.llmToolSchemas ?? {}).some(name => sharedWikiNames.includes(name))) {
        await definition.onProcessPrompts?.({ registerModelTool } as never);
      }
    }
    const catalog = Object.fromEntries(registerModelTool.mock.calls.map(([tool]) => [tool.name, tool.inputSchema]));
    const { WikiTools, WorkspacesList } = resources.Schema;
    expect(Object.keys(catalog).sort()).toEqual(sharedWikiNames);
    expect(JSON.stringify(catalog)).not.toMatch(/\bSchema\.|workspaceName|searchType/u);
    expect(catalog['wiki-list']).toMatchObject({ description: WorkspacesList.Description });
    expect(WorkspacesList.Description).toContain('{workspaces: [{workspaceId, title}]}');
    expect(catalog['tiddler-list']).toMatchObject({
      description: WikiTools.List,
      properties: { fields: { type: 'array', description: WikiTools.Parameters.fields.Description } },
    });
    expect(catalog['tiddler-put']).toMatchObject({
      description: WikiTools.Put,
      properties: { fields: { type: 'object', description: WikiTools.Parameters.writeFields.Description } },
    });
  });

  it('preserves names, enum values, examples, defaults and validation while translating nested metadata', async () => {
    await translations.changeLanguage('zh-Hans');
    const key = 'Schema.WikiSearch.Tool.Description';
    const schema = z.object({
      title: z.literal(key).default(key).meta({ description: key }),
      nested: z.array(z.object({ value: z.string().meta({ title: key }) })).meta({
        examples: [{ title: key, description: key }],
      }),
      union: z.union([z.string().meta({ description: key }), z.number()]),
    }).meta({ title: 'unchanged-tool-name', description: key });
    const inputSchema = createNativeModelToolDefinitions({ 'unchanged-tool-name': schema })[0].inputSchema;
    expect(inputSchema).toMatchObject({
      title: 'unchanged-tool-name',
      description: chinese.Schema.WikiSearch.Tool.Description,
      required: ['nested', 'union'],
      properties: {
        title: { const: key, default: key, description: chinese.Schema.WikiSearch.Tool.Description },
        nested: {
          examples: [{ title: key, description: key }],
          items: { properties: { value: { title: chinese.Schema.WikiSearch.Tool.Description } } },
        },
        union: { anyOf: [{ type: 'string', description: chinese.Schema.WikiSearch.Tool.Description }, { type: 'number' }] },
      },
    });
    expect(schema.parse({ nested: [], union: 4 })).toEqual({ title: key, nested: [], union: 4 });
    expect(() => schema.parse({ title: 'different', nested: [], union: 4 })).toThrow();
  });

  it('leaves dynamic discovery in control even when it exposes no tools', async () => {
    const definition = defineDesktopTool({
      toolId: 'explicit',
      displayName: 'explicit',
      description: '',
      configSchema: z.object({ enabled: z.boolean() }),
      llmToolSchemas: { restricted: z.object({ name: z.string() }) },
      onProcessPrompts({ config, registerModelTool }) {
        if (!config.enabled) return;
        const [tool] = createNativeModelToolDefinitions({ restricted: z.object({ name: z.literal('permitted') }) });
        registerModelTool(tool, { scriptCallable: true });
      },
    });
    const registerModelTool = vi.fn<RegisterModelTool>();
    await definition.onProcessPrompts?.({ registerModelTool, config: { enabled: false } } as never);
    expect(registerModelTool).not.toHaveBeenCalled();
    await definition.onProcessPrompts?.({ registerModelTool, config: { enabled: true } } as never);
    expect(registerModelTool.mock.calls).toMatchObject([[
      { name: 'restricted', inputSchema: { properties: { name: { const: 'permitted' } } } },
      { scriptCallable: true },
    ]]);
  });

  it.each(['native', 'script'])('registers only selected and enabled calls without changing the prompt (%s)', async toolDisclosure => {
    const tools = new MemeLoopDesktopToolRegistry();
    try {
      const prompts = [{ id: 'system', text: 'Keep this prompt unchanged.' }];
      const toolPolicy = bindDesktopTools({
        allowedTools: ['wikiSearch', 'git', 'wikiOperation'],
        disabledTools: ['wiki-reindex', 'git'],
        options: { wikiSearch: { sourceType: 'wiki' }, editTiddler: {} },
      });
      const context = { tools, workflowCapabilities: { toolDisclosure } };
      const [state] = await Array.fromAsync(promptConcatStream({ contributions: { prompts }, toolPolicy }, [], context as never));
      expect(state.processedPrompts).toEqual(prompts);
      expect(state.modelTools).toMatchObject([
        {
          name: 'tiddler-search',
          inputSchema: {
            required: [],
            properties: { workspaceId: { type: 'string' }, mode: { default: 'keyword' } },
            oneOf: [{ required: ['query'] }, { required: ['mode', 'filter'] }, { required: ['mode', 'query'] }],
          },
        },
        { name: 'tiddler-read', inputSchema: { required: ['title'] } },
        {
          name: 'tiddler-put',
          inputSchema: {
            required: ['title', 'text'],
            properties: { tags: { type: 'array' }, fields: { type: 'object', additionalProperties: { type: 'string' } } },
          },
        },
        { name: 'tiddler-delete', inputSchema: { required: ['title'] } },
      ]);
    } finally {
      tools.dispose();
    }
  });

  it.each(
    [
      ['ask-question', askQuestionDefinition, { question: 'Which workspace?' }],
      ['mcp-server-lookup', mcpDefinition, { topic: 'example' }],
    ] as const,
  )('enforces per-call approval outside the static executor: %s', async (toolId, definition, parameters) => {
    const toolApprovals = new ToolApprovalBroker({ runtimeId: 'runtime' });
    const addToolResult = vi.fn();
    const yieldToHuman = vi.fn();
    const yieldToSelf = vi.fn();
    const workflowContext = { runtimeId: 'runtime', agent: { id: 'chat', agentDefId: 'custom' }, toolApprovals };
    const config = definition === mcpDefinition ? { command: 'test-mcp', toolResultDuration: 1 } : {};
    const listTools = definition === mcpDefinition
      ? vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({ tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] })
      : undefined;
    try {
      if (definition === mcpDefinition) {
        await definition.onProcessPrompts?.({ config, workflowContext, registerModelTool: vi.fn() } as never);
      }
      const review = vi.fn((request: ToolApprovalRequest) => {
        toolApprovals.resolveApproval({ ...request, decision: 'deny' });
      });
      toolApprovals.onApprovalRequest(review);
      await definition.onResponseComplete?.({
        toolCall: { found: true, toolId, parameters },
        toolConfig: { approval: { mode: 'confirm' } },
        config,
        requestId: 'run',
        workflowContext,
        addToolResult,
        yieldToHuman,
        yieldToSelf,
      } as never);
      expect(review).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolName: toolId, parameters: expect.objectContaining(parameters) }));
      expect(addToolResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolName: toolId, isError: true, result: 'Tool execution denied.' }));
      expect(yieldToHuman).not.toHaveBeenCalled();
      expect(yieldToSelf).toHaveBeenCalledOnce();
    } finally {
      if (definition === mcpDefinition) await cleanupMCPClient(workflowContext.agent.id);
      listTools?.mockRestore();
      toolApprovals.dispose();
    }
  });
});
