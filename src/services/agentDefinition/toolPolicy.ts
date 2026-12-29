import { pick } from 'lodash';
import { effectiveToolPolicy, type ToolPolicy } from 'memeloop';
import { desktopToolDefaults } from './desktopToolDefaults';

/** Resolve local options at execution time. A conversation can narrow but not grant host permissions. */
export function resolveDesktopToolPolicy(definition?: ToolPolicy, conversation?: ToolPolicy): ToolPolicy {
  const defaults = desktopToolDefaults().options ?? {};
  // An explicit endpoint must not inherit Desktop's opt-in to the app server.
  // The MCP adapter still recognizes legacy built-in profiles without this flag.
  for (const mcp of [definition?.options?.mcpClient, conversation?.options?.mcpClient]) {
    if (mcp?.command || mcp?.serverUrl) delete defaults.mcpClient.useHostServer;
  }
  for (const [id, settings] of Object.entries(defaults)) {
    defaults[id] = { ...settings, ...definition?.options?.[id] };
  }
  // The SDK protects base approvals. Keep Desktop's mandatory review and any local
  // deny rule, never an allow pattern or an auto-approval mode.
  defaults.zxScript.approval = {
    ...pick(conversation?.options?.zxScript?.approval, ['denyPatterns']),
    ...pick(definition?.options?.zxScript?.approval, ['denyPatterns', 'timeoutMs']),
    mode: 'confirm',
  };
  const base = { ...definition, options: { ...definition?.options, ...defaults } };
  return effectiveToolPolicy(base, conversation) ?? base;
}
