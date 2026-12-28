// @vitest-environment node
import { type AddToolResultOptions, askQuestionConfigSchema, toolSchemaToJsonSchema } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';

import { askQuestionDefinition } from '../askQuestion';

async function ask(parameters: Record<string, unknown>, confirm = false, signal?: AbortSignal) {
  const addToolResult = vi.fn<(input: AddToolResultOptions) => void>();
  const yieldToHuman = vi.fn();
  const yieldToSelf = vi.fn();
  const requestApproval = vi.fn().mockResolvedValue('deny');
  const waitForQuestionAnswer = vi.fn();
  await askQuestionDefinition.onResponseComplete?.({
    requestId: 'turn',
    toolConfig: confirm ? { approval: { mode: 'confirm' } } : {},
    toolCall: { found: true, toolId: 'ask-question', parameters, toolCallId: 'call' },
    workflowContext: {
      agent: { id: 'parent' },
      operationSignal: signal,
      runtimeId: 'runtime',
      toolApprovals: { requestApproval },
      questionWaits: { waitForQuestionAnswer },
    },
    addToolResult,
    yieldToHuman,
    yieldToSelf,
  } as never);
  expect(waitForQuestionAnswer).not.toHaveBeenCalled();
  return { addToolResult, yieldToHuman, yieldToSelf, requestApproval };
}

describe('durable ask-question', () => {
  it('shares the Core input fields except the broker timeout and yields a durable text question', async () => {
    const schema = askQuestionDefinition.llmToolSchemas!['ask-question'];
    const { timeoutMs, ...fields } = toolSchemaToJsonSchema(askQuestionConfigSchema).properties as Record<string, unknown>;
    expect(timeoutMs).toBeDefined();
    expect(toolSchemaToJsonSchema(schema).properties).toEqual(fields);
    const { addToolResult, yieldToHuman, yieldToSelf } = await ask({ question: '  Explain?  ' });
    expect(addToolResult).toHaveBeenCalledOnce();
    const [{ result, toolName, parameters }] = addToolResult.mock.calls[0];
    expect(toolName).toBe('ask-question');
    const expected = { question: 'Explain?', inputType: 'text', allowFreeform: true };
    expect(parameters).toEqual(expected);
    expect(JSON.parse(result)).toEqual({ type: 'ask-question', questionId: expect.stringMatching(/^ask-q-/), ...expected });
    expect(yieldToHuman).toHaveBeenCalledOnce();
    expect(addToolResult).toHaveBeenCalledBefore(yieldToHuman);
    expect(yieldToSelf).not.toHaveBeenCalled();
  });

  it.each(['single-select', 'multi-select'])('preserves %s choices and freeform policy', async inputType => {
    const { addToolResult, yieldToHuman } = await ask({ question: 'Pick', inputType, options: [{ label: ' A ', description: 'first' }], allowFreeform: false });
    expect(JSON.parse(addToolResult.mock.calls[0][0].result)).toMatchObject({ inputType, options: [{ label: 'A', description: 'first' }], allowFreeform: false });
    expect(yieldToHuman).toHaveBeenCalledOnce();
  });

  it.each([
    { question: ' ' },
    { timeoutMs: 100 },
    { questionId: 'spoofed' },
    { conversationId: 'other' },
    { inputType: 'single-select' },
    { inputType: 'multi-select', options: [] },
    { inputType: 'single-select', options: [{ label: ' ' }] },
  ])('rejects %j before approval and never enters input-required', async invalid => {
    const { addToolResult, requestApproval, yieldToHuman, yieldToSelf } = await ask({ question: 'Pick', ...invalid }, true);
    expect(addToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'ask-question', isError: true, result: 'invalid_askQuestion_args' }));
    expect(requestApproval).not.toHaveBeenCalled();
    expect(yieldToHuman).not.toHaveBeenCalled();
    expect(yieldToSelf).toHaveBeenCalledOnce();
  });

  it('honours host-bound approval and cancellation before presenting a question', async () => {
    const denied = await ask({ question: 'Approval?' }, true);
    expect(denied.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: 'runtime',
        conversationId: 'parent',
        agentId: 'parent',
        runId: 'turn',
        toolName: 'ask-question',
      }),
      expect.anything(),
    );
    expect(denied.addToolResult).toHaveBeenCalledWith(expect.objectContaining({ isError: true }));
    expect(denied.yieldToHuman).not.toHaveBeenCalled();
    const cancelled = await ask({ question: 'Stop?' }, true, AbortSignal.abort());
    expect(cancelled.requestApproval).not.toHaveBeenCalled();
    expect(cancelled.addToolResult).not.toHaveBeenCalled();
    expect(cancelled.yieldToHuman).not.toHaveBeenCalled();
  });
});
