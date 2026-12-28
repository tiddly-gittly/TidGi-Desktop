import { createWikiTools, type WikiTool, type WikiToolHandlers, type WikiToolName } from '@memeloop/tiddlywiki';
import type { ToolDefinition, ToolSchema } from 'memeloop';
import { defineDesktopTool } from './defineToolDefinition';

const descriptions: Record<WikiToolName, string> = {
  'wiki-search': 'Schema.WikiSearch.Tool.Description',
  'wiki-reindex': 'Schema.WikiSearch.Tool.UpdateEmbeddings.Description',
  'wiki-list-workspaces': 'Schema.WorkspacesList.Description',
  'wiki-read': 'Schema.WikiTools.Read',
  'wiki-list': 'Schema.WikiTools.List',
  'wiki-list-plugins': 'Schema.WikiTools.ListPlugins',
  'wiki-put': 'Schema.WikiTools.Put',
  'wiki-patch': 'Schema.WikiTools.Patch',
  'wiki-delete': 'Schema.WikiTools.Delete',
  'wiki-tree': 'Schema.WikiTools.Tree',
  'wiki-backlinks': 'Schema.WikiTools.Backlinks',
  'wiki-recent': 'Schema.WikiTools.Recent',
  'wiki-errors': 'Schema.WikiTools.Errors',
};

function parameterKey(name: WikiToolName, field: string) {
  if (['workspaceId', 'mode', 'query', 'filter', 'threshold', 'limit'].includes(field)) return `Schema.WikiSearch.Tool.Parameters.${field}`;
  if (field === 'forceUpdate') return 'Schema.WikiSearch.Tool.UpdateEmbeddings.forceUpdate';
  if (field === 'title' || field === 'text') return `Schema.WikiOperation.Tool.Parameters.${field}`;
  if (field === 'fields' && name === 'wiki-put') return 'Schema.WikiTools.Parameters.writeFields';
  return `Schema.WikiTools.Parameters.${field}`;
}

/** Only annotate a detached copy. Desktop translates these keys per request, including after a language switch. */
function wikiSchema(tool: WikiTool) {
  const schema = structuredClone(tool.parameters);
  const branches = Array.isArray(schema.oneOf) ? schema.oneOf as Record<string, unknown>[] : [];
  for (const section of [schema, ...branches]) {
    const properties = section.properties as Record<string, Record<string, unknown>>;
    for (const [field, property] of Object.entries(properties)) {
      // The search variants repeat the workspace description; keep other branch constraints compact.
      if (section !== schema && !property.description) continue;
      const key = parameterKey(tool.name, field);
      properties[field] = { ...property, title: `${key}.Title`, description: `${key}.Description` };
    }
  }
  return { ...schema, title: tool.name, description: descriptions[tool.name] };
}

/**
 * Keep Desktop's policy groups, approvals and result lifetime. The shared protocol
 * owns both the advertised JSON Schema and the parser run *before* approval.
 */
export function defineWikiGroup<Config extends ToolSchema>(
  definition: Pick<ToolDefinition<Config>, 'toolId' | 'displayName' | 'description' | 'configSchema'>,
  handlers: WikiToolHandlers,
) {
  const tools = createWikiTools({ handlers, searchModes: ['keyword', 'filter', 'vector'] });
  const schemas = Object.fromEntries(tools.map(tool =>
    [
      tool.name,
      {
        parse: (input: unknown) => tool.parse(input),
        toJSONSchema: () => wikiSchema(tool),
      },
    ] as const
  ));
  return defineDesktopTool({
    ...definition,
    llmToolSchemas: schemas,
    async onResponseComplete({ toolCall, executeToolCall, workflowContext, requestId }) {
      if (!toolCall?.found || workflowContext.operationSignal?.aborted) return;
      const tool = tools.find(candidate => candidate.name === toolCall.toolId);
      if (!tool) return;
      await executeToolCall(tool.name, async (input, signal) => {
        const result = await tool.execute(input, {
          signal,
          conversationId: workflowContext.agent.id,
          runId: requestId,
          toolCallId: toolCall.toolCallId,
        });
        // Desktop's static tool executor accepts a string result, not a structured payload.
        return { success: true, data: JSON.stringify(result) };
      });
    },
  });
}
