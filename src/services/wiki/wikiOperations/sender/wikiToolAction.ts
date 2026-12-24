import type { BrowserWikiAction } from '@services/agentInstance/wikiExtensions/toolsWorker';

// wikiOperationInBrowser is also exposed over IPC. Only a main-process object
// created after consent and worker validation can carry this one-use permission.
const pending = new WeakMap<object, { payload: BrowserWikiAction; signal?: AbortSignal }>();

export function permitWikiToolAction(payload: BrowserWikiAction, signal?: AbortSignal): object {
  const permit = {};
  pending.set(permit, { payload, signal });
  return permit;
}

export function takeWikiToolAction(workspaceId: string, permit: object): BrowserWikiAction {
  const request = pending.get(permit);
  pending.delete(permit);
  if (!request || request.payload.variables.workspaceId !== workspaceId) throw new Error('Wiki action not authorized for this workspace');
  request.signal?.throwIfAborted();
  return request.payload;
}
