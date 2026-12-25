import { isEqual } from 'lodash';
import { type AgentDefinition, type AgentFrameworkConfig, flattenPrompts, getBuiltinPersonas, type Persona, toStoredPersona } from 'memeloop';
import { workflowHost } from './defaults';

/** Project once at the storage boundary. A portable Persona never supplies Desktop tool grants. */
export function builtinPersonaDefinitions(): AgentDefinition[] {
  return getBuiltinPersonas().map((persona: Persona) => {
    const stored = toStoredPersona(persona);
    return {
      ...stored,
      description: stored.description ?? '',
      version: stored.version ?? '1',
      tools: [],
      loopId: workflowHost(stored),
      systemPrompt: flattenPrompts(stored.agentFrameworkConfig?.prompts ?? [])
        .filter(message => message.role === 'system')
        .map(message => message.content)
        .join('\n\n'),
    };
  });
}

/** Old installations may have only a plain system string or only tool preferences. */
export function builtinPromptConfig(builtin: AgentDefinition, existing?: AgentDefinition): AgentFrameworkConfig | undefined {
  const saved = existing?.agentFrameworkConfig;
  const legacy = existing?.systemPrompt;
  const defaults = builtin.agentFrameworkConfig;
  if (saved?.prompts !== undefined) {
    // v0.15.1 stored one flattened system node. An explicit [] is a user
    // choice, as are a disabled node, a changed caption, or any other edit.
    if (!defaults || saved.prompts.length !== 1) return saved;
    const { enabled, ...node } = saved.prompts[0];
    if (enabled === false || !isEqual(node, { id: 'builtin-system', role: 'system', text: builtin.systemPrompt })) return saved;
    return { ...defaults, ...saved, prompts: defaults.prompts };
  }
  if (legacy?.trim() && legacy !== builtin.systemPrompt) {
    return { plugins: [], ...saved, prompts: [{ id: 'builtin-system', role: 'system', text: legacy }] };
  }
  if (!defaults) return saved;
  return { ...defaults, ...saved, prompts: defaults.prompts };
}
