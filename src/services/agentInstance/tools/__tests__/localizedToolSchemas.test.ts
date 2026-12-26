import { i18n } from '@services/libs/i18n';
import { createInstance } from 'i18next';
import { promptConcatStream, ToolApprovalBroker, type ToolApprovalRequest, type ToolHandlerContext, type ToolSchema } from 'memeloop';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import english from '../../../../../localization/locales/en/agent.json';
import chinese from '../../../../../localization/locales/zh-Hans/agent.json';
import { bindDesktopTools, MemeLoopDesktopToolRegistry } from '../../runtime/toolRegistry';
import { askQuestionDefinition } from '../askQuestion';
import { desktopBuiltinToolDefinitions } from '../builtinToolDefinitions';
import { defineDesktopTool } from '../defineToolDefinition';
import { mcpDefinition } from '../modelContextProtocol';
import { createNativeModelToolDefinitions } from '../nativeModelTools';
import { summaryDefinition } from '../summary';
import { wikiSearchDefinition } from '../wikiSearch';
import { zxScriptDefinition } from '../zxScript';

const translations = createInstance();
type RegisterModelTool = ToolHandlerContext<ToolSchema>['registerModelTool'];

beforeAll(async () => {
  await translations.init({
    lng: 'en',
    defaultNS: 'agent',
    resources: { en: { agent: english }, 'zh-Hans': { agent: chinese } },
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
    for (const [language, resources] of [['en', english], ['zh-Hans', chinese], ['en', english]] as const) {
      await translations.changeLanguage(language);
      const registerModelTool = vi.fn<RegisterModelTool>();
      await wikiSearchDefinition.onProcessPrompts?.({ registerModelTool } as never);
      const nativeSchema = registerModelTool.mock.calls[0][0].inputSchema;
      expect(nativeSchema).toMatchObject({
        description: resources.Schema.WikiSearch.Tool.Description,
        properties: {
          workspaceName: {
            title: resources.Schema.WikiSearch.Tool.Parameters.workspaceName.Title,
            description: resources.Schema.WikiSearch.Tool.Parameters.workspaceName.Description,
          },
        },
      });
      expect(JSON.stringify(nativeSchema)).not.toContain('Schema.WikiSearch.');
    }
    expect(wikiSearchDefinition.llmToolSchemas?.['wiki-search'].meta()?.description).toBe('Schema.WikiSearch.Tool.Description');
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
        disabledTools: ['wiki-update-embeddings', 'git'],
        options: { wikiSearch: { sourceType: 'wiki' }, editTiddler: {} },
      });
      const context = { tools, workflowCapabilities: { toolDisclosure } };
      const [state] = await Array.fromAsync(promptConcatStream({ contributions: { prompts }, toolPolicy }, [], context as never));
      expect(state.processedPrompts).toEqual(prompts);
      expect(state.modelTools).toMatchObject([
        { name: 'wiki-search', inputSchema: { required: ['workspaceName'] } },
        { name: 'wiki-operation' },
      ]);
    } finally {
      tools.dispose();
    }
  });

  it.each(
    [
      ['ask-question', askQuestionDefinition, { question: 'Which workspace?' }],
      ['summary', summaryDefinition, { text: 'Done' }],
      ['mcp-lookup', mcpDefinition, { topic: 'example' }],
    ] as const,
  )('enforces per-call approval outside the static executor: %s', async (toolId, definition, parameters) => {
    const toolApprovals = new ToolApprovalBroker({ runtimeId: 'runtime' });
    const addToolResult = vi.fn();
    const yieldToHuman = vi.fn();
    const yieldToSelf = vi.fn();
    try {
      const review = vi.fn((request: ToolApprovalRequest) => {
        toolApprovals.resolveApproval({ ...request, decision: 'deny' });
      });
      toolApprovals.onApprovalRequest(review);
      await definition.onResponseComplete?.({
        toolCall: { found: true, toolId, parameters },
        toolConfig: { approval: { mode: 'confirm' } },
        config: {},
        requestId: 'run',
        workflowContext: { runtimeId: 'runtime', agent: { id: 'chat' }, toolApprovals },
        addToolResult,
        yieldToHuman,
        yieldToSelf,
      } as never);
      expect(review).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolName: toolId, parameters: expect.objectContaining(parameters) }));
      expect(addToolResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolName: toolId, isError: true, result: 'Tool execution denied.' }));
      expect(yieldToHuman).not.toHaveBeenCalled();
      expect(yieldToSelf).toHaveBeenCalledOnce();
    } finally {
      toolApprovals.dispose();
    }
  });
});
