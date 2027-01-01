import { createWikiTools, type WikiTool, type WikiToolHandlers, type WikiToolName } from '@memeloop/tiddlywiki';
import type { ToolDefinition, ToolSchema } from 'memeloop';
import { defaultWikiId, EmptyDefaultWiki } from './defaultWiki';
import { defineDesktopAction } from './defineToolDefinition';

const descriptions: Record<WikiToolName, string> = {
  'tiddler-search': 'Schema.WikiSearch.Tool.Description',
  'wiki-reindex': 'Schema.WikiSearch.Tool.UpdateEmbeddings.Description',
  'wiki-list': 'Schema.WorkspacesList.Description',
  'wiki-create': 'Initialize or open a local Wiki. Use the returned workspaceId with conversation-update to select it.',
  'tiddler-read': 'Schema.WikiTools.Read',
  'tiddler-list': 'Schema.WikiTools.List',
  'wiki-list-plugins': 'Schema.WikiTools.ListPlugins',
  'tiddler-put': 'Schema.WikiTools.Put',
  'tiddler-patch': 'Schema.WikiTools.Patch',
  'tiddler-delete': 'Schema.WikiTools.Delete',
  'tiddler-tree': 'Schema.WikiTools.Tree',
  'tiddler-backlinks': 'Schema.WikiTools.Backlinks',
  'tiddler-recent': 'Schema.WikiTools.Recent',
  'tiddler-errors': 'Schema.WikiTools.Errors',
};

function parameterKey(name: WikiToolName, field: string) {
  if (['workspaceId', 'mode', 'query', 'filter', 'threshold', 'limit'].includes(field)) return `Schema.WikiSearch.Tool.Parameters.${field}`;
  if (field === 'forceUpdate') return 'Schema.WikiSearch.Tool.UpdateEmbeddings.forceUpdate';
  if (field === 'title' || field === 'text') return `Schema.WikiOperation.Tool.Parameters.${field}`;
  if (field === 'fields' && name === 'tiddler-put') return 'Schema.WikiTools.Parameters.writeFields';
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
      if (tool.name === 'wiki-create' && field === 'folder') {
        properties[field] = { ...property, description: 'Wiki directory, absolute or relative to the conversation working directory.' };
        continue;
      }
      const key = parameterKey(tool.name, field);
      properties[field] = { ...property, title: `${key}.Title`, description: `${key}.Description` };
    }
  }
  return { ...schema, title: tool.name, description: descriptions[tool.name] };
}

/** A not-yet-created agent Wiki is an empty collection, not a request to open another workspace. */
function emptyResult(error: unknown, name: WikiToolName, input: Record<string, unknown>) {
  if (!(error instanceof EmptyDefaultWiki)) throw error;
  const workspaceId = defaultWikiId;
  switch (name) {
    case 'tiddler-search':
      return { workspaceId, mode: input.mode ?? 'keyword', tiddlers: [] };
    case 'tiddler-list':
      return { workspaceId, items: [], total: 0, offset: input.offset ?? 0 };
    case 'tiddler-read':
      return { workspaceId, title: input.title, found: false };
    case 'tiddler-delete':
      return { workspaceId, title: input.title, deleted: false };
    case 'tiddler-backlinks':
      return { workspaceId, title: input.title, items: [] };
    case 'tiddler-tree':
      return { workspaceId, root: input.root, items: [], truncated: false };
    case 'tiddler-recent':
      return { workspaceId, items: [] };
    case 'wiki-list-plugins':
      return { workspaceId, items: [], total: 0 };
    case 'tiddler-errors':
      if (!input.title) return { workspaceId, items: [], checked: 0 };
  }
  throw error;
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
  return defineDesktopAction({
    ...definition,
    llmToolSchemas: schemas,
  }, (name, input, invocation) => {
    const tool = tools.find(candidate => candidate.name === name)!;
    return tool.execute(input, invocation).catch((error: unknown) => emptyResult(error, tool.name, input));
  });
}
