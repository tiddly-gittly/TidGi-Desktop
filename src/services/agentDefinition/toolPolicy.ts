import { pick } from 'lodash';
import { effectiveToolPolicy, type ToolPolicy } from 'memeloop';
import { desktopToolDefaults } from './desktopToolDefaults';

/** Resolve local options at execution time. A conversation can narrow but not grant host permissions. */
export function resolveDesktopToolPolicy(definition?: ToolPolicy, conversation?: ToolPolicy): ToolPolicy {
  const defaults = desktopToolDefaults().options ?? {};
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
