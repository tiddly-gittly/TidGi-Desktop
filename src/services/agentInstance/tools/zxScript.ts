/**
 * ZX Script Tool — executes zx scripts in the wiki worker context.
 * Uses the existing NativeService.executeZxScript$ infrastructure.
 */
import { container } from '@services/container';
import { t } from '@services/libs/i18n/placeholder';
import { logger } from '@services/libs/log';
import type { INativeService } from '@services/native/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiService } from '@services/wiki/interface';
import type { WikiWorker } from '@services/wiki/wikiWorker';
import { isWikiWorkspace, type IWorkspaceService } from '@services/workspaces/interface';
import type { ToolExecutionResult, ToolHandlerContext } from 'memeloop';
import { firstValueFrom, fromEvent, takeUntil, timeout, toArray } from 'rxjs';
import { z } from 'zod/v4';
import { defineDesktopTool } from './defineToolDefinition';
import { createNativeModelToolDefinitions } from './nativeModelTools';

export const ZxScriptParameterSchema = z.object({
  toolListPosition: z.object({
    targetId: z.string().meta({ title: t('Schema.Common.ToolListPosition.TargetIdTitle'), description: t('Schema.Common.ToolListPosition.TargetId') }),
    position: z.enum(['before', 'after']).meta({ title: t('Schema.Common.ToolListPosition.PositionTitle'), description: t('Schema.Common.ToolListPosition.Position') }),
  }).optional().meta({ title: t('Schema.Common.ToolListPositionTitle'), description: t('Schema.Common.ToolListPosition.Description') }),
  toolResultDuration: z.number().optional().default(1).meta({ title: 'Tool result duration', description: 'Rounds this result stays in context' }),
  defaultTimeoutMs: z.number().int().positive().optional().meta({ title: 'Timeout (ms)', description: 'Optional time limit for scripts' }),
}).meta({ title: 'ZX Script Config', description: 'Configuration for zx script execution tool' });

export type ZxScriptParameter = z.infer<typeof ZxScriptParameterSchema>;

const ZxScriptToolSchema = z.object({
  workspaceName: z.string().min(1).meta({
    title: 'Workspace name',
    description: 'Running local Wiki ID (preferred) or unique name. This does not set the shell working directory.',
  }),
  script: z.string().meta({
    title: 'Script content',
    description: 'Write JavaScript (MJS), not raw shell. Print results with console.log. Only code between /** tw */ separators runs in the separate synchronous $tw context.',
  }),
  fileName: z.string().regex(/^[^/\\:\0]+\.mjs$/iu).default('agent-script.mjs').meta({ title: 'File name', description: 'A plain .mjs filename without a path' }),
}).meta({
  title: 'zx-script',
  description: [
    'Run a one-shot zx script on the computer running TidGi via a running writable Wiki. Each call requires user approval. Runs with host permissions, not in a sandbox.',
    'Use await $`...` for commands installed on this computer and node:fs/promises for local files. Use explicit paths. No interactive terminal.',
    'For SSH, use only the local ssh client and a configured host alias explicitly specified and authorized by the user.',
    'The client, trusted host key and non-interactive authentication must already be configured locally.',
    'Submit one non-interactive SSH command per call for separate approval, using ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes.',
    'If prerequisites are missing, stop. Do not request or handle credentials, change SSH configuration or bypass host key checks.',
  ].join(' '),
  examples: [
    { workspaceName: 'My Wiki', script: 'console.log((await $`node --version`).stdout)' },
    { workspaceName: 'My Wiki', script: '/** tw */\nconsole.log($tw.wiki.getTiddlers().length);\n/** tw */' },
  ],
});

type ScriptContext = ToolHandlerContext<typeof ZxScriptParameterSchema>['agentFrameworkContext'];

interface ScriptTarget {
  id: string;
  worker: WikiWorker;
}

// Core passes input.runId as the response hook's requestId. A local executor
// can also host Device RPC runs, so checking executionPeerId alone is insufficient.
async function isLocalRun(context: ScriptContext, runId: string | undefined) {
  if (!runId || !context.localNodeId) return false;
  const run = await context.runStateStore?.get(runId);
  return run?.runId === runId && run.conversationId === context.agent.id && run.requestPeerId === context.localNodeId &&
    run.state === 'running' && run.cancelRequestedAt === undefined;
}

async function localScriptTargets({ agent, storage, localNodeId, operationSignal }: ScriptContext) {
  const targets = new Map<string, ScriptTarget>();
  if (!localNodeId || !agent?.id) return targets;
  const meta = await storage.getConversationMeta(agent.id, { signal: operationSignal });
  if (meta?.conversationId !== agent.id || meta.executionPeerId !== localNodeId || (meta.lifecycle && meta.lifecycle.state !== 'active')) return targets;

  const workspaces = await container.get<IWorkspaceService>(serviceIdentifier.Workspace).getWorkspacesAsList();
  const wiki = container.get<IWikiService>(serviceIdentifier.Wiki);
  for (const workspace of workspaces ?? []) {
    if (!isWikiWorkspace(workspace) || workspace.isSubWiki || workspace.hibernated || workspace.readOnlyMode) continue;
    const { id, name } = workspace;
    const worker = wiki.getWorker?.(id);
    if (!worker) continue;
    const target = { id, worker };
    targets.set(id, target);
    // A stopped Wiki with the same name must not silently redirect a call.
    if (name && !workspaces.some(other => other.id !== id && (other.name === name || other.id === name))) targets.set(name, target);
  }
  return targets;
}

async function executeZxScript(workspaceId: string, parameters: z.infer<typeof ZxScriptToolSchema>, signal: AbortSignal, timeoutMs?: number): Promise<ToolExecutionResult> {
  const { workspaceName, script, fileName } = parameters;
  const nativeService = container.get<INativeService>(serviceIdentifier.NativeService);
  logger.info('Executing zx script via agent tool', { workspaceName, fileName, scriptLength: script.length });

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
      metadata: { workspaceName },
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
  llmToolSchemas: { 'zx-script': ZxScriptToolSchema },

  async onProcessPrompts({ config, toolConfig, agentFrameworkContext, injectToolList, registerModelTool }) {
    if (toolConfig.enabled === false) return;
    const targets = await localScriptTargets(agentFrameworkContext);
    if (targets.size === 0) return;
    const schema = ZxScriptToolSchema.extend({
      workspaceName: z.enum([...targets.keys()]).meta(ZxScriptToolSchema.shape.workspaceName.meta()!),
    }).meta(ZxScriptToolSchema.meta()!);
    for (const tool of createNativeModelToolDefinitions({ 'zx-script': schema })) registerModelTool(tool, { scriptCallable: true });
    const pos = config.toolListPosition;
    if (!pos?.targetId) return;
    injectToolList({ targetId: pos.targetId, position: pos.position || 'after', toolSchemas: [schema] });
  },

  async onResponseComplete({ config, toolConfig, toolCall, executeToolCall, agentFrameworkContext, requestId, addToolResult, yieldToSelf }) {
    if (!config || toolConfig.enabled === false) return;
    if (!toolCall || !toolCall.found || toolCall.toolId !== 'zx-script') return;
    if (agentFrameworkContext.operationSignal?.aborted) return;
    const name = toolCall.parameters.workspaceName;
    const target = toolConfig.approval?.mode === 'confirm' && !toolConfig.approval.allowPatterns?.length &&
      typeof name === 'string' && await isLocalRun(agentFrameworkContext, requestId) && (await localScriptTargets(agentFrameworkContext)).get(name);
    if (!target) {
      addToolResult({
        toolName: 'zx-script',
        parameters: toolCall.parameters,
        result: 'zx-script requires a confirmed local run and a running writable Wiki. Specify the Wiki ID.',
        isError: true,
      });
      yieldToSelf();
      return;
    }
    await executeToolCall('zx-script', async (parameters, signal) => {
      // Do not transfer approval across a peer change, rename or worker restart.
      if (!await isLocalRun(agentFrameworkContext, requestId)) return { success: false, error: 'The local run is no longer active.' };
      const current = (await localScriptTargets(agentFrameworkContext)).get(parameters.workspaceName);
      if (current?.id !== target.id || current.worker !== target.worker) {
        return { success: false, error: 'The local Wiki execution target changed during approval.' };
      }
      return executeZxScript(current.id, parameters, signal, config.defaultTimeoutMs);
    });
  },
});
