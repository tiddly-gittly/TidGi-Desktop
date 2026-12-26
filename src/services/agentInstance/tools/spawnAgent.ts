/**
 * Spawn Agent (Sub-agent) Tool — creates a child AgentInstance to handle a sub-task.
 * The child runs independently and returns its final result to the parent.
 */
import { container } from '@services/container';
import { logger } from '@services/libs/log';
import serviceIdentifier from '@services/serviceIdentifier';
import type { ToolExecutionResult } from 'memeloop';
import { z } from 'zod/v4';
import { initialConversationTitle } from '../conversationTitle';
import type { IAgentInstanceService } from '../interface';
import { defineDesktopTool } from './defineToolDefinition';

export const SpawnAgentParameterSchema = z.object({
  toolResultDuration: z.number().optional().default(2).meta({ title: 'Tool result duration', description: 'Rounds sub-agent result stays in context' }),
  defaultTimeoutMs: z.number().int().positive().optional().meta({ title: 'Timeout (ms)', description: 'Optional time limit for this sub-agent' }),
}).meta({ title: 'Spawn Agent Config', description: 'Configuration for sub-agent spawning tool' });

export type SpawnAgentParameter = z.infer<typeof SpawnAgentParameterSchema>;

const SpawnAgentToolSchema = z.object({
  task: z.string().meta({
    title: 'Task description',
    description: 'The task to delegate to the sub-agent. Be specific and include all necessary context.',
  }),
  context: z.string().optional().meta({
    title: 'Additional context',
    description: 'Extra context to pass to the sub-agent (e.g., relevant tiddler contents, search results).',
  }),
  agentDefinitionId: z.string().optional().meta({
    title: 'Agent definition ID',
    description: 'Optional: use a specific agent definition for the sub-agent. If omitted, uses the same definition as the parent.',
  }),
}).meta({
  title: 'spawn-agent',
  description:
    'Delegate a sub-task to a new agent instance. The sub-agent runs independently with its own conversation, tools, and context. Use this for complex tasks that benefit from focused, isolated processing. The sub-agent result will be returned to you.',
  examples: [
    { task: 'Search for all tiddlers tagged "Project" and create a summary note.' },
    { task: 'Analyze the backlinks of the "JavaScript" tiddler and suggest related topics.', context: 'The user is building a programming knowledge base.' },
  ],
});

async function executeSpawnAgent(
  parameters: z.infer<typeof SpawnAgentToolSchema>,
  parentAgentId: string,
  timeoutMs: number | undefined,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  const { task, context: taskContext, agentDefinitionId } = parameters;
  const agentInstanceService = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);

  try {
    signal.throwIfAborted();
    const definitionId = agentDefinitionId ?? (await agentInstanceService.getAgentMetadata(parentAgentId))?.agentDefId;
    if (!definitionId) throw new Error(`Parent conversation ${parentAgentId} has no agent definition`);
    signal.throwIfAborted();
    logger.info('Spawning sub-agent', { parentAgentId, definitionId, taskLength: task.length });
    const childAgent = await agentInstanceService.createAgent(definitionId, { isUserInitiated: false, initialTitle: initialConversationTitle(task) });

    // Compose the message for the sub-agent
    const fullMessage = taskContext
      ? `${task}\n\n<context>\n${taskContext}\n</context>`
      : task;

    signal.throwIfAborted();
    const terminal = await agentInstanceService.executeLocalAgentMessage({
      target: { kind: 'local' },
      provenance: {
        conversationId: childAgent.id,
        definitionId,
        requestId: `spawn-agent:${parentAgentId}:${childAgent.id}:request`,
        turnId: `spawn-agent:${parentAgentId}:${childAgent.id}:turn`,
      },
      message: fullMessage,
    }, { signal: timeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : signal });
    const page = await agentInstanceService.getAgentStorageFullContentMessagePage(childAgent.id, {
      limit: 50,
      maxBytes: 256 * 1024,
      direction: 'backward',
    });
    const resultMessage = page.reset ? undefined : [...page.items].reverse().find(message => message.turnId === terminal.turnId && message.role === 'assistant');
    const resultText = resultMessage?.content ?? '(sub-agent completed with no output)';
    // Keep the JSON envelope below the plugin result limit so navigation survives large child answers.
    const summaryCharacters = Array.from(resultText);
    const summary = summaryCharacters.length > 2_000 ? `${summaryCharacters.slice(0, 1_999).join('')}…` : resultText;
    const persistedChild = await agentInstanceService.getAgentMetadata(childAgent.id);
    const conversationReference = {
      conversationId: childAgent.id,
      title: persistedChild?.name || childAgent.name || initialConversationTitle(task),
      ...(resultMessage ? { messageId: resultMessage.messageId } : {}),
    };
    return {
      success: true,
      data: JSON.stringify({ summary, conversationRef: conversationReference }),
      metadata: { childAgentId: childAgent.id, state: terminal.state, turnId: terminal.turnId },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      error: `Failed to spawn sub-agent: ${message}`,
    };
  }
}

export const spawnAgentDefinition = defineDesktopTool({
  toolId: 'spawnAgent',
  displayName: 'Spawn Sub-Agent',
  description: 'Delegate a sub-task to a new agent instance',
  configSchema: SpawnAgentParameterSchema,
  llmToolSchemas: { 'spawn-agent': SpawnAgentToolSchema },

  async onResponseComplete({ toolCall, executeToolCall, workflowContext, config }) {
    if (!toolCall || !toolCall.found || toolCall.toolId !== 'spawn-agent') return;
    if (workflowContext.operationSignal?.aborted) return;

    await executeToolCall(
      'spawn-agent',
      (parameters, signal) => executeSpawnAgent(parameters, workflowContext.agent.id, config?.defaultTimeoutMs, signal),
    );
  },
});
