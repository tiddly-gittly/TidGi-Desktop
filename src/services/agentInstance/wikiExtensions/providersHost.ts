import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import { assertAgentModelConfig, ProviderRegistry, resolveAgentModelRoute } from 'memeloop';
import type { ConversationModelHost } from 'memeloop/device-network';
import type { IAgentInstanceService } from '../interface';
import { registerWikiModelProviders } from './providers';
import { isWikiModelProviderId } from './providersDirectory';
import { isOwnerRequestedRun } from './remoteRun';

/** The authenticated executor may borrow only the Wiki owner's own explicitly requested turn. */
export function createWikiConversationModelHost(
  instances: Pick<IAgentInstanceService, 'getConversationMeta' | 'getAgentMetadata'>,
  network: Pick<IDeviceNetworkService, 'getLocalIdentity' | 'getLocalDevice' | 'listDevices' | 'authorizeAgentRpc' | 'sendRpc'>,
  externalAPI: IExternalAPIService,
): ConversationModelHost {
  const isPaired = async (remotePeerId: string) =>
    (await network.listDevices()).some(peer => peer.peerId === remotePeerId && peer.trusted && peer.trustMode === 'local-pairing') &&
    await network.authorizeAgentRpc({ remotePeerId });
  return {
    isPaired,
    async resolve({ remotePeerId, conversationId, providerId, modelId, runId, signal }) {
      const admissionSignal = signal;
      const verify = async (signal: AbortSignal) => {
        admissionSignal.throwIfAborted();
        signal.throwIfAborted();
        const { peerId } = await network.getLocalIdentity();
        if (
          !peerId || peerId === remotePeerId || (await network.getLocalDevice()).peerId !== peerId ||
          !isWikiModelProviderId(providerId) || !await isPaired(remotePeerId)
        ) throw new Error('wiki_provider_peer_denied');
        const [meta, agent] = await Promise.all([instances.getConversationMeta(conversationId, { signal }), instances.getAgentMetadata(conversationId)]);
        if (
          !meta || meta.conversationId !== conversationId || meta.executionPeerId !== remotePeerId || meta.definitionId !== agent?.agentDefId ||
          (meta.lifecycle?.state ?? 'active') !== 'active' || !agent || agent.id !== conversationId || agent.closed || agent.preview || agent.volatile
        ) throw new Error('wiki_provider_conversation_denied');
        const selection = meta.instanceDelta?.modelConfig;
        assertAgentModelConfig(selection);
        if (selection.ownerPeerId !== peerId || selection.providerId !== providerId || selection.modelId !== modelId) {
          throw new Error('wiki_provider_selection_changed');
        }
        // Admission resolves the route before a run exists. Every chat must prove a running owner-requested turn.
        if (runId !== undefined && !await isOwnerRequestedRun(network, { remotePeerId, conversationId, runId, signal, definitionId: meta.definitionId })) {
          throw new Error('wiki_provider_run_denied');
        }
        signal.throwIfAborted();
        admissionSignal.throwIfAborted();
      };
      await verify(signal);
      const verifyChat = async (chatSignal: AbortSignal) => {
        if (!runId) throw new Error('wiki_provider_run_denied');
        await verify(AbortSignal.any([chatSignal, admissionSignal]));
      };
      const registry = new ProviderRegistry();
      await registerWikiModelProviders(registry, externalAPI, conversationId, remotePeerId, verifyChat);
      signal.throwIfAborted();
      return resolveAgentModelRoute(registry, { providerId, modelId });
    },
  };
}
