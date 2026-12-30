import type { IExternalAPIService } from '@services/externalAPI/interface';
import type { ProviderRegistry } from 'memeloop';
import { MemeLoopDesktopLLMProvider } from '../runtime/llmProvider';

/** Only extend a fresh conversation registry, never the shared device model source. */
export async function registerWikiModelProviders(
  registry: ProviderRegistry,
  externalAPIService: IExternalAPIService,
  conversationId: string,
  wikiExecutorPeerId?: string,
  verifyWikiPeer?: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  for (const provider of await externalAPIService.listWikiModelProviders(conversationId)) {
    if (!provider.authorized) continue;
    registry.register(
      { kind: 'plugin', ownerId: provider.providerId },
      new MemeLoopDesktopLLMProvider({ providerId: provider.providerId, externalAPIService, wikiConversationId: conversationId, wikiExecutorPeerId, verifyWikiPeer }),
      { models: provider.models },
    );
  }
}
