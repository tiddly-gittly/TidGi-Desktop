import type { IWikiWorkspace } from '@services/workspaces/interface';
import { describe, expect, it, vi } from 'vitest';
import { getWorkspaceImportBaseUrl, localAddressForPeer } from '../workspaceImportAddress';

const workspace = { port: 5212, wikiFolderLocation: 'C:/wiki' } as IWikiWorkspace;

describe('workspace import address from authenticated peer route', () => {
  it('uses the peer route interface and Wiki port, not the first NIC or RPC port', async () => {
    const route = vi.fn(async () => '192.168.1.13');
    await expect(getWorkspaceImportBaseUrl(workspace, '/ip4/192.168.1.22/tcp/55432/ws', undefined, route)).resolves.toBe('http://192.168.1.13:5212');
    expect(route).toHaveBeenCalledWith('192.168.1.22', undefined);
  });

  it('retains the correct overlay interface and actual HTTPS configuration', async () => {
    const route = vi.fn(async () => '100.64.1.8');
    await expect(getWorkspaceImportBaseUrl({ ...workspace, https: { enabled: true, tlsCert: 'cert', tlsKey: 'key' } }, '/ip4/100.64.2.9/tcp/4444', undefined, route)).resolves.toBe(
      'https://100.64.1.8:5212',
    );
    expect(route).toHaveBeenCalledWith('100.64.2.9', undefined);
  });

  it('does not confuse the relay address with the importing device', async () => {
    const route = vi.fn();
    await expect(getWorkspaceImportBaseUrl(workspace, '/ip4/198.51.100.1/tcp/4444/p2p/relay/p2p-circuit/p2p/phone', undefined, route))
      .rejects.toThrow('workspace_import_direct_connection_required');
    expect(route).not.toHaveBeenCalled();
  });

  it('requires transport-supplied routing information and rejects loopback destinations', async () => {
    await expect(getWorkspaceImportBaseUrl(workspace, undefined)).rejects.toThrow('workspace_import_direct_connection_required');
    await expect(getWorkspaceImportBaseUrl(workspace, '/ip4/127.0.0.1/tcp/1', undefined, async () => '127.0.0.1'))
      .rejects.toThrow('workspace_import_no_network_address');
  });

  it('can resolve a local OS route without sending packets and honors cancellation', async () => {
    await expect(localAddressForPeer('127.0.0.1')).resolves.toBe('127.0.0.1');
    const controller = new AbortController();
    controller.abort(new Error('request-closed'));
    await expect(localAddressForPeer('127.0.0.1', controller.signal)).rejects.toThrow('request-closed');
  });
});
