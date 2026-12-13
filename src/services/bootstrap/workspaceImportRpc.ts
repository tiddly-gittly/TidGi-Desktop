import { getTidGiAuthHeaderWithToken } from '@/constants/auth';
import type { IWikiWorkspace, IWorkspaceService } from '@services/workspaces/interface';
import { isWikiWorkspace } from '@services/workspaces/interface';
import { WorkspaceType } from '@services/workspaces/workspaceType';
import { deviceConnectionGrantAllowsRpc, type DeviceRpcHandler, parseWorkspaceImportRpcParameters, WORKSPACE_IMPORT_RPC_METHODS } from 'memeloop/device-network';

export { WORKSPACE_IMPORT_RPC_METHODS } from 'memeloop/device-network';

type WorkspaceImportUnavailableReason = 'http-api-disabled' | 'hibernated' | 'token-not-configured';

export interface ImportableWorkspaceSummary {
  workspaceId: string;
  workspaceName: string;
  syncType: 'git' | 'html';
  available: boolean;
  reason?: WorkspaceImportUnavailableReason;
}

/** Matches the existing Desktop QR payload consumed by Mobile's parseImportQRCode. */
export interface WorkspaceImportQRData {
  baseUrl: string;
  workspaceId: string;
  workspaceName: string;
  token?: string;
  tokenAuthHeaderName?: string;
  tokenAuthHeaderValue?: string;
  subWorkspaces?: Array<{ id: string; name: string; mainWikiID: string }>;
  syncType?: 'html';
  htmlUrl?: string;
  readOnly?: boolean;
}

export interface DesktopWorkspaceImportRpcOptions {
  workspaceService: Pick<IWorkspaceService, 'getWorkspacesAsList' | 'get' | 'getSubWorkspacesAsList'>;
  authorize: (request: Parameters<DeviceRpcHandler>[0]) => Promise<boolean>;
  getBaseUrl: (workspace: IWikiWorkspace, request: Parameters<DeviceRpcHandler>[0]) => Promise<string>;
  getUserName: (workspace: IWikiWorkspace) => Promise<string>;
}

function summary(workspace: IWikiWorkspace): ImportableWorkspaceSummary {
  const reason = !workspace.enableHTTPAPI
    ? 'http-api-disabled'
    : workspace.hibernated
    ? 'hibernated'
    : workspace.tokenAuth && !workspace.authToken
    ? 'token-not-configured'
    : undefined;
  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    syncType: workspace.workspaceType === WorkspaceType.html ? 'html' : 'git',
    available: reason === undefined,
    ...(reason ? { reason } : {}),
  };
}

function remoteBaseUrl(value: string): string {
  const url = new URL(value);
  if (
    !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]'].includes(url.hostname)
  ) {
    throw new Error('workspace_import_no_network_address');
  }
  return url.origin;
}

/** The same authenticated device RPC stream; never publishes credentials in discovery metadata. */
export function createDesktopWorkspaceImportRpcHandler(options: DesktopWorkspaceImportRpcOptions, next: DeviceRpcHandler): DeviceRpcHandler {
  return async request => {
    if (request.method !== WORKSPACE_IMPORT_RPC_METHODS.list && request.method !== WORKSPACE_IMPORT_RPC_METHODS.getImportData) return next(request);
    const authorize = async () => {
      request.signal?.throwIfAborted();
      if ((request.presentedGrant && !deviceConnectionGrantAllowsRpc(request.presentedGrant, { method: request.method })) || !await options.authorize(request)) {
        throw new Error('rpc_permission_denied:' + request.method);
      }
      request.signal?.throwIfAborted();
    };
    await authorize();
    const parameters = parseWorkspaceImportRpcParameters(request.method, request.parameters);
    let result: { version: 1; workspaces: ImportableWorkspaceSummary[] } | WorkspaceImportQRData;
    if (request.method === WORKSPACE_IMPORT_RPC_METHODS.list) {
      const workspaces = (await options.workspaceService.getWorkspacesAsList())
        .filter((workspace): workspace is IWikiWorkspace => isWikiWorkspace(workspace) && !workspace.isSubWiki)
        .map(summary);
      result = { version: 1, workspaces };
    } else {
      const workspace = await options.workspaceService.get(parameters.workspaceId!);
      if (!workspace || !isWikiWorkspace(workspace) || workspace.isSubWiki) throw new Error('workspace_import_not_found');
      const entry = summary(workspace);
      if (entry.reason) throw new Error('workspace_import_unavailable:' + entry.reason);
      const baseUrl = remoteBaseUrl(await options.getBaseUrl(workspace, request));
      const authentication = workspace.tokenAuth && workspace.authToken
        ? {
          tokenAuthHeaderName: getTidGiAuthHeaderWithToken(workspace.authToken),
          tokenAuthHeaderValue: await options.getUserName(workspace),
        }
        : {};
      const common = { baseUrl, workspaceId: workspace.id, workspaceName: workspace.name, ...authentication };
      if (entry.syncType === 'html') {
        result = { ...common, syncType: 'html', htmlUrl: baseUrl + '/tidgi-html-sync/file', readOnly: workspace.readOnlyMode };
      } else {
        const subWorkspaces = (await options.workspaceService.getSubWorkspacesAsList(workspace.id))
          .filter(child => child.isSubWiki && child.mainWikiID === workspace.id)
          .map(child => ({ id: child.id, name: child.name, mainWikiID: workspace.id }));
        result = { ...common, ...(workspace.tokenAuth && workspace.authToken ? { token: workspace.authToken } : {}), subWorkspaces };
      }
    }
    // Pairing can be removed or Cloud authorization can change while awaiting workspace/URL reads.
    await authorize();
    return result;
  };
}
