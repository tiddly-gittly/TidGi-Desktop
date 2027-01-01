import { z } from 'zod/v4';
import { defineDesktopTool } from './defineToolDefinition';
import { resolveWiki } from './wikiWorkspace';

const toolId = 'wiki-invoke-tiddler';
const description = 'Run an action tiddler by exact title in a writable Desktop Wiki. For published catalog actions use wiki-run-action instead.';
const parameters = z.strictObject({
  workspaceId: z.string().min(1).regex(/\S/u).optional().describe('Wiki workspace ID. Omit to use the conversation’s Wiki.'),
  title: z.string().min(1).regex(/\S/u).describe('Exact title of the action tiddler.'),
  variables: z.record(z.string(), z.string()).optional().describe('String variables passed to the action.'),
}).meta({ title: toolId, description });

/** Invoking arbitrary local tiddlers is a separate grant from both Wiki edits and published actions. */
export const wikiInvokeTiddlerDefinition = defineDesktopTool({
  toolId,
  displayName: 'Run a Wiki action tiddler',
  description,
  configSchema: z.object({}),
  llmToolSchemas: { [toolId]: parameters },
  async onResponseComplete({ toolCall, executeToolCall, workflowContext, requestId }) {
    if (!toolCall?.found || toolCall.toolId !== toolId || workflowContext.operationSignal?.aborted) return;
    await executeToolCall(toolId, async ({ workspaceId, title, variables = {} }, signal) => {
      const { workspace, wiki } = await resolveWiki(workspaceId, {
        signal,
        conversationId: workflowContext.agent.id,
        runId: requestId,
        toolCallId: toolCall.toolCallId,
      }, 'write');
      if (!wiki) throw new Error('Actions require an explicitly selected Desktop Wiki.');
      await wiki.wikiOperationInServer('invokeActionString', workspace.id, [title, variables], signal);
      return { success: true, data: JSON.stringify({ workspaceId: workspace.id, title, invoked: true }) };
    });
  },
});
