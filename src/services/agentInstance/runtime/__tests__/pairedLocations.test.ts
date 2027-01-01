import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import { resolveRegistryScriptTools, type TrustedDeviceRecord, type WorkflowContext } from 'memeloop';
import { createScriptToolsRpcHandler } from 'memeloop/device-network';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { browsePeer, pairedDesktopTools } from '../pairedLocations';
import { MemeLoopDesktopToolRegistry } from '../toolRegistry';

it('uses the paired host registry and the real folder reader without changing the execution owner', async () => {
  const registry = new MemeLoopDesktopToolRegistry();
  const context = { tools: pairedDesktopTools(registry), storage: { getConversationMeta: async () => null } } as unknown as WorkflowContext;
  const paired = (peerId: string) => ({ peerId, trustMode: 'local-pairing' } as TrustedDeviceRecord);
  const resolver = createScriptToolsRpcHandler({
    getTrustedDevice: paired,
    resolveTools: ({ conversationId, signal }) =>
      resolveRegistryScriptTools({
        context,
        conversationId,
        invocation: { conversationId: conversationId!, toolCallId: 'test', signal },
        permits: name => registry.canCallFromScript(name),
        check: () => {
          signal.throwIfAborted();
        },
      }),
  });
  const sendRpc = vi.fn(async (peerId: string, method: string, parameters: unknown) => {
    expect(peerId).toBe('remote');
    return resolver({ method, parameters, remotePeerId: 'desktop' });
  });
  const network = {
    getLocalIdentity: async () => ({ peerId: 'desktop' }),
    getTrustedDevice: paired,
    sendRpc,
  } as unknown as IDeviceNetworkService;
  try {
    const peer = await browsePeer(network, 'conversation', 'remote');
    const root = path.resolve('src');
    const result = await peer.folders(root);
    expect(result.path).toBe(root);
    expect(result.folders).toContain('services');
    expect(sendRpc).toHaveBeenCalledOnce();
    expect(sendRpc.mock.calls[0][2]).toMatchObject({ conversationId: 'conversation', name: 'folder-list', args: { path: root } });
    sendRpc.mockRejectedValueOnce(new Error('offline'));
    await expect(peer.folders(root)).rejects.toThrow('offline');
    expect(sendRpc).toHaveBeenCalledTimes(2);
  } finally {
    registry.dispose();
  }
});
