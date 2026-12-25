import type { AgentDefinition } from 'memeloop';

/**
 * Default agent definition helpers.
 *
 * This file MUST NOT import runtime values from 'memeloop' — renderer code
 * imports from it via the @services alias, and a value import would pull the
 * entire memeloop package (libp2p, crypto, Node.js APIs) into the Vite renderer
 * bundle.
 */

/** ID of the built-in agent definition to use as the default when creating a new agent. */
export function getDefaultAgentDefinitionId(): string {
  return 'memeloop:general-assistant';
}

/** The module identifies its host. Only old inline scripts need a stored family. */
export function workflowHost({ scriptReference, loopId }: Pick<AgentDefinition, 'scriptReference' | 'loopId'>): string {
  if (scriptReference?.kind === 'builtin') {
    if (scriptReference.id.startsWith('builtin:agent-agent-loop/')) return 'agent-agent-loop';
    if (scriptReference.id.startsWith('builtin:agent-tool-loop/')) return 'agent-tool-loop';
  }
  return loopId ?? 'agent-tool-loop';
}
