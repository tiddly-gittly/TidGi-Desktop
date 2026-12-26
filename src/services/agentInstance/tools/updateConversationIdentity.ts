import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import { conversationIdentityTool } from 'memeloop';
import { z } from 'zod/v4';
import type { IAgentInstanceService } from '../interface';
import { defineDesktopTool } from './defineToolDefinition';

const { toolId, displayName, description, parameters } = conversationIdentityTool;
const tools = { [toolId]: parameters };

export const updateConversationIdentityDefinition = defineDesktopTool({
  toolId,
  displayName,
  description,
  configSchema: z.object({}),
  llmToolSchemas: tools,
  async onResponseComplete({ toolCall, executeToolCall, workflowContext }) {
    if (!toolCall?.found || toolCall.toolId !== toolId) return;
    await executeToolCall(toolId, async (input, signal) => {
      signal.throwIfAborted();
      const service = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
      const result = await service.updateConversationIdentity(workflowContext.agent.id, input, signal);
      return { success: true, data: JSON.stringify(result) };
    });
  },
});
