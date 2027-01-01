import { upgradeToolExclusions, type WorkflowContext } from 'memeloop';
import { createTerminalReceiptReader, createTerminalRestartWork, registerTerminalTools, type RegisterTerminalToolsOptions, TerminalSessionManager } from 'memeloop-cli/terminal';
import { resolveConversationFolder } from '../tools/conversationFolder';
import type { MemeLoopDesktopToolRegistry } from './toolRegistry';

/** The main process owns one terminal manager. Preview contexts must never create another one. */
export function registerDesktopTerminal(registry: MemeLoopDesktopToolRegistry, context: WorkflowContext) {
  const { backgroundTasks, storage, localNodeId } = context;
  if (!backgroundTasks || !localNodeId) return () => {};
  const manager = new TerminalSessionManager();
  const options = {
    backgroundTasks,
    storage,
    nodeId: localNodeId,
    logger: context.logger,
    resolveFolder: resolveConversationFolder,
  } satisfies RegisterTerminalToolsOptions;
  const dispose = registerTerminalTools({ registerOwnedTool: registry.registerManagedTerminalTool.bind(registry) }, manager, options);
  backgroundTasks.bindHost({
    readReceipt: createTerminalReceiptReader(storage),
    restart: async task => {
      if (!task.restart || !registry.canCallFromScript('terminal-start')) return;
      const meta = await storage.getConversationMeta(task.conversationId);
      if (!meta?.definitionId || (meta.lifecycle && meta.lifecycle.state !== 'active')) return;
      const definition = await context.resolveAgentDefinition?.(meta.definitionId, { conversationId: task.conversationId });
      if (!definition || upgradeToolExclusions([...definition.toolPolicy?.disabledTools ?? [], ...meta.disabledTools ?? []]).includes('terminal-start')) return;
      return createTerminalRestartWork(manager, options, task);
    },
  });
  return dispose;
}
