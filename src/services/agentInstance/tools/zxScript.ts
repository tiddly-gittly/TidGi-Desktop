/**
 * ZX Script Tool — executes zx scripts in the wiki worker context.
 * Uses the existing NativeService.executeZxScript$ infrastructure.
 */
import { container } from '@services/container';
import { t } from '@services/libs/i18n/placeholder';
import { logger } from '@services/libs/log';
import type { INativeService } from '@services/native/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWorkspaceService } from '@services/workspaces/interface';
import type { ToolExecutionResult } from 'memeloop';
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
  defaultTimeoutMs: z.number().int().positive().default(30000).meta({ title: 'Default timeout (ms)', description: 'Default execution timeout for scripts' }),
}).meta({ title: 'ZX Script Config', description: 'Configuration for zx script execution tool' });

export type ZxScriptParameter = z.infer<typeof ZxScriptParameterSchema>;

const ZxScriptToolSchema = z.object({
  workspaceName: z.string().meta({ title: 'Workspace name', description: 'Wiki workspace name or ID (scripts execute in the context of this workspace)' }),
  script: z.string().meta({
    title: 'Script content',
    description: 'MJS running in zx by default. Print results with console.log. Only code between /** tw */ separators runs in the separate synchronous $tw context.',
  }),
  fileName: z.string().regex(/^[^/\\:\0]+\.mjs$/iu).default('agent-script.mjs').meta({ title: 'File name', description: 'A plain .mjs filename without a path' }),
}).meta({
  title: 'zx-script',
  description:
    'Execute a zx script in the wiki worker context. The script can access the TiddlyWiki $tw object and standard zx APIs. Use this for automation tasks like file operations, shell commands, or data processing. Requires user approval.',
  examples: [
    { workspaceName: 'My Wiki', script: '/** tw */\nconsole.log($tw.wiki.getTiddlers().length);\n/** tw */' },
  ],
});

async function executeZxScript(parameters: z.infer<typeof ZxScriptToolSchema>, signal: AbortSignal, timeoutMs: number): Promise<ToolExecutionResult> {
  const { workspaceName, script, fileName } = parameters;
  const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
  const nativeService = container.get<INativeService>(serviceIdentifier.NativeService);

  const workspaces = await workspaceService.getWorkspacesAsList();
  const target = workspaces.find(ws => ws.name === workspaceName || ws.id === workspaceName);
  if (!target) {
    return { success: false, error: `Workspace "${workspaceName}" not found. Available: ${workspaces.map(w => w.name).join(', ')}` };
  }

  logger.info('Executing zx script via agent tool', { workspaceName, fileName, scriptLength: script.length });

  try {
    signal.throwIfAborted();
    const deadlineAt = Date.now() + timeoutMs;
    const output$ = nativeService.executeZxScript$({ fileContent: script, fileName }, target.id, { mode: 'tool', deadlineAt });
    const outputLines = await firstValueFrom(output$.pipe(takeUntil(fromEvent(signal, 'abort')), toArray(), timeout({ first: new Date(deadlineAt) })));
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
  description: 'Execute zx scripts in wiki worker context for automation',
  configSchema: ZxScriptParameterSchema,
  llmToolSchemas: { 'zx-script': ZxScriptToolSchema },

  onProcessPrompts({ config, toolConfig, injectToolList, registerModelTool }) {
    if (toolConfig.enabled === false) return;
    for (const tool of createNativeModelToolDefinitions({ 'zx-script': ZxScriptToolSchema })) registerModelTool(tool);
    const pos = config.toolListPosition;
    if (!pos?.targetId) return;
    injectToolList({ targetId: pos.targetId, position: pos.position || 'after' });
  },

  async onResponseComplete({ config, toolConfig, toolCall, executeToolCall, agentFrameworkContext }) {
    if (!config || toolConfig.enabled === false) return;
    if (!toolCall || !toolCall.found || toolCall.toolId !== 'zx-script') return;
    if (agentFrameworkContext.operationSignal?.aborted) return;
    await executeToolCall('zx-script', (parameters, signal) => executeZxScript(parameters, signal, config.defaultTimeoutMs));
  },
});
