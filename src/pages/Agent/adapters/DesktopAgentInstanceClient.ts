/**
 * DesktopAgentInstanceClient — wraps window.service.agentInstance IPC
 * to implement the headless AgentInstanceClient interface.
 */

import { workflowHost } from '@services/agentDefinition/defaults';
import type { AgentInstanceClient } from 'memeloop';

/**
 * Desktop implementation of AgentInstanceClient.
 * Delegates to the Electron IPC bridge.
 */
export const createDesktopAgentInstanceClient = (): AgentInstanceClient => ({
  createAgent: async (agentDefinitionId, options) => {
    options?.signal?.throwIfAborted();
    const agent = await window.service.agentInstance.createAgent(agentDefinitionId, { preview: options?.preview });
    options?.signal?.throwIfAborted();
    return { id: agent.id };
  },

  fetchAgent: async (agentId, options) => {
    options?.signal?.throwIfAborted();
    const agent = await window.service.agentInstance.getAgentMetadata(agentId);
    options?.signal?.throwIfAborted();
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    return agent;
  },

  updateAgent: async (agentId, data, options) => {
    options?.signal?.throwIfAborted();
    const updated = await window.service.agentInstance.updateAgent(agentId, data);
    options?.signal?.throwIfAborted();
    return updated;
  },

  cancelAgent: async (agentId, options) => {
    options?.signal?.throwIfAborted();
    await window.service.agentInstance.cancelAgent(agentId);
    options?.signal?.throwIfAborted();
  },

  deleteAgent: async (agentId, options) => {
    options?.signal?.throwIfAborted();
    await window.service.agentInstance.deleteAgent(agentId);
    options?.signal?.throwIfAborted();
  },

  subscribeToUpdates: (agentId, listener) => {
    const subscription = window.observables.agentInstance.subscribeToAgentUpdates(agentId)
      .subscribe((update) => {
        if (update) listener(update);
      });
    return () => {
      subscription.unsubscribe();
    };
  },

  getAgentFrameworkId: async (agentId, options) => {
    options?.signal?.throwIfAborted();
    const agent = await window.service.agentInstance.getAgentMetadata(agentId);
    options?.signal?.throwIfAborted();
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    const definition = await window.service.agentDefinition.getAgentDef(agent.agentDefId, agentId);
    options?.signal?.throwIfAborted();
    return workflowHost(definition ?? {});
  },

  getFrameworkConfigSchema: async (loopId, options) => {
    options?.signal?.throwIfAborted();
    const schema = await window.service.agentInstance.getFrameworkConfigSchema(loopId);
    options?.signal?.throwIfAborted();
    return schema;
  },
});
