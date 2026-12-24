import { container } from '@services/container';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import { logger } from '@services/libs/log';
import serviceIdentifier from '@services/serviceIdentifier';
import { collectPortableLlmTextResponse, type PortableLlmRequest, prepareModelRequest } from 'memeloop';
import { resolvePeerModelRoute } from 'memeloop/device-network';

import type { IExternalAPIService } from './interface';

export async function waitForAIStreamResult(
  prompt: string,
  aiConfig: Awaited<ReturnType<IExternalAPIService['getAIConfig']>>,
  externalAPIService: IExternalAPIService,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    signal?.throwIfAborted();
    const selection = aiConfig.free;
    if (!selection) return undefined;
    if (selection.ownerPeerId) {
      const network = container.get<IDeviceNetworkService>(serviceIdentifier.DeviceNetwork);
      const route = await resolvePeerModelRoute(network, selection);
      if (route) {
        signal?.throwIfAborted();
        const { request } = prepareModelRequest({ route, messages: [{ role: 'user', content: prompt }], stream: true, signal });
        return (await collectPortableLlmTextResponse(await route.provider.chat(request), signal)).trim() || undefined;
      }
    }
    const account = (await externalAPIService.getProviderAccounts()).find(candidate => candidate.providerId === selection.providerId);
    const route = account?.models.find(candidate => candidate.modelId === selection.modelId);
    if (!account || !route) return undefined;
    signal?.throwIfAborted();
    const request: PortableLlmRequest = {
      signal,
      providerId: account.providerId,
      logicalModelId: route.modelId,
      wireModelId: route.wireModelId,
      apiMode: route.apiMode,
      messages: [{ role: 'user', content: prompt }],
      stream: true,
      ...(selection.parameters?.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: selection.parameters.maxOutputTokens }),
      ...(selection.parameters?.temperature === undefined
        ? {}
        : { temperature: selection.parameters.temperature }),
      ...(selection.parameters?.topP === undefined
        ? {}
        : { topP: selection.parameters.topP }),
    };
    const result = await collectPortableLlmTextResponse(
      externalAPIService.generatePortableLlm(request),
      signal,
    );
    return result.trim() || undefined;
  } catch (error) {
    signal?.throwIfAborted();
    logger.error('AI API call failed', { error });
    return undefined;
  }
}
