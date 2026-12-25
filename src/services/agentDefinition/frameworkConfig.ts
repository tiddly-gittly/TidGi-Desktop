import { pick } from 'lodash';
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
  conversationDisabledTools?: string[],
): AgentFrameworkConfig {
  const merged = mergeAgentToolsIntoFrameworkConfig(frameworkConfig, agentTools);
  const configuredPlugins = Array.isArray(frameworkConfig?.plugins) ? frameworkConfig.plugins : [];
  const configuredByToolId = new Map<string, Record<string, unknown>>();

  for (const plugin of configuredPlugins) {
    if (!isToolPlugin(plugin)) continue;
    configuredByToolId.set(plugin.toolId, plugin);
  }

  const disabled = new Set(conversationDisabledTools ?? frameworkConfig?.disabledTools);
  return {
    // The generic tool adapter projects only prompts/plugins on older SDKs.
    // Keep the Persona's settings and named trees outside of tool policy.
    ...frameworkConfig,
    ...merged,
    ...(conversationDisabledTools !== undefined && { disabledTools: conversationDisabledTools }),
    plugins: merged.plugins.map(plugin => {
      if (!isToolPlugin(plugin)) return plugin;
      const configured = configuredByToolId.get(plugin.toolId);
      const effective = configured === undefined ? plugin : { ...plugin, ...configured };
      if (disabled.has(effective.toolId)) return { ...effective, enabled: false };
      // A newer, explicit conversation selection supersedes legacy local checkbox flags.
      // Leave host-level prohibitions and adapter approval settings intact.
      if (conversationDisabledTools !== undefined && configured?.enabled === false && !agentTools?.some(tool => tool.toolId === effective.toolId && tool.enabled === false)) {
        delete effective.enabled;
      }
      if (effective.toolId === 'zxScript') {
        // Core auto-approves missing policies, auto mode and matching allow
        // patterns. A saved editor override must never bypass script review.
        const approval = { ...pick(effective.approval, ['denyPatterns', 'timeoutMs']), mode: 'confirm' as const };
        return { ...effective, zxScriptParam: effective.zxScriptParam ?? {}, approval };
      }
      return effective;
    }),
  };
}

/** Tool declarations must use the same enablement decision as prompt plugins. */
export function disabledDesktopAgentToolIds(frameworkConfig: AgentFrameworkConfig): ReadonlySet<string> {
  return new Set([
    ...frameworkConfig.disabledTools ?? [],
    ...frameworkConfig.plugins
      .filter(plugin => isToolPlugin(plugin) && plugin.enabled === false)
      .map(plugin => plugin.toolId),
  ]);
}

function isToolPlugin(value: unknown): value is Record<string, unknown> & { toolId: string } {
  return typeof value === 'object' && value !== null &&
    typeof (value as { toolId?: unknown }).toolId === 'string' &&
    (value as { toolId: string }).toolId.length > 0;
}
