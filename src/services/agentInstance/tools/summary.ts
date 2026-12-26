/**
 * Summary Tool — terminates the agent loop and returns a final answer to the user.
 * When the agent calls this tool, it signals that the task is complete.
 */
import { logger } from '@services/libs/log';
import { z } from 'zod/v4';
import { approveDirectToolCall, defineDesktopTool } from './defineToolDefinition';

export const SummaryParameterSchema = z.object({}).meta({ title: 'Summary Tool Config', description: 'Configuration for the summary/finish tool' });

export type SummaryParameter = z.infer<typeof SummaryParameterSchema>;

const SummaryToolSchema = z.object({
  text: z.string().meta({
    title: 'Summary text',
    description: 'The final answer, written in the chat’s reply format.',
  }),
}).meta({
  title: 'summary',
  description: 'Call this tool when your task is fully complete. This ends the agent loop and presents the answer to the user.',
});

export const summaryDefinition = defineDesktopTool({
  toolId: 'summary',
  displayName: 'Summary (Finish)',
  description: 'Terminates the agent loop and presents a final summary to the user',
  configSchema: SummaryParameterSchema,
  llmToolSchemas: { summary: SummaryToolSchema },

  async onResponseComplete(context) {
    const { toolCall, addToolResult } = context;
    if (!toolCall || !toolCall.found || toolCall.toolId !== 'summary') return;

    const parameters = SummaryToolSchema.parse(toolCall.parameters);
    if (context.toolConfig?.approval && !await approveDirectToolCall(context, parameters)) return;
    logger.debug('Summary tool called — agent loop will terminate', { textLength: parameters.text.length });

    // Use addToolResult directly instead of executeToolCall, because executeToolCall auto-calls yieldToSelf which would cause one more unwanted round
    addToolResult({
      toolName: 'summary',
      parameters,
      result: parameters.text,
      duration: 0,
    });
    // Do NOT yieldToSelf — let the loop end naturally, yielding 'completed' status
  },
});
