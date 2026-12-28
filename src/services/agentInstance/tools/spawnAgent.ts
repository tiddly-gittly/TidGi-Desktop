import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import { type AgentDelegateParameters, agentDelegateToolSchema, type ConversationMessageCursor, formatAgentDelegatePrompt, parseBackground, RUN_CHILD_AGENT_ID } from 'memeloop';
import { z } from 'zod/v4';
import { initialConversationTitle } from '../conversationTitle';
import type { IAgentInstanceService } from '../interface';
import { defineDesktopTool } from './defineToolDefinition';

const RunChildAgentParameterSchema = z.object({
  toolResultDuration: z.number().optional().default(2).meta({ title: 'Tool result duration', description: 'Rounds sub-agent result stays in context' }),
  defaultTimeoutMs: z.number().int().positive().optional().meta({ title: 'Timeout (ms)', description: 'Optional time limit for this sub-agent' }),
}).meta({ title: 'Run Child Agent Config', description: 'Configuration for delegated work' });

// A later turn can already have filled the latest page. Within the delegated turn,
// never fall back past a tool call or an incomplete response to an earlier draft.
async function readFinalAnswer(service: IAgentInstanceService, conversationId: string, turnId: string) {
  let before: ConversationMessageCursor | undefined;
  let expectedRevision: string | undefined;
  do {
    const page = await service.getAgentStorageFullContentMessagePage(conversationId, {
      limit: 50,
      maxBytes: 256 * 1024,
      direction: 'backward',
      before,
      expectedRevision,
    });
    if (page.reset) throw new Error('Child conversation changed while reading its answer');
    const last = page.items.findLast(message => message.turnId === turnId && !message.hidden);
    if (last) {
      if (
        last.role !== 'assistant' || last.toolCalls?.length || last.parts?.some(part => part.type === 'tool-call') ||
        last.metadata?.containsToolCall || last.metadata?.isComplete === false || last.metadata?.isError || last.metadata?.transientStream
      ) return;
      return last;
    }
    before = page.hasMoreBefore ? page.startCursor : undefined;
    expectedRevision = page.revision;
  } while (before);
}

/** Both the desktop tool and Core's detached workflow runner need a durable user-rooted turn. */
export async function runDesktopChildTurn(
  service: IAgentInstanceService,
  input: { conversationId: string; profileId: string; prompt: string; signal?: AbortSignal; runId?: string },
) {
  const { conversationId, profileId, prompt, signal, runId = crypto.randomUUID() } = input;
  signal?.throwIfAborted();
  const terminal = await service.executeLocalAgentMessage({
    target: { kind: 'local' },
    provenance: {
      conversationId,
      definitionId: profileId,
      requestId: `${runId}:child:request`,
      turnId: `${runId}:child:turn`,
    },
    message: prompt,
  }, { signal });
  if (terminal.state !== 'completed') throw new Error(`Child run ${terminal.state}`);
  const answer = await readFinalAnswer(service, conversationId, terminal.turnId);
  if (!answer) throw new Error(`No final answer for child turn ${terminal.turnId}`);
  return { terminal, answer };
}

async function runChild(
  service: IAgentInstanceService,
  definitionId: string,
  parameters: AgentDelegateParameters,
  signal: AbortSignal,
  timeoutMs?: number,
  background?: { taskId: string; childConversationId: string },
) {
  signal.throwIfAborted();
  const child = await service.createAgent(definitionId, {
    ...(background && { id: background.childConversationId }),
    isUserInitiated: false,
    initialTitle: initialConversationTitle(parameters.prompt),
  });
  const { terminal, answer } = await runDesktopChildTurn(service, {
    conversationId: child.id,
    profileId: definitionId,
    runId: background?.taskId,
    prompt: formatAgentDelegatePrompt(parameters),
    signal: timeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : signal,
  });
  // Bound the text, not the JSON envelope: keep the reference usable for long answers.
  const text = Array.from(answer.content);
  const summary = text.length > 2_000 ? `${text.slice(0, 1_999).join('')}…` : answer.content;
  return { child, terminal, answer, summary };
}

export const runChildAgentDefinition = defineDesktopTool({
  toolId: RUN_CHILD_AGENT_ID,
  displayName: 'Run Child Agent',
  description: 'Delegate one task to a new child conversation',
  configSchema: RunChildAgentParameterSchema,
  llmToolSchemas: { [RUN_CHILD_AGENT_ID]: agentDelegateToolSchema },

  async onResponseComplete({ toolCall, executeToolCall, workflowContext, config, requestId }) {
    if (!toolCall?.found || toolCall.toolId !== RUN_CHILD_AGENT_ID) return;
    if (workflowContext.operationSignal?.aborted) return;

    await executeToolCall(RUN_CHILD_AGENT_ID, async (parameters, signal) => {
      try {
        signal.throwIfAborted();
        const { agent, backgroundTasks } = workflowContext;
        const background = parseBackground(parameters.background);
        if (!backgroundTasks && parameters.background) throw new Error('Background tasks are unavailable');
        const service = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
        const definitionId = parameters.profileId ?? (agent.agentDefId?.trim() || (await service.getAgentMetadata(agent.id))?.agentDefId?.trim());
        if (!definitionId) throw new Error(`Parent conversation ${agent.id} has no agent definition; supply profileId`);
        signal.throwIfAborted();
        const timeoutMs = config?.defaultTimeoutMs;
        if (background && backgroundTasks) {
          // Allocate identity only. A rejected or replayed registration must not create another child.
          const childConversationId = crypto.randomUUID();
          const receipt = await backgroundTasks.start({
            conversationId: agent.id,
            runId: requestId,
            toolCallId: toolCall.toolCallId,
            kind: 'agent',
            label: initialConversationTitle(parameters.prompt),
            background,
            childConversationId,
            signal,
          }, async ({ taskId, signal: taskSignal }) => {
            const { answer, summary } = await runChild(service, definitionId, parameters, taskSignal, timeoutMs, { taskId, childConversationId });
            return { ok: true, summary, detailRef: answer.messageId };
          });
          const { taskId, revision, state } = receipt;
          return { success: true, data: JSON.stringify({ taskId, revision, state, resourceRef: receipt.childConversationId }) };
        }

        const { child, terminal, answer, summary } = await runChild(service, definitionId, parameters, signal, timeoutMs);
        const persisted = await service.getAgentMetadata(child.id);
        const conversationReference = {
          conversationId: child.id,
          title: persisted?.name || child.name || initialConversationTitle(parameters.prompt),
          messageId: answer.messageId,
        };
        return {
          success: true,
          data: JSON.stringify({ summary, conversationRef: conversationReference }),
          metadata: { childAgentId: child.id, state: terminal.state, turnId: terminal.turnId },
        };
      } catch (error) {
        return { success: false, error: `Failed to run child agent: ${error instanceof Error ? error.message : String(error)}` };
      }
    });
  },
});
