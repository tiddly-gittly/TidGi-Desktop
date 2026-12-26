/**
 * Edit-Agent-Definition Tool — allows an agent to modify its own AgentDefinition configuration.
 * Supports updating the heartbeat schedule and existing prompt text, never tool grants.
 * Operates with approval mode "confirm" by default (user must approve each change).
 */
import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import type { PromptNode } from 'memeloop';
import { z } from 'zod/v4';
import { defineDesktopTool } from './defineToolDefinition';

export const EditAgentDefinitionParameterSchema = z.object({}).meta({ title: 'Edit Agent Definition Config', description: 'Configuration for the edit-agent-definition tool' });

export type EditAgentDefinitionParameter = z.infer<typeof EditAgentDefinitionParameterSchema>;

const EditHeartbeatToolSchema = z.object({
  enabled: z.boolean().meta({
    title: 'Enabled',
    description: 'Enable or disable the heartbeat schedule.',
  }),
  intervalSeconds: z.number().int().min(60).meta({
    title: 'Interval (seconds)',
    description: 'How often to fire the heartbeat. Minimum 60.',
  }),
  message: z.string().min(1).meta({
    title: 'Message',
    description: 'Message sent to the agent on each heartbeat.',
  }),
  activeHoursStart: z.string().optional().meta({
    title: 'Active hours start',
    description: 'HH:MM — skip heartbeats before this time.',
  }),
  activeHoursEnd: z.string().optional().meta({
    title: 'Active hours end',
    description: 'HH:MM — skip heartbeats after this time.',
  }),
}).meta({
  title: 'edit-heartbeat',
  description: "Modify this agent's heartbeat (periodic self-wake) configuration. Requires user approval.",
  examples: [
    { enabled: true, intervalSeconds: 300, message: 'Periodic check-in. Review tasks and take pending actions.' },
    { enabled: false, intervalSeconds: 300, message: 'Periodic check-in. Review tasks and take pending actions.' },
  ],
});

const EditAgentPromptToolSchema = z.object({
  promptId: z.string().min(1).meta({
    title: 'Prompt ID',
    description: 'An existing node in the main Persona prompt tree.',
  }),
  value: z.string().meta({
    title: 'Value',
    description: 'Replacement text for this prompt.',
  }),
}).meta({
  title: 'edit-agent-prompt-config',
  description: "Replace the text of an existing prompt in this agent's Persona. Requires user approval.",
});

export const editAgentDefinitionDefinition = defineDesktopTool({
  toolId: 'editAgentDefinition',
  displayName: 'Edit Agent Definition',
  description: 'Modify own heartbeat schedule and prompt text',
  configSchema: EditAgentDefinitionParameterSchema,
  llmToolSchemas: {
    'edit-heartbeat': EditHeartbeatToolSchema,
    'edit-agent-prompt-config': EditAgentPromptToolSchema,
  },

  async onResponseComplete({ toolCall, executeToolCall, workflowContext }) {
    if (!toolCall) return;
    if (!toolCall.found) return;
    const agentId = workflowContext.agent.id;

    if (toolCall.toolId === 'edit-heartbeat') {
      await executeToolCall('edit-heartbeat', async (parameters) => {
        const agentInstanceService = container.get<import('../interface').IAgentInstanceService>(serviceIdentifier.AgentInstance);

        await agentInstanceService.setAgentHeartbeat(agentId, {
          enabled: parameters.enabled,
          intervalSeconds: parameters.intervalSeconds,
          message: parameters.message,
          activeHoursStart: parameters.activeHoursStart,
          activeHoursEnd: parameters.activeHoursEnd,
        });

        return {
          success: true,
          data: parameters.enabled
            ? `Heartbeat enabled — will fire every ${parameters.intervalSeconds}s.`
            : 'Heartbeat disabled.',
        };
      });
      return;
    }

    if (toolCall.toolId === 'edit-agent-prompt-config') {
      await executeToolCall('edit-agent-prompt-config', async (parameters) => {
        const agentInstanceService = container.get<import('../interface').IAgentInstanceService>(serviceIdentifier.AgentInstance);

        const agent = await agentInstanceService.getAgentMetadata(agentId);
        if (!agent || agent.closed || agent.agentDefId !== workflowContext.agent.agentDefId) throw new Error('Agent definition changed');

        const agentDefinitionService = container.get<IAgentDefinitionService>(serviceIdentifier.AgentDefinition);

        const agentDefinition = await agentDefinitionService.getAgentDef(agent.agentDefId);
        if (!agentDefinition) throw new Error(`Agent definition not found: ${agent.agentDefId}`);

        let found = false;
        const replace = (node: PromptNode): PromptNode => {
          if (node.id === parameters.promptId) {
            found = true;
            return { ...node, text: parameters.value };
          }
          return node.children ? { ...node, children: node.children.map(replace) } : node;
        };
        const prompts = agentDefinition.contributions?.prompts?.map(replace);
        if (!found) throw new Error('Unknown prompt ID');
        await agentDefinitionService.updateAgentDef({ id: agentDefinition.id, contributions: { ...agentDefinition.contributions, prompts } });

        return {
          success: true,
          data: `Updated prompt ${parameters.promptId}.`,
        };
      });
    }
  },
});
