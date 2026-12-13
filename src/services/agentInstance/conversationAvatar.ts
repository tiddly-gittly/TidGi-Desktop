/** Avatars are portable attachment references; display URLs are derived on each device. */
import { AgentInstanceEntity } from '@services/database/schema/agent';
import { ConversationAttachmentReferenceEntity, ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import { nativeImage } from 'electron';
import type { AttachmentReference, ConversationEventDraft } from 'memeloop';
import { createHash, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import type { DesktopAttachmentUploadStore } from './attachmentUploadStore';

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_THUMBNAIL_LENGTH = 512 * 1024;
type ThumbnailRenderer = (bytes: Uint8Array) => string;

export function createAvatarThumbnail(bytes: Uint8Array): string {
  const image = nativeImage.createFromBuffer(Buffer.from(bytes));
  if (image.isEmpty()) throw new Error('Avatar image could not be decoded');
  return image.resize({ width: 128, height: 128, quality: 'good' }).toDataURL();
}

async function avatarUrlFromReference(
  store: DesktopAttachmentUploadStore,
  reference: AttachmentReference,
  render: ThumbnailRenderer,
): Promise<string | undefined> {
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(reference.mimeType) || reference.size <= 0 || reference.size > MAX_IMAGE_BYTES) {
    throw new Error('Avatar must be a raster image of at most 16 MiB');
  }
  const stored = await store.getReference(reference.contentHash);
  if (!stored || stored.size !== reference.size) return undefined;
  const bytes = new Uint8Array(reference.size);
  for (let offset = 0; offset < bytes.length; offset += 256 * 1024) {
    const size = Math.min(256 * 1024, bytes.length - offset);
    const chunk = await store.readRange(reference.contentHash, offset, size);
    if (!chunk || chunk.length !== size) return undefined;
    bytes.set(chunk, offset);
  }
  if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== reference.contentHash) throw new Error('Avatar content hash mismatch');
  const url = render(bytes);
  if (!url.startsWith('data:image/png;base64,') || url.length > MAX_THUMBNAIL_LENGTH) throw new Error('Invalid avatar thumbnail');
  return url;
}

/** undefined means no synchronized avatar field; empty string means cleared or awaiting its blob. */
export async function hydrateConversationAvatar(
  dataSource: DataSource,
  store: DesktopAttachmentUploadStore,
  conversationId: string,
  render: ThumbnailRenderer = createAvatarThumbnail,
): Promise<string | undefined> {
  const field = await dataSource.getRepository(ConversationMetadataFieldEntity).findOne({ where: { conversationId, field: 'avatar' } });
  if (!field) return undefined;
  const reference = JSON.parse(field.valueJson) as AttachmentReference | null;
  if (reference === null) return '';
  try {
    return await avatarUrlFromReference(store, reference, render) ?? '';
  } catch {
    // Invalid or unavailable remote bytes must not prevent the conversation from opening.
    return '';
  }
}

/** Shared assignment entry point for committed picker uploads and existing conversation images. */
export async function setConversationAvatar(options: {
  dataSource: DataSource;
  store: DesktopAttachmentUploadStore;
  conversationId: string;
  contentHash: string | null;
  originNodeId: string;
  appendEvent: (event: ConversationEventDraft) => Promise<unknown>;
  render?: ThumbnailRenderer;
}): Promise<{ avatarUrl: string }> {
  const { dataSource, store, conversationId, contentHash } = options;
  if (!await dataSource.getRepository(AgentInstanceEntity).existsBy({ id: conversationId })) throw new Error('Conversation does not exist');
  let reference: AttachmentReference | null = null;
  let avatarReference: AttachmentReference | null = null;
  let avatarUrl = '';
  if (contentHash !== null) {
    if (!/^sha256:[0-9a-f]{64}$/u.test(contentHash)) throw new Error('Invalid avatar attachment hash');
    reference = store.getCommittedReference(conversationId, contentHash) ?? null;
    if (!reference) {
      const existing = await dataSource.getRepository(ConversationAttachmentReferenceEntity).findOne({ where: { conversationId, contentHash } });
      if (existing) reference = { contentHash: existing.contentHash, filename: existing.filename, mimeType: existing.mimeType, size: existing.size };
    }
    if (!reference) throw new Error('Avatar attachment is not authorized for this conversation');
    const url = await avatarUrlFromReference(store, reference, options.render ?? createAvatarThumbnail);
    if (url === undefined) throw new Error('Avatar attachment is incomplete');
    avatarUrl = url;
    const thumbnail = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64');
    avatarReference = { contentHash: 'sha256:' + createHash('sha256').update(thumbnail).digest('hex'), filename: 'avatar.png', mimeType: 'image/png', size: thumbnail.length };
    await store.save(avatarReference, thumbnail);
  }
  await options.appendEvent({
    kind: 'metadataPatch',
    eventId: 'metadata:avatar:' + randomUUID(),
    conversationId,
    originNodeId: options.originNodeId,
    timestamp: Date.now(),
    patch: { avatar: avatarReference },
  });
  if (reference) store.consumeCommittedScope(conversationId, reference);
  return { avatarUrl };
}
