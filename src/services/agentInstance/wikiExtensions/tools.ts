import { WikiChannel } from '@/constants/channels';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiService } from '@services/wiki/interface';
import { permitWikiToolAction } from '@services/wiki/wikiOperations/sender/wikiToolAction';
import { runScript, type ScriptTools } from 'memeloop/scripts';
import { randomUUID } from 'node:crypto';

/** The registry can persist this snapshot. Neither source nor a callable module path crosses discovery. */
export interface WikiToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown> & { type: 'object' };
  revision: string;
  location: 'wiki' | 'client';
  title: string;
}

export async function listWikiTools(workspaceId: string): Promise<WikiToolDescriptor[]> {
  const wiki = container.get<IWikiService>(serviceIdentifier.Wiki);
  return await wiki.wikiOperationInServer('listWikiTools', workspaceId, []);
}

export async function executeWikiTool(
  workspaceId: string,
  descriptor: WikiToolDescriptor,
  input: Record<string, unknown>,
  signal?: AbortSignal,
  tools?: ScriptTools,
): Promise<unknown> {
  signal?.throwIfAborted();
  const wiki = container.get<IWikiService>(serviceIdentifier.Wiki);
  const worker = wiki.getWorker(workspaceId);
  if (!worker) throw new Error('rpc_resource_not_found');
  const callId = randomUUID();
  const cancelled = Promise.withResolvers<never>();
  // AbortSignal cannot cross the utility-process RPC. Cancel only this invocation.
  const cancel = () => {
    cancelled.reject(signal?.reason);
    void worker.cancelWikiTool(callId).catch(() => {
      // The owning worker may already have stopped.
    });
  };
  signal?.addEventListener('abort', cancel, { once: true });
  let response;
  try {
    response = await Promise.race([worker.runWikiTool(callId, descriptor, input), cancelled.promise]);
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
  signal?.throwIfAborted();
  if (response.location === 'wiki') return response.value;
  if (wiki.getWorker(workspaceId) !== worker) throw new Error('rpc_resource_not_found');
  if (response.kind === 'action') {
    const permit = permitWikiToolAction(response.payload, signal);
    const result = await wiki.wikiOperationInBrowser(WikiChannel.executeWikiToolAction, workspaceId, [permit]);
    signal?.throwIfAborted();
    if (result !== null && typeof result !== 'string') throw new Error('Missing Wiki action result');
    await wiki.waitForPendingSaves(workspaceId);
    signal?.throwIfAborted();
    if (wiki.getWorker(workspaceId) !== worker) throw new Error('Wiki worker changed while saving');
    return result;
  }
  // Use the exact input validated in the worker, not a possibly mutated caller object.
  return await runScript({ script: response.script, input: response.input, signal, tools });
}
