import { createHash } from 'node:crypto';

import {
  MEMELOOP_VISIBLE_ATTACHMENT_MAX_BYTES,
  MEMELOOP_VISIBLE_ATTACHMENT_MAX_COUNT,
  MemeLoopMessage,
  messageHydrationIdentity,
  messageHydrationRevision,
} from '@memeloop/react-ui/chat';
import { fireEvent, render, screen } from '@testing-library/react';
import { type ChatMessage, type ConversationMessageIdentity, type ConversationMessageListProjection, projectConversationMessageForList } from 'memeloop';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDesktopVisibleAttachmentLoader, saveDesktopAttachment } from '../DesktopVisibleAttachmentLoader';

const mutableService = window.service as unknown as Record<string, unknown>;
const originalAgentInstance = mutableService.agentInstance;
const imageBytes = new Uint8Array(300_000).map((_, index) => index % 251);
const secondImageBytes = new Uint8Array(600_000).map((_, index) => (index * 7) % 251);
const file = { ...imageReference(new Uint8Array([1, 2, 3]), 'report.pdf'), mimeType: 'application/pdf' };

function imageReference(data: Uint8Array, filename = 'durable.png') {
  return {
    contentHash: `sha256:${createHash('sha256').update(data).digest('hex')}`,
    filename,
    mimeType: 'image/png',
    size: data.byteLength,
  };
}

function canonicalMessage(references = [imageReference(imageBytes)]): ChatMessage {
  return {
    messageId: 'message-image',
    conversationId: 'conversation-image',
    turnId: 'message-image',
    originNodeId: 'peer-desktop',
    originSequence: 4,
    lamportClock: 5,
    timestamp: 6,
    role: 'user',
    content: 'describe image',
    parts: [{ type: 'text', text: 'describe image' }, ...references.map(attachment => ({ type: 'attachment' as const, attachment }))],
    attachments: references,
  };
}

function projectedMessage(canonical = canonicalMessage()): ConversationMessageListProjection {
  const projection = projectConversationMessageForList(canonical, 2_048);
  return {
    ...projection,
    metadata: {
      ...projection.metadata,
      displayTruncation: {
        truncated: true,
        originalCharacterCount: projection.content.length,
        originalEstimatedBytes: projection.content.length,
        originalEstimatedRenderRows: 1,
        contentTruncated: false,
        omittedFields: ['parts', 'attachments'],
        capability: 'detail',
      },
    },
  };
}

function identity(message: ChatMessage): ConversationMessageIdentity {
  return {
    messageId: message.messageId,
    timestamp: message.timestamp,
    lamportClock: message.lamportClock,
    originNodeId: message.originNodeId,
  };
}

describe('DesktopVisibleAttachmentLoader', () => {
  beforeEach(() => {
    mutableService.agentInstance = {};
  });

  afterEach(() => {
    mutableService.agentInstance = originalAgentInstance;
    vi.restoreAllMocks();
  });

  it('recovers authoritative references and reads scoped bounded chunks', async () => {
    const canonical = canonicalMessage();
    const projection = projectedMessage(canonical);
    const canonicalBytes = new TextEncoder().encode(JSON.stringify(canonical));
    const getAgentMessageIdentity = vi.fn(async () => identity(canonical));
    const readAgentAttachmentChunk = vi.fn(async ({
      offset,
      maxBytes,
    }: {
      offset: number;
      maxBytes: number;
    }) => imageBytes.slice(offset, offset + maxBytes));
    mutableService.agentInstance = {
      getAgentMessageIdentity,
      readAgentMessageDetailRange: vi.fn(async (_conversationId: string, _messageId: string, offset: number, maxBytes: number) => ({
        found: true as const,
        offset,
        totalBytes: canonicalBytes.byteLength,
        bytes: canonicalBytes.slice(offset, offset + maxBytes),
      })),
      readAgentAttachmentChunk,
    };
    const controller = new AbortController();
    const revision = messageHydrationRevision(projection, 'resident-r1');

    const result = await createDesktopVisibleAttachmentLoader()({
      message: projection,
      identity: messageHydrationIdentity(projection),
      revision,
      references: [],
      referencesOmitted: true,
      maxCount: MEMELOOP_VISIBLE_ATTACHMENT_MAX_COUNT,
      maxBytes: MEMELOOP_VISIBLE_ATTACHMENT_MAX_BYTES,
      signal: controller.signal,
    });

    expect(result).toMatchObject({ identity: messageHydrationIdentity(projection), revision });
    expect(result?.attachments[0]?.source).toMatchObject({ kind: 'bytes', data: imageBytes });
    expect(readAgentAttachmentChunk).toHaveBeenCalledTimes(2);
    expect(readAgentAttachmentChunk).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        conversationId: canonical.conversationId,
        messageId: canonical.messageId,
        reference: canonical.attachments?.[0],
        offset: 0,
        maxBytes: 256 * 1024,
      }),
    );
    // Canonical detail performs before/after checks and the completed byte read
    // checks the message identity again.
    expect(getAgentMessageIdentity).toHaveBeenCalledTimes(3);
  });

  it('lists files and over-budget images once within the shared count limit without reading or saving them', async () => {
    const image = imageReference(imageBytes);
    const canonical = canonicalMessage([file, file, image, imageReference(secondImageBytes, 'last.png')]);
    const projection = projectedMessage(canonical);
    const bytes = new TextEncoder().encode(JSON.stringify(canonical));
    const readAgentAttachmentChunk = vi.fn();
    const saveAgentAttachmentAs = vi.fn();
    mutableService.agentInstance = {
      getAgentMessageIdentity: vi.fn(async () => identity(canonical)),
      readAgentMessageDetailRange: vi.fn(async () => ({ found: true, offset: 0, totalBytes: bytes.byteLength, bytes })),
      readAgentAttachmentChunk,
      saveAgentAttachmentAs,
    };
    const result = await createDesktopVisibleAttachmentLoader()({
      message: projection,
      identity: messageHydrationIdentity(projection),
      revision: messageHydrationRevision(projection),
      references: [],
      referencesOmitted: true,
      maxCount: 2,
      maxBytes: image.size - 1,
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ attachments: [], files: [file, image] });
    expect(readAgentAttachmentChunk).not.toHaveBeenCalled();
    expect(saveAgentAttachmentAs).not.toHaveBeenCalled();
  });

  it('saves only the selected reference under its exact message and detaches cancellation on completion or failure', async () => {
    const saveAgentAttachmentAs = vi.fn<typeof window.service.agentInstance.saveAgentAttachmentAs>()
      .mockRejectedValueOnce(new Error('not authorized'))
      .mockResolvedValueOnce(undefined);
    const cancelAgentAttachmentSave = vi.fn();
    mutableService.agentInstance = { saveAgentAttachmentAs, cancelAgentAttachmentSave };
    const controller = new AbortController();
    const projection = projectedMessage(canonicalMessage([file]));
    const request = { identity: messageHydrationIdentity(projection), revision: messageHydrationRevision(projection), reference: file, signal: controller.signal };
    await expect(saveDesktopAttachment(request)).rejects.toThrow('not authorized');
    await expect(saveDesktopAttachment(request)).resolves.toBeUndefined();
    expect(saveAgentAttachmentAs).toHaveBeenCalledTimes(2);
    expect(saveAgentAttachmentAs).toHaveBeenLastCalledWith({
      conversationId: projection.conversationId,
      messageId: projection.messageId,
      reference: file,
      requestId: expect.any(String),
    });
    expect(saveAgentAttachmentAs.mock.calls[0][0].requestId).not.toBe(saveAgentAttachmentAs.mock.calls[1][0].requestId);
    controller.abort();
    expect(cancelAgentAttachmentSave).not.toHaveBeenCalled();
  });

  it('cancels only the pending save by request ID and skips pre-aborted requests', async () => {
    const saveAgentAttachmentAs = vi.fn<typeof window.service.agentInstance.saveAgentAttachmentAs>().mockResolvedValue(undefined);
    const cancelAgentAttachmentSave = vi.fn().mockResolvedValue(undefined);
    mutableService.agentInstance = { saveAgentAttachmentAs, cancelAgentAttachmentSave };
    const controller = new AbortController();
    const projection = projectedMessage(canonicalMessage([file]));
    const request = { identity: messageHydrationIdentity(projection), revision: messageHydrationRevision(projection), reference: file, signal: controller.signal };
    const pending = saveDesktopAttachment(request);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(saveDesktopAttachment(request)).rejects.toMatchObject({ name: 'AbortError' });
    expect(saveAgentAttachmentAs).toHaveBeenCalledOnce();
    expect(cancelAgentAttachmentSave).toHaveBeenCalledExactlyOnceWith(saveAgentAttachmentAs.mock.calls[0][0].requestId);
  });

  it('waits for a click in the shared message and cancels the pending save when the row disappears', async () => {
    const canonical = canonicalMessage([file]);
    const bytes = new TextEncoder().encode(JSON.stringify(canonical));
    const saveAgentAttachmentAs = vi.fn<typeof window.service.agentInstance.saveAgentAttachmentAs>(() => new Promise<void>(() => {}));
    const cancelAgentAttachmentSave = vi.fn().mockResolvedValue(undefined);
    mutableService.agentInstance = {
      getAgentMessageIdentity: vi.fn(async () => identity(canonical)),
      readAgentMessageDetailRange: vi.fn(async () => ({ found: true, offset: 0, totalBytes: bytes.byteLength, bytes })),
      saveAgentAttachmentAs,
      cancelAgentAttachmentSave,
    };
    const view = render(createElement(MemeLoopMessage, {
      message: projectedMessage(canonical),
      loadVisibleAttachments: createDesktopVisibleAttachmentLoader(),
      openAttachment: saveDesktopAttachment,
      labels: { openAttachment: 'Save attachment' },
    }));
    const button = await screen.findByRole('button', { name: 'Save attachment: report.pdf' });
    expect(saveAgentAttachmentAs).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(saveAgentAttachmentAs).toHaveBeenCalledExactlyOnceWith({
      conversationId: canonical.conversationId,
      messageId: canonical.messageId,
      reference: file,
      requestId: expect.any(String),
    });
    view.unmount();
    expect(cancelAgentAttachmentSave).toHaveBeenCalledExactlyOnceWith(saveAgentAttachmentAs.mock.calls[0][0].requestId);
  });

  it('assembles two multi-chunk images and verifies both hashes before returning', async () => {
    const firstReference = imageReference(imageBytes);
    const secondReference = imageReference(secondImageBytes, 'second.png');
    const references = [firstReference, secondReference];
    const sourceByHash = new Map([
      [firstReference.contentHash, imageBytes],
      [secondReference.contentHash, secondImageBytes],
    ]);
    const canonical = canonicalMessage(references);
    const projection = projectedMessage(canonical);
    const canonicalBytes = new TextEncoder().encode(JSON.stringify(canonical));
    const readAgentAttachmentChunk = vi.fn(async ({
      reference,
      offset,
      maxBytes,
    }: {
      reference: { contentHash: string };
      offset: number;
      maxBytes: number;
    }) => sourceByHash.get(reference.contentHash)?.slice(offset, offset + maxBytes) ?? null);
    mutableService.agentInstance = {
      getAgentMessageIdentity: vi.fn(async () => identity(canonical)),
      readAgentMessageDetailRange: vi.fn(async (_conversationId: string, _messageId: string, offset: number, maxBytes: number) => ({
        found: true as const,
        offset,
        totalBytes: canonicalBytes.byteLength,
        bytes: canonicalBytes.slice(offset, offset + maxBytes),
      })),
      readAgentAttachmentChunk,
    };

    const result = await createDesktopVisibleAttachmentLoader()({
      message: projection,
      identity: messageHydrationIdentity(projection),
      revision: messageHydrationRevision(projection),
      references: [],
      referencesOmitted: true,
      maxCount: MEMELOOP_VISIBLE_ATTACHMENT_MAX_COUNT,
      maxBytes: MEMELOOP_VISIBLE_ATTACHMENT_MAX_BYTES,
      signal: new AbortController().signal,
    });

    expect(result?.attachments).toHaveLength(2);
    expect(result?.attachments[0]?.source).toMatchObject({ kind: 'bytes', data: imageBytes });
    expect(result?.attachments[1]?.source).toMatchObject({ kind: 'bytes', data: secondImageBytes });
    expect(readAgentAttachmentChunk).toHaveBeenCalledTimes(5);
  });

  it('rejects same-sized corrupted bytes whose SHA-256 does not match the canonical reference', async () => {
    const canonical = canonicalMessage();
    const projection = projectedMessage(canonical);
    const canonicalBytes = new TextEncoder().encode(JSON.stringify(canonical));
    const corrupted = imageBytes.slice();
    corrupted[corrupted.length - 1] ^= 1;
    mutableService.agentInstance = {
      getAgentMessageIdentity: vi.fn(async () => identity(canonical)),
      readAgentMessageDetailRange: vi.fn(async (_conversationId: string, _messageId: string, offset: number, maxBytes: number) => ({
        found: true as const,
        offset,
        totalBytes: canonicalBytes.byteLength,
        bytes: canonicalBytes.slice(offset, offset + maxBytes),
      })),
      readAgentAttachmentChunk: vi.fn(async ({ offset, maxBytes }: { offset: number; maxBytes: number }) => corrupted.slice(offset, offset + maxBytes)),
    };

    await expect(
      createDesktopVisibleAttachmentLoader()({
        message: projection,
        identity: messageHydrationIdentity(projection),
        revision: messageHydrationRevision(projection),
        references: [],
        referencesOmitted: true,
        maxCount: MEMELOOP_VISIBLE_ATTACHMENT_MAX_COUNT,
        maxBytes: MEMELOOP_VISIBLE_ATTACHMENT_MAX_BYTES,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('visible attachment content hash mismatch');
  });

  it('rejects a request identity that differs from its resident projection instead of echoing it', async () => {
    const projection = projectedMessage();
    const getAgentMessageIdentity = vi.fn();
    mutableService.agentInstance = { getAgentMessageIdentity };

    await expect(
      createDesktopVisibleAttachmentLoader()({
        message: projection,
        identity: { ...messageHydrationIdentity(projection), originSequence: projection.originSequence + 1 },
        revision: messageHydrationRevision(projection),
        references: [],
        referencesOmitted: true,
        maxCount: MEMELOOP_VISIBLE_ATTACHMENT_MAX_COUNT,
        maxBytes: MEMELOOP_VISIBLE_ATTACHMENT_MAX_BYTES,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('message detail hydration identity does not match its projection');
    expect(getAgentMessageIdentity).not.toHaveBeenCalled();
  });

  it('aborts between scoped range reads and never returns a partial image', async () => {
    const canonical = canonicalMessage();
    const projection = projectedMessage(canonical);
    const canonicalBytes = new TextEncoder().encode(JSON.stringify(canonical));
    const controller = new AbortController();
    mutableService.agentInstance = {
      getAgentMessageIdentity: vi.fn(async () => identity(canonical)),
      readAgentMessageDetailRange: vi.fn(async (_conversationId: string, _messageId: string, offset: number, maxBytes: number) => ({
        found: true as const,
        offset,
        totalBytes: canonicalBytes.byteLength,
        bytes: canonicalBytes.slice(offset, offset + maxBytes),
      })),
      readAgentAttachmentChunk: vi.fn(async () => {
        controller.abort(new DOMException('hidden', 'AbortError'));
        return imageBytes.slice(0, 256 * 1024);
      }),
    };

    await expect(
      createDesktopVisibleAttachmentLoader()({
        message: projection,
        identity: messageHydrationIdentity(projection),
        revision: messageHydrationRevision(projection),
        references: [],
        referencesOmitted: true,
        maxCount: MEMELOOP_VISIBLE_ATTACHMENT_MAX_COUNT,
        maxBytes: MEMELOOP_VISIBLE_ATTACHMENT_MAX_BYTES,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
