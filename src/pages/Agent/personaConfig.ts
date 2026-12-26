import type { DesktopAgentConfig } from '@services/agentInstance/interface';
import { resolvePromptSource } from 'memeloop';

/** Keep the identity and the approved workflow out of editor writes. */
export function personaConfig({ contributions, toolPolicy, workflowInputs }: DesktopAgentConfig): DesktopAgentConfig {
  return {
    ...(contributions && { contributions }),
    ...(toolPolicy && { toolPolicy }),
    ...(workflowInputs && { workflowInputs }),
  };
}

/** Resolve inherited trees for display only. Empty arrays are deliberate overrides. */
export function visiblePromptTrees(config: DesktopAgentConfig, definition?: DesktopAgentConfig) {
  const { prompts, promptTrees } = resolvePromptSource({ contributions: definition?.contributions }, { contributions: config.contributions }).contributions ?? {};
  return { prompts, promptTrees };
}

/** Copy only applied tree overrides and additional denials into the latest definition. */
export function appliedPromptChanges(definition: DesktopAgentConfig, config: DesktopAgentConfig): DesktopAgentConfig {
  const { prompts, promptTrees } = config.contributions ?? {};
  const disabled = config.toolPolicy?.disabledTools;
  const changes: DesktopAgentConfig = {};
  if (prompts || promptTrees) {
    changes.contributions = {
      ...definition.contributions,
      ...(prompts && { prompts }),
      ...(promptTrees && { promptTrees: { ...definition.contributions?.promptTrees, ...promptTrees } }),
    };
  }
  if (disabled?.length) {
    changes.toolPolicy = {
      ...definition.toolPolicy,
      disabledTools: [...new Set([...definition.toolPolicy?.disabledTools ?? [], ...disabled])],
    };
  }
  return changes;
}
