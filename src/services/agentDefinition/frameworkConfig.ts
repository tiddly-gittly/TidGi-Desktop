import type { AgentDefinition, AgentDefinitionToolConfig, AgentFrameworkConfig, LoopProfile } from 'memeloop';
import { mergeAgentToolsIntoFrameworkConfig } from 'memeloop/tools';

const retiredTools = new Set(['todoWrite', 'manage-todo', 'tiddlywikiPlugin', 'tiddlywiki-plugin']);

/** Remove retired tool declarations from previously saved definitions. */
export function removeRetiredTools<T extends AgentDefinition & Pick<LoopProfile, 'plugins'>>(definition: T): T {
  const keepTool = (toolId: string) => !retiredTools.has(toolId);
  const { agentFrameworkConfig, agentTools, plugins } = definition;
  return {
    ...definition,
    tools: definition.tools.filter(keepTool),
    ...(plugins && { plugins: plugins.filter(plugin => plugin.id !== 'builtin:todo-write') }),
    ...(agentTools && { agentTools: agentTools.filter(tool => keepTool(tool.toolId)) }),
    ...(agentFrameworkConfig?.plugins && {
      agentFrameworkConfig: {
        ...agentFrameworkConfig,
        plugins: agentFrameworkConfig.plugins.filter(plugin => !isToolPlugin(plugin) || keepTool(plugin.toolId)),
      },
    }),
  };
}

/**
 * Materialize Desktop-owned tool declarations without discarding an editor
 * override already persisted in the framework config. Core's generic merge is
 * declaration-first: host tools fill the config and take their configured
 * default state. Desktop's editor is the authority for an explicit plugin
 * state, including `enabled: false`.
 */
export function mergeDesktopAgentToolsIntoFrameworkConfig(
  frameworkConfig: AgentFrameworkConfig | undefined,
  agentTools: AgentDefinitionToolConfig[] | undefined,
): AgentFrameworkConfig {
  const merged = mergeAgentToolsIntoFrameworkConfig(frameworkConfig, agentTools);
  const configuredPlugins = Array.isArray(frameworkConfig?.plugins) ? frameworkConfig.plugins : [];
  const configuredByToolId = new Map<string, Record<string, unknown>>();

  for (const plugin of configuredPlugins) {
    if (!isToolPlugin(plugin)) continue;
    configuredByToolId.set(plugin.toolId, plugin);
  }

  return {
    ...merged,
    plugins: merged.plugins.map(plugin => {
      if (!isToolPlugin(plugin)) return plugin;
      const configured = configuredByToolId.get(plugin.toolId);
      const effective = configured === undefined ? plugin : { ...plugin, ...configured };
      // Only materialize a declared script tool. Core otherwise treats an absent policy as auto-approval.
      if (effective.toolId === 'zxScript') {
        return { ...effective, zxScriptParam: effective.zxScriptParam ?? {}, approval: effective.approval ?? { mode: 'confirm' as const } };
      }
      return effective;
    }),
  };
}

/** Tool declarations must use the same enablement decision as prompt plugins. */
export function disabledDesktopAgentToolIds(frameworkConfig: AgentFrameworkConfig): ReadonlySet<string> {
  return new Set(
    frameworkConfig.plugins
      .filter(plugin => isToolPlugin(plugin) && plugin.enabled === false)
      .map(plugin => plugin.toolId),
  );
}

function isToolPlugin(value: unknown): value is Record<string, unknown> & { toolId: string } {
  return typeof value === 'object' && value !== null &&
    typeof (value as { toolId?: unknown }).toolId === 'string' &&
    (value as { toolId: string }).toolId.length > 0;
}
