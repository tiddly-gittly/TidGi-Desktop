import { WikiChannel } from '@/constants/channels';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiService } from '@services/wiki/interface';
import { permitWikiToolAction } from '@services/wiki/wikiOperations/sender/wikiToolAction';
import type { WikiWorker } from '@services/wiki/wikiWorker';
import { isWikiWorkspace, type IWorkspaceService } from '@services/workspaces/interface';
import { runScript, type ScriptTools, type ScriptToolSource } from 'memeloop/scripts';
import { randomUUID } from 'node:crypto';

/** The registry can persist this snapshot. Neither source nor a callable module path crosses discovery. */
export interface WikiToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown> & { type: 'object' };
  revision: string;
  location: 'wiki' | 'client';
  title: string;
  source?: ScriptToolSource;
  /** Present on native ai-tool modules, including those with language "und". */
  language?: string;
}

export interface WikiHookDescriptor {
  title: string;
  point: string;
  revision: string;
}

/** Look up the already running owner only. Never wake a workspace for a hook. */
async function hookOwner(workspaceId: string) {
  const wiki = container.get<IWikiService>(serviceIdentifier.Wiki);
  const worker = wiki.getWorker(workspaceId);
  if (!worker) return;
  const workspace = await container.get<IWorkspaceService>(serviceIdentifier.Workspace).get(workspaceId);
  if (
    !workspace || workspace.id !== workspaceId || !isWikiWorkspace(workspace) || workspace.isSubWiki ||
    workspace.hibernated || wiki.getWorker(workspaceId) !== worker
  ) return;
  return { worker, readOnly: workspace.readOnlyMode };
}

export async function listWikiHooks(workspaceId: string): Promise<WikiHookDescriptor[]> {
  const owner = await hookOwner(workspaceId);
  return owner && !owner.readOnly ? await owner.worker.listWikiHooks() : [];
}

export async function executeWikiHook(workspaceId: string, descriptor: WikiHookDescriptor, input: unknown, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  const owner = await hookOwner(workspaceId);
  if (!owner) throw new Error('rpc_resource_not_found');
  if (owner.readOnly) throw new Error('rpc_permission_denied');
  return await runWorkerCall(owner.worker, signal, callId => owner.worker.runWikiHook(callId, descriptor, input));
}

export async function listWikiTools(workspaceId: string): Promise<WikiToolDescriptor[]> {
  const worker = container.get<IWikiService>(serviceIdentifier.Wiki).getWorker(workspaceId);
  return worker ? await worker.listWikiTools() : [];
}

export async function runWorkerCall<T>(worker: WikiWorker, signal: AbortSignal | undefined, invoke: (callId: string) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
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
  try {
    const result = await Promise.race([invoke(callId), cancelled.promise]);
    signal?.throwIfAborted();
    return result;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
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
  const response = await runWorkerCall(worker, signal, callId => worker.runWikiTool(callId, descriptor, input));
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
