import type { RJSFSchema } from '@rjsf/utils';
import { disabledDesktopAgentToolIds } from '@services/agentDefinition/frameworkConfig';
import type { AgentDefinition, AgentFrameworkConfig, PromptNode } from 'memeloop';

export type DesktopPromptConfig = AgentFrameworkConfig & { disabledTools?: string[] };

const retired = new Set(['fullReplacement', 'dynamicPosition', 'todoWrite', 'manage-todo', 'tiddlywikiPlugin', 'tiddlywiki-plugin']);

// Legacy profiles can list model call names beside Desktop's handler IDs.
// Only collapse a call when its handler is actually present; Wiki names are otherwise opaque.
const hostByCall = new Map([
  ['wiki-search', 'wikiSearch'],
  ['wiki-update-embeddings', 'wikiSearch'],
  ['wiki-operation', 'wikiOperation'],
  ['wiki-backlinks', 'backlinks'],
  ['wiki-get-errors', 'getErrors'],
  ['wiki-list-tiddlers', 'listTiddlers'],
  ['wiki-recent', 'recent'],
  ['wiki-toc', 'toc'],
  ['edit-tiddler', 'editTiddler'],
  ['schedule-task', 'alarmClock'],
  ['list-schedules', 'alarmClock'],
  ['remove-schedule', 'alarmClock'],
  ['update-schedule', 'alarmClock'],
  ['conversation_trash', 'conversationTrash'],
  ['edit-heartbeat', 'editAgentDefinition'],
  ['edit-agent-prompt-config', 'editAgentDefinition'],
  ['git-log', 'git'],
  ['git-read-file', 'git'],
  ['spawn-agent', 'spawnAgent'],
  ['web-fetch', 'webFetch'],
  ['zx-script', 'zxScript'],
]);

/** A declaration ID identifies a whole tool group, not a plugin instance or a model call alias. */
export function promptToolIds(config: DesktopPromptConfig, definition?: AgentDefinition, runtimeToolIds: readonly string[] = []): string[] {
  const ids = new Set([
    ...definition?.tools ?? [],
    ...definition?.agentTools?.map(tool => tool.toolId) ?? [],
    ...config.plugins.map(plugin => plugin.toolId),
    ...runtimeToolIds,
    ...config.disabledTools ?? [],
  ].filter(id => typeof id === 'string' && id.trim() && !retired.has(id)));
  return [...ids].filter(id => !ids.has(hostByCall.get(id) ?? ''));
}

export function partiallyDisabledGroups(disabled: Set<string>) {
  const groups = new Set<string>();
  for (const call of disabled) {
    const group = hostByCall.get(call);
    if (group && !disabled.has(group)) groups.add(group);
  }
  return groups;
}

export function disabledPromptTools(config: DesktopPromptConfig): Set<string> {
  // A legacy disabled plugin still blocks the group even when disabledTools is present.
  return new Set([...disabledDesktopAgentToolIds(config)].filter(id => !retired.has(id)));
}

export function withToolSelection(config: DesktopPromptConfig, disabled: Set<string>, definition?: AgentDefinition): DesktopPromptConfig {
  // Explicitly re-enable a disabled host declaration, otherwise let the declaration provide its default.
  const hostDisabled = new Set(definition?.agentTools?.filter(tool => tool.enabled === false).map(tool => tool.toolId));
  return {
    ...config,
    disabledTools: [...disabled],
    plugins: config.plugins.filter(plugin => !retired.has(plugin.toolId)).map(plugin => {
      if (hostDisabled.has(plugin.toolId) && !disabled.has(plugin.toolId)) return { ...plugin, enabled: true };
      if (plugin.enabled !== false) return plugin;
      const updated = { ...plugin };
      delete updated.enabled;
      return updated;
    }),
  };
}

export function togglePromptTool(config: DesktopPromptConfig, id: string, enabled: boolean, definition?: AgentDefinition): DesktopPromptConfig {
  const disabled = disabledPromptTools(config);
  if (enabled) {
    disabled.delete(id);
    for (const call of disabled) {
      if (hostByCall.get(call) === id) disabled.delete(call);
    }
  } else {
    disabled.add(id);
  }
  return withToolSelection(config, disabled, definition);
}

/** The shared form must never receive runtime plugins as additional editable properties. */
export function promptFormSchema(schema: RJSFSchema, sectionTitle: string): RJSFSchema {
  const project = (node: RJSFSchema): RJSFSchema => {
    const result = { ...node };
    if (node.properties) {
      result.properties = { ...node.properties };
      delete result.properties.dynamicPosition;
      const children = node.properties.children;
      if (children && typeof children === 'object') result.properties.children = project(children);
    }
    if (node.items && !Array.isArray(node.items) && typeof node.items === 'object') result.items = project(node.items);
    return result;
  };
  const prompts = schema.properties?.prompts;
  if (!prompts || typeof prompts !== 'object') return {};
  return { type: 'object', properties: { prompts: { ...project(prompts), title: sectionTitle } } };
}

export function editablePrompts(prompts: PromptNode[]): PromptNode[] {
  return prompts.map(node => {
    const result = { ...node };
    if ('dynamicPosition' in result) delete result.dynamicPosition;
    if (node.children) result.children = editablePrompts(node.children);
    return result;
  });
}

export function parsePromptJson(text: string): PromptNode[] | undefined {
  const validNodes = (value: unknown): value is PromptNode[] =>
    Array.isArray(value) && value.every((item: unknown) => {
      if (!item || typeof item !== 'object') return false;
      const node = item as Record<string, unknown>;
      return typeof node.id === 'string' && node.id.trim() &&
        (node.text === undefined || typeof node.text === 'string') &&
        (node.caption === undefined || typeof node.caption === 'string') &&
        (node.enabled === undefined || typeof node.enabled === 'boolean') &&
        (node.role === undefined || (typeof node.role === 'string' && ['system', 'user', 'assistant', 'tool'].includes(node.role))) &&
        (node.children === undefined || validNodes(node.children));
    });
  try {
    const parsed: unknown = JSON.parse(text);
    if (validNodes(parsed)) return editablePrompts(parsed);
  } catch {
    // Incomplete JSON is a normal draft while typing.
  }
}
