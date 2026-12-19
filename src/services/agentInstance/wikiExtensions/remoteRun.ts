import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import { createAgentDeviceRpcClient } from 'memeloop';

/** The paired executor's run store supplies the requester, not the caller's tool or model payload. */
export async function isOwnerRequestedRun(
  network: Pick<IDeviceNetworkService, 'getLocalIdentity' | 'sendRpc'>,
  { remotePeerId, conversationId, runId, signal, definitionId }: {
    remotePeerId: string;
    conversationId: string;
    runId: string;
    signal?: AbortSignal;
    definitionId?: string;
  },
): Promise<boolean> {
  const { peerId } = await network.getLocalIdentity();
  const executor = createAgentDeviceRpcClient({
    peerId: remotePeerId,
    sendRpc: (target, method, parameters, options) => network.sendRpc(target, method, parameters, { signal: options?.signal }),
  });
  const { status } = await executor.getRunStatus({ runId }, { signal });
  return status?.state === 'running' && status.cancelRequestedAt === undefined && status.finishedAt === undefined &&
    status.runId === runId && status.requestPeerId === peerId &&
    status.conversationId === conversationId && (!definitionId || status.definitionId === definitionId);
}
