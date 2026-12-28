/**
 * ZX Script Tool — executes zx scripts in the wiki worker context.
 * Uses the existing NativeService.executeZxScript$ infrastructure.
 */
import { container } from '@services/container';
import { logger } from '@services/libs/log';
import type { INativeService } from '@services/native/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiService } from '@services/wiki/interface';
import type { WikiWorker } from '@services/wiki/wikiWorker';
import { isWikiWorkspace, type IWorkspaceService, WorkspaceType } from '@services/workspaces/interface';
import type { ToolExecutionResult, ToolHandlerContext } from 'memeloop';
import { firstValueFrom, fromEvent, takeUntil, timeout, toArray } from 'rxjs';
import { z } from 'zod/v4';
import { defineDesktopTool } from './defineToolDefinition';
import { createNativeModelToolDefinitions } from './nativeModelTools';

export const ZxScriptParameterSchema = z.object({
  toolResultDuration: z.number().optional().default(1).meta({ title: 'Tool result duration', description: 'Rounds this result stays in context' }),
  defaultTimeoutMs: z.number().int().positive().optional().meta({ title: 'Timeout (ms)', description: 'Optional time limit for scripts' }),
}).meta({ title: 'ZX Script Config', description: 'Configuration for zx script execution tool' });

export type ZxScriptParameter = z.infer<typeof ZxScriptParameterSchema>;

const ZxScriptToolSchema = z.strictObject({
  workspaceId: z.string().min(1).meta({
    title: 'Wiki workspace ID',
    description: 'Use the exact ID of a running, writable local Wiki from the allowed list, not its title. This does not set the shell working directory.',
  }),
  script: z.string().meta({
    title: 'Script content',
    description: 'Write JavaScript (MJS), not raw shell. Print results with console.log. Only code between /** tw */ separators runs in the separate synchronous $tw context.',
  }),
  fileName: z.string().regex(/^[^/\\:\0]+\.mjs$/iu).default('agent-script.mjs').meta({ title: 'File name', description: 'A plain .mjs filename without a path' }),
}).meta({
  title: 'host-run-zx',
  description: [
    'Run a one-shot zx script on the computer running TidGi. Use wiki-list-workspaces to match titles to allowed workspaceId values. Each call requires user approval.',
    'Runs with host permissions, not in a sandbox.',
    'Use await $`...` for commands installed on this computer and node:fs/promises for local files. Use explicit paths. No interactive terminal.',
    'For SSH, use only the local ssh client and a configured host alias explicitly specified and authorized by the user.',
    'The client, trusted host key and non-interactive authentication must already be configured locally.',
    'Submit one non-interactive SSH command per call for separate approval, using ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes.',
    'If prerequisites are missing, stop. Do not request or handle credentials, change SSH configuration or bypass host key checks.',
  ].join(' '),
});

type ScriptContext = ToolHandlerContext<typeof ZxScriptParameterSchema>['workflowContext'];

// Core passes input.runId as the response hook's requestId. A local executor
// can also host Device RPC runs, so checking executionPeerId alone is insufficient.
async function isLocalRun(context: ScriptContext, runId: string | undefined) {
  if (!runId || !context.localNodeId) return false;
  const run = await context.runStateStore?.get(runId);
  return run?.runId === runId && run.conversationId === context.agent.id && run.requestPeerId === context.localNodeId &&
    run.state === 'running' && run.cancelRequestedAt === undefined;
}

async function localScriptTargets({ agent, storage, localNodeId, operationSignal }: ScriptContext) {
  const targets = new Map<string, WikiWorker>();
  if (!localNodeId || !agent?.id) return targets;
  const meta = await storage.getConversationMeta(agent.id, { signal: operationSignal });
  if (meta?.conversationId !== agent.id || meta.executionPeerId !== localNodeId || (meta.lifecycle && meta.lifecycle.state !== 'active')) return targets;

  const workspaces = await container.get<IWorkspaceService>(serviceIdentifier.Workspace).getWorkspacesAsList();
  const wiki = container.get<IWikiService>(serviceIdentifier.Wiki);
  for (const workspace of workspaces ?? []) {
    if (!isWikiWorkspace(workspace) || workspace.isSubWiki || workspace.hibernated || workspace.readOnlyMode || workspace.workspaceType === WorkspaceType.html) continue;
    const worker = wiki.getWorker?.(workspace.id);
    if (worker) targets.set(workspace.id, worker);
  }
  return targets;
}

async function executeZxScript(parameters: z.infer<typeof ZxScriptToolSchema>, signal: AbortSignal, timeoutMs?: number): Promise<ToolExecutionResult> {
  const { workspaceId, script, fileName } = parameters;
  const nativeService = container.get<INativeService>(serviceIdentifier.NativeService);
  logger.info('Executing zx script via agent tool', { workspaceId, fileName, scriptLength: script.length });

  try {
    signal.throwIfAborted();
    const deadlineAt = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    const output$ = nativeService.executeZxScript$({ fileContent: script, fileName }, workspaceId, { mode: 'tool', deadlineAt });
    const lines$ = output$.pipe(takeUntil(fromEvent(signal, 'abort')), toArray());
    const outputLines = await firstValueFrom(deadlineAt === undefined ? lines$ : lines$.pipe(timeout({ first: new Date(deadlineAt) })));
    signal.throwIfAborted();
    const output = outputLines.join('\n').trim();

    return {
      success: true,
      data: output || '(script completed with no output)',
      metadata: { workspaceId },
    };
  } catch (error) {
    return { success: false, error: `Script execution failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export const zxScriptDefinition = defineDesktopTool({
  toolId: 'zxScript',
  displayName: 'ZX Script',
  description: 'Run individually approved zx scripts on the TidGi computer for local commands, files and preconfigured non-interactive SSH via the local client',
  configSchema: ZxScriptParameterSchema,
  llmToolSchemas: { 'host-run-zx': ZxScriptToolSchema },

  async onProcessPrompts({ workflowContext, registerModelTool }) {
    const targets = await localScriptTargets(workflowContext);
    if (targets.size === 0) return;
    const ids = [...targets.keys()];
    const schema = ZxScriptToolSchema.extend({
      workspaceId: z.enum(ids).meta(ZxScriptToolSchema.shape.workspaceId.meta()!),
    }).meta({
      ...ZxScriptToolSchema.meta(),
      examples: [
        { workspaceId: ids[0], script: 'console.log((await $`node --version`).stdout)' },
        { workspaceId: ids[0], script: '/** tw */\nconsole.log($tw.wiki.getTiddlers().length);\n/** tw */' },
      ],
    });
    for (const tool of createNativeModelToolDefinitions({ 'host-run-zx': schema })) registerModelTool(tool, { scriptCallable: true });
  },

  async onResponseComplete({ config, toolConfig, toolCall, executeToolCall, workflowContext, requestId, addToolResult, yieldToSelf }) {
    if (!config) return;
    if (!toolCall || !toolCall.found || toolCall.toolId !== 'host-run-zx') return;
    if (workflowContext.operationSignal?.aborted) return;
    const { workspaceId } = toolCall.parameters;
    const target = toolConfig.approval?.mode === 'confirm' && !toolConfig.approval.allowPatterns?.length &&
      typeof workspaceId === 'string' && await isLocalRun(workflowContext, requestId) && (await localScriptTargets(workflowContext)).get(workspaceId);
    if (!target) {
      addToolResult({
        toolName: 'host-run-zx',
        parameters: toolCall.parameters,
        result: 'host-run-zx requires a confirmed local run and a running writable Wiki. Specify an allowed workspaceId, not a title.',
        isError: true,
      });
      yieldToSelf();
      return;
    }
    await executeToolCall('host-run-zx', async (parameters, signal) => {
      // An approval belongs to this local run, exact workspace ID and worker instance.
      if (!await isLocalRun(workflowContext, requestId)) return { success: false, error: 'The local run is no longer active.' };
      if (parameters.workspaceId !== workspaceId || (await localScriptTargets(workflowContext)).get(workspaceId) !== target) {
        return { success: false, error: 'The local Wiki execution target changed during approval.' };
      }
      return executeZxScript(parameters, signal, config.defaultTimeoutMs);
    });
  },
});
