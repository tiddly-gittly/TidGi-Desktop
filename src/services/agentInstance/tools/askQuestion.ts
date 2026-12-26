/**
 * Ask Question Tool — pauses the agent loop to ask the user a clarifying question.
 * Renders inline UI with options for the user to respond.
 */
import { logger } from '@services/libs/log';
import { z } from 'zod/v4';
import { approveDirectToolCall, defineDesktopTool } from './defineToolDefinition';

export const AskQuestionParameterSchema = z.object({}).meta({ title: 'Ask Question Config', description: 'Configuration for the ask-question tool' });

export type AskQuestionParameter = z.infer<typeof AskQuestionParameterSchema>;

const AskQuestionToolSchema = z.object({
  question: z.string().meta({
    title: 'Question',
    description: 'The question to ask the user.',
  }),
  inputType: z.enum(['single-select', 'multi-select', 'text']).optional().default('single-select').meta({
    title: 'Input type',
    description: 'How the user answers: "single-select" shows option buttons (pick one), "multi-select" shows checkboxes (pick many), "text" shows only a text box.',
  }),
  options: z.array(z.object({
    label: z.string().meta({ title: 'Label', description: 'Display text for this option' }),
    description: z.string().optional().meta({ title: 'Description', description: 'Optional longer description' }),
  })).optional().meta({
    title: 'Options',
    description: 'Predefined options for the user. Required for single-select and multi-select, ignored for text input type.',
  }),
  allowFreeform: z.boolean().optional().default(true).meta({
    title: 'Allow free-form input',
    description: 'Whether the user can type a custom response in addition to predefined options. Always true for text input type.',
  }),
}).meta({
  title: 'ask-question',
  description:
    "Pause and ask the user a clarifying question. Supports single-select (radio buttons), multi-select (checkboxes), or text-only input. The user's answer is sent as the next message.",
  examples: [
    { question: 'Which wiki workspace?', inputType: 'single-select', options: [{ label: 'My Wiki' }, { label: 'Work Wiki' }], allowFreeform: true },
    { question: 'Which tags to apply?', inputType: 'multi-select', options: [{ label: 'journal' }, { label: 'important' }, { label: 'todo' }] },
    { question: 'Describe the changes you want:', inputType: 'text' },
  ],
});

export const askQuestionDefinition = defineDesktopTool({
  toolId: 'ask-question',
  displayName: 'Ask Question',
  description: 'Pause to ask the user a clarifying question with optional choices',
  configSchema: AskQuestionParameterSchema,
  llmToolSchemas: { 'ask-question': AskQuestionToolSchema },

  async onResponseComplete(context) {
    const { toolCall, addToolResult, yieldToHuman } = context;
    if (!toolCall || !toolCall.found || toolCall.toolId !== 'ask-question') return;

    const parameters = AskQuestionToolSchema.parse(toolCall.parameters);
    if (context.toolConfig?.approval && !await approveDirectToolCall(context, parameters)) return;
    const questionId = `ask-q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    logger.debug('Ask question tool called', { questionId, question: parameters.question, optionCount: parameters.options?.length });

    // Add the question as a tool result with special metadata for the frontend renderer.
    // Include questionId so the UI can resolve it via IPC (resolveAskQuestion).
    addToolResult({
      toolName: 'ask-question',
      parameters,
      result: JSON.stringify({
        type: 'ask-question',
        questionId,
        question: parameters.question,
        inputType: parameters.inputType ?? 'single-select',
        options: parameters.options,
        allowFreeform: parameters.allowFreeform ?? true,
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
