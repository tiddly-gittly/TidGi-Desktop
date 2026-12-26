import type { RJSFSchema } from '@rjsf/utils';
import type { DesktopAgentConfig, DesktopToolCatalog } from '@services/agentInstance/interface';
import { assertPersonaContributions, type PromptNode } from 'memeloop';

export function promptToolGroups(config: DesktopAgentConfig, definition?: DesktopAgentConfig, catalog?: DesktopToolCatalog | null) {
  const policies = [definition?.toolPolicy, config.toolPolicy];
  const configured = catalog?.remote ? [] : policies.flatMap(policy => [
    ...policy?.allowedTools ?? [],
    ...Object.keys(policy?.options ?? {}),
    ...policy?.disabledTools ?? [],
  ]);
  const ids = new Set([...configured, ...catalog?.groups ?? []].filter(id => id.trim()));
  const callsByGroup = new Map(Object.entries(catalog?.callsByGroup ?? {}));
  // A standalone call on another executor is not a local handler alias.
  for (const [group, calls] of callsByGroup) {
    if (ids.has(group)) {
      for (const call of calls) if (call !== group) ids.delete(call);
    }
  }

  const inherited = new Set(definition?.toolPolicy?.disabledTools);
  const disabled = new Set(config.toolPolicy?.disabledTools);
  return [...ids].map(id => {
    const calls = callsByGroup.get(id) ?? [];
    const available = calls.filter(call => !inherited.has(call));
    const locked = inherited.has(id) || policies.some(policy => policy?.allowedTools && !policy.allowedTools.includes(id)) ||
      (calls.length > 0 && !available.length);
    const muted = available.filter(call => disabled.has(call));
    const off = locked || disabled.has(id) || (calls.length > 0 && muted.length === available.length);
    const partial = !off && (available.length < calls.length || muted.length > 0);
    // A mixed group with only inherited restrictions can still turn off its remaining calls.
    return { id, calls, locked, partial, checked: !off && !partial, enableOnClick: off || muted.length > 0 };
  });
}

export function togglePromptTool(config: DesktopAgentConfig, id: string, enabled: boolean, calls: readonly string[] = []): DesktopAgentConfig {
  const disabled = new Set(config.toolPolicy?.disabledTools);
  if (enabled) {
    disabled.delete(id);
    for (const call of calls) disabled.delete(call);
  } else {
    disabled.add(id);
  }
  return { ...config, toolPolicy: { ...config.toolPolicy, disabledTools: [...disabled] } };
}

/** Expose only the main prompt tree to this form; named slots have separate ID namespaces. */
export function promptFormSchema(schema: RJSFSchema, sectionTitle: string): RJSFSchema {
  const prompts = schema.properties?.prompts;
  if (!prompts || typeof prompts !== 'object') return {};
  // The shared tree editor expands recursive nodes to the actual depth of the data.
  // A standalone projected form cannot resolve references to the service's root schema.
  if (prompts.items && typeof prompts.items === 'object' && '$ref' in prompts.items) return {};
  return { type: 'object', properties: { prompts: { ...prompts, title: sectionTitle } } };
}

export function parsePromptJson(text: string): PromptNode[] | undefined {
  try {
    const parsed: unknown = { prompts: JSON.parse(text) as unknown };
    assertPersonaContributions(parsed);
    return parsed.prompts;
  } catch {
    // Incomplete JSON is a normal draft while typing.
  }
}
