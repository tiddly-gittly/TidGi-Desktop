/**
 * Ask Question Tool — pauses the agent loop to ask the user a clarifying question.
 * Renders inline UI with options for the user to respond.
 */
import { logger } from '@services/libs/log';
import { ASK_QUESTION_TOOL_ID, durableAskQuestionSchema } from 'memeloop';
import { z } from 'zod/v4';
import { approveDirectToolCall, defineDesktopTool } from './defineToolDefinition';

export const AskQuestionParameterSchema = z.object({}).meta({ title: 'Ask Question Config', description: 'Configuration for the ask-question tool' });

export type AskQuestionParameter = z.infer<typeof AskQuestionParameterSchema>;

export const askQuestionDefinition = defineDesktopTool({
  toolId: ASK_QUESTION_TOOL_ID,
  displayName: 'Ask Question',
  description: 'Pause to ask the user a clarifying question with optional choices',
  configSchema: AskQuestionParameterSchema,
  llmToolSchemas: { [ASK_QUESTION_TOOL_ID]: durableAskQuestionSchema },

  async onResponseComplete(context) {
    const { toolCall, addToolResult, yieldToHuman } = context;
    if (!toolCall?.found || toolCall.toolId !== ASK_QUESTION_TOOL_ID) return;
    if (context.workflowContext.operationSignal?.aborted) return;

    const parsed = durableAskQuestionSchema.safeParse(toolCall.parameters);
    if (!parsed.success) {
      addToolResult({ toolName: ASK_QUESTION_TOOL_ID, parameters: toolCall.parameters, result: 'invalid_askQuestion_args', isError: true, duration: 2 });
      context.yieldToSelf();
      return;
    }
    const parameters = parsed.data;
    if (context.toolConfig?.approval && !await approveDirectToolCall(context, parameters)) return;
    const questionId = `ask-q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    logger.debug('Ask question tool called', { questionId, question: parameters.question, optionCount: parameters.options?.length });

    // Add the question as a tool result with special metadata for the frontend renderer.
    // Include questionId so the UI can resolve it via IPC (resolveAskQuestion).
    addToolResult({
      toolName: ASK_QUESTION_TOOL_ID,
      parameters,
      result: JSON.stringify({
        type: ASK_QUESTION_TOOL_ID,
        questionId,
        question: parameters.question,
        inputType: parameters.inputType,
        options: parameters.options,
        allowFreeform: parameters.allowFreeform,
      }),
      duration: 3,
    });

    // Signal input-required so the UI can render the question. The host resumes
    // through a separately identified durable answer turn; this completed turn
    // remains immutable and can be replayed across restarts.
    yieldToHuman();
    logger.debug('Ask question: yielding to user for answer', { questionId });
  },
});
