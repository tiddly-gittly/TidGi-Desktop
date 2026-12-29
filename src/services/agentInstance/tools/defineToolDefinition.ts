import { evaluateApproval, type ToolDefinition, type ToolSchema } from 'memeloop';
import { createNativeModelToolDefinitions } from './nativeModelTools';

/** Core invokes this hook only for a bound tool. Dynamic hooks own discovery, including the decision to expose nothing. */
export function defineDesktopTool<
  TConfigSchema extends ToolSchema,
  TLLMToolSchemas extends Record<string, ToolSchema> = Record<string, ToolSchema>,
>(definition: ToolDefinition<TConfigSchema, TLLMToolSchemas>): ToolDefinition<TConfigSchema, TLLMToolSchemas> {
  const { llmToolSchemas } = definition;
  if (!llmToolSchemas || definition.onProcessPrompts) return definition;
  return {
    ...definition,
    onProcessPrompts({ registerModelTool }) {
      // Resolve language per request. The original parsers still validate calls in both disclosure modes.
      for (const tool of createNativeModelToolDefinitions(llmToolSchemas)) registerModelTool(tool);
    },
  };
}

type DirectCallContext = Pick<
  Parameters<NonNullable<ToolDefinition['onResponseComplete']>>[0],
  'toolConfig' | 'toolCall' | 'workflowContext' | 'requestId' | 'addToolResult' | 'yieldToSelf'
>;

/** Dynamic MCP calls and turn-ending tools cannot use executeToolCall, which owns static tool approval and always continues the loop. */
export async function approveDirectToolCall(context: DirectCallContext, parameters: Record<string, unknown>, formerNames: readonly string[] = []): Promise<boolean> {
  const { toolCall, toolConfig, workflowContext, requestId } = context;
  if (!toolCall?.found) return false;
  const approval = toolConfig.approval;
  const { toolId: toolName, originalText } = toolCall;
  const { toolApprovals, runtimeId, operationSignal } = workflowContext;
  let decision = evaluateApproval(approval, toolName, parameters);
  // A renamed MCP tool must still respect old denials, never inherit old grants.
  if (approval?.denyPatterns?.length && formerNames.some(name => evaluateApproval(approval, name, parameters) === 'deny')) decision = 'deny';
  if (decision === 'pending' && toolApprovals && runtimeId && requestId) {
    const conversationId = workflowContext.agent.id;
    decision = await toolApprovals.requestApproval({
      approvalId: `approval-${crypto.randomUUID()}`,
      runtimeId,
      runId: requestId,
      conversationId,
      agentId: conversationId,
      toolName,
      parameters,
      originalText,
      created: new Date(),
    }, { timeoutMs: approval?.timeoutMs ?? 60_000, signal: operationSignal });
  }
  if (operationSignal?.aborted) return false;
  if (decision === 'allow') return true;
  context.addToolResult({ toolName, parameters, result: 'Tool execution denied.', isError: true, duration: 2 });
  context.yieldToSelf();
  return false;
}
