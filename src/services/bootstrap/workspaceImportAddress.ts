import { getUrlWithCorrectProtocol } from '@services/libs/url';
import type { IWikiWorkspace } from '@services/workspaces/interface';
import { createSocket } from 'node:dgram';
import { isIP } from 'node:net';

/** Ask the OS for the source address of the route to the authenticated peer; sends no datagram. */
export async function localAddressForPeer(remoteAddress: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const socket = createSocket(isIP(remoteAddress) === 6 ? 'udp6' : 'udp4');
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      onAbort = () => {
        reject(signal?.reason instanceof Error ? signal.reason : new Error('workspace_import_cancelled', { cause: signal?.reason }));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const finish = (error?: Error) => {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else {
          try {
            resolve(socket.address().address);
          } catch (addressError) {
            reject(addressError instanceof Error ? addressError : new Error('workspace_import_route_failed', { cause: addressError }));
          }
        }
      };
      socket.once('error', finish);
      socket.connect(9, remoteAddress, () => {
        finish();
      });
    });
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    try {
      socket.close();
    } catch { /* An unbound socket has no resources to close. */ }
  }
}

/** RPC/WS and Wiki ports differ. Keep only the route's host, then apply the Wiki's port and TLS settings. */
export async function getWorkspaceImportBaseUrl(
  workspace: IWikiWorkspace,
  remoteMultiaddr: string | undefined,
  signal?: AbortSignal,
  routeAddress: typeof localAddressForPeer = localAddressForPeer,
): Promise<string> {
  if (!remoteMultiaddr || remoteMultiaddr.includes('/p2p-circuit')) throw new Error('workspace_import_direct_connection_required');
  const parts = remoteMultiaddr.split('/');
  const ipIndex = parts.findIndex(part => part === 'ip4' || part === 'ip6');
  const remoteAddress = ipIndex < 0 ? undefined : parts[ipIndex + 1];
  if (!remoteAddress || !isIP(remoteAddress)) throw new Error('workspace_import_direct_connection_required');
  const localAddress = await routeAddress(remoteAddress, signal);
  signal?.throwIfAborted();
  if (!isIP(localAddress) || localAddress.startsWith('127.') || ['0.0.0.0', '::', '::1'].includes(localAddress)) {
    throw new Error('workspace_import_no_network_address');
  }
  const host = isIP(localAddress) === 6 ? '[' + localAddress + ']' : localAddress;
  return new URL(getUrlWithCorrectProtocol(workspace, 'http://' + host + ':' + String(workspace.port))).origin;
}
