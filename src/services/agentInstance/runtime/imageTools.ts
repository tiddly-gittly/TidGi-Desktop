import type { IExternalAPIService } from '@services/externalAPI/interface';
import { createAttachmentImageToolHost, type ModelAssignments } from 'memeloop';
import { createAvatarThumbnail } from '../conversationAvatar';
import type { IAgentInstanceService } from '../interface';

export { imageMimeType } from 'memeloop';

export function hasDefaultImageAssignment(config: ModelAssignments): boolean {
  return Boolean(config.imageGeneration?.providerId?.trim() && config.imageGeneration?.modelId?.trim());
}

/** Electron host bindings around the shared portable image/attachment pipeline. */
export function createDesktopImageToolHost(options: {
  externalAPIService: Pick<IExternalAPIService, 'getAIConfig' | 'generateImage'>;
  agentInstanceService: Pick<
    IAgentInstanceService,
    | 'conversationReferencesAttachment'
    | 'getAgentAttachmentReference'
    | 'readAgentAttachmentRange'
    | 'saveAgentAttachment'
    | 'getAgentAttachmentLocalPath'
    | 'setAgentAvatarFromAttachment'
    | 'getAgentMetadata'
    | 'uploadAgentAvatar'
    | 'getConversationMeta'
  >;
}) {
  const storage = options.agentInstanceService;
  return createAttachmentImageToolHost({
    localNodeId: 'desktop',
    storage: () => ({
      getConversationMeta: id => storage.getAgentMetadata(id),
      getAttachment: (hash, callOptions) => storage.getAgentAttachmentReference(hash, callOptions),
      conversationReferencesAttachment: (id, hash) => storage.conversationReferencesAttachment(id, hash),
      readAttachmentRange: (hash, offset, size, callOptions) => storage.readAgentAttachmentRange(hash, offset, size, callOptions),
      saveAttachment: (reference, bytes) => storage.saveAgentAttachment(reference, bytes),
    }),
    canGenerateImage: async () => hasDefaultImageAssignment(await options.externalAPIService.getAIConfig()),
    generateImage: async (input, callOptions) => {
      const config = await options.externalAPIService.getAIConfig();
      if (!hasDefaultImageAssignment(config)) throw new Error('No default image generation model assigned');
      const response = await options.externalAPIService.generateImage(input.prompt, config, {
        ...(input.numImages === undefined ? {} : { numImages: input.numImages }),
        ...(input.width === undefined ? {} : { width: input.width }),
        ...(input.height === undefined ? {} : { height: input.height }),
        ...(input.referenceImages?.length ? { referenceImages: input.referenceImages } : {}),
      }, callOptions?.signal);
      if (response.status !== 'done') throw new Error(response.errorDetail?.message ?? response.errorDetail?.code ?? 'Image generation failed');
      return response.images;
    },
    updateAvatar: input => storage.setAgentAvatarFromAttachment(input.conversationId, input.contentHash),
    uploadAvatar: async (input, callOptions) => {
      const dataUrl = createAvatarThumbnail(input.data);
      callOptions?.signal?.throwIfAborted();
      const { avatarUrl } = await storage.uploadAgentAvatar(input.conversationId, dataUrl);
      const avatar = (await storage.getConversationMeta(input.conversationId))?.avatar;
      if (!avatar) throw new Error('Avatar attachment was not persisted');
      return { avatar, avatarUrl };
    },
    resolveLocalImagePath: async (input, callOptions) => {
      callOptions?.signal?.throwIfAborted();
      if (!/^sha256:[0-9a-f]{64}$/u.test(input.contentHash) || !await storage.conversationReferencesAttachment(input.conversationId, input.contentHash)) return null;
      const reference = await storage.getAgentAttachmentReference(input.contentHash, callOptions);
      if (!reference?.mimeType.startsWith('image/')) return null;
      return storage.getAgentAttachmentLocalPath(input.contentHash, callOptions);
    },
  });
}
