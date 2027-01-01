import {
  getDisplayTruncation,
  MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
  type MemeLoopMessageDetailPage,
  type MemeLoopMessageDetailRequest,
  type MemeLoopMessageHydrationIdentity,
  messageHydrationIdentity,
  validateMessageDetailPage,
} from '@memeloop/react-ui/chat';
import { assertCanonicalChatMessageProjection, type ChatMessage, type ConversationMessageIdentity, type ConversationMessageListProjection } from 'memeloop';
import { createAgentDeviceRpcClient, readAgentRpcMessageDetailPage } from 'memeloop/device-network';
import { createSecureBrowserUuid } from './createSecureBrowserUuid';
import { sendDesktopDeviceRpc } from './sendDesktopDeviceRpc';

export function remoteMessageClient(peerId: string): ReturnType<typeof createAgentDeviceRpcClient> {
  return createAgentDeviceRpcClient({
    peerId,
    createRequestId: createSecureBrowserUuid,
    sendRpc: sendDesktopDeviceRpc,
  });
}

export async function loadDesktopMessageDetail(
  projection: ConversationMessageListProjection,
  request: MemeLoopMessageDetailRequest,
  peerId?: string,
): Promise<MemeLoopMessageDetailPage | null> {
  request.signal.throwIfAborted();
  const parameters = {
    identity: messageHydrationIdentity(projection),
    maxBytes: request.maxBytes,
    ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
    ...(request.toolInput === undefined ? {} : { toolInput: request.toolInput }),
    ...(request.toolResult === undefined ? {} : { toolResult: request.toolResult }),
    omittedFields: getDisplayTruncation(projection)?.omittedFields ?? [],
  };
  const page = peerId
    ? await readAgentRpcMessageDetailPage(remoteMessageClient(peerId), parameters, { signal: request.signal })
    : await window.service.agentInstance.readAgentMessageDetailPage(parameters);
  request.signal.throwIfAborted();
  return page === null ? null : validateMessageDetailPage(page, request.maxBytes);
}

export async function loadDesktopCanonicalMessage(
  projection: ConversationMessageListProjection,
  signal: AbortSignal,
  rangeBytes = MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
): Promise<ChatMessage | null> {
  if (!Number.isSafeInteger(rangeBytes) || rangeBytes < 1) throw new RangeError('message detail range byte budget is invalid');
  signal.throwIfAborted();
  const firstIdentity = await window.service.agentInstance.getAgentMessageIdentity(
    projection.conversationId,
    projection.messageId,
  );
  signal.throwIfAborted();
  if (!firstIdentity) return null;
  assertDesktopMessageIdentity(messageHydrationIdentity(projection), firstIdentity);

  const decoder = new TextDecoder('utf-8', { fatal: true });
  let json = '';
  let offset = 0;
  let totalBytes: number | undefined;
  for (;;) {
    signal.throwIfAborted();
    const range = await window.service.agentInstance.readAgentMessageDetailRange(
      projection.conversationId,
      projection.messageId,
      offset,
      rangeBytes,
    );
    signal.throwIfAborted();
    if (!range.found) {
      if (offset === 0) return null;
      throw new Error('message detail was removed while loading');
    }
    if (
      range.offset !== offset || !Number.isSafeInteger(range.totalBytes) || range.totalBytes < 1 ||
      (totalBytes !== undefined && range.totalBytes !== totalBytes) ||
      !isUint8ArrayView(range.bytes) || range.bytes.byteLength < 1 ||
      range.bytes.byteLength > rangeBytes || offset + range.bytes.byteLength > range.totalBytes
    ) throw new Error('invalid message detail range');
    totalBytes = range.totalBytes;
    offset += range.bytes.byteLength;
    json += decoder.decode(range.bytes, { stream: offset < totalBytes });
    if (offset === totalBytes) break;
  }
  json += decoder.decode();

  let canonical: unknown;
  try {
    canonical = JSON.parse(json);
  } catch (error) {
    throw new Error('invalid canonical message detail JSON', { cause: error });
  }
  assertCanonicalChatMessageProjection(canonical, projection.conversationId);
  const canonicalIdentity = canonicalMessageHydrationIdentity(canonical);
  assertDesktopMessageIdentity(canonicalIdentity, firstIdentity);
  assertDesktopMessageHydrationIdentity(canonicalIdentity, messageHydrationIdentity(projection));
  const finalIdentity = await window.service.agentInstance.getAgentMessageIdentity(
    projection.conversationId,
    projection.messageId,
  );
  signal.throwIfAborted();
  if (!finalIdentity || !sameIdentity(firstIdentity, finalIdentity)) {
    throw new Error('message detail identity changed while loading');
  }

  return canonical;
}

export function canonicalMessageHydrationIdentity(message: ChatMessage): MemeLoopMessageHydrationIdentity {
  return {
    conversationId: message.conversationId,
    messageId: message.messageId,
    turnId: message.turnId,
    originNodeId: message.originNodeId,
    originSequence: message.originSequence,
    timestamp: message.timestamp,
    lamportClock: message.lamportClock,
  };
}

function isUint8ArrayView(value: unknown): value is Uint8Array {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]';
}

export function assertDesktopMessageIdentity(message: MemeLoopMessageHydrationIdentity, identity: ConversationMessageIdentity): void {
  if (
    message.messageId !== identity.messageId || message.timestamp !== identity.timestamp ||
    message.lamportClock !== identity.lamportClock || message.originNodeId !== identity.originNodeId
  ) throw new Error('message detail identity does not match its projection');
}

/** Binds the authoritative payload to the exact resident projection. */
export function assertDesktopMessageHydrationIdentity(
  message: MemeLoopMessageHydrationIdentity,
  identity: MemeLoopMessageHydrationIdentity,
): void {
  if (
    message.conversationId !== identity.conversationId || message.messageId !== identity.messageId ||
    message.turnId !== identity.turnId || message.originNodeId !== identity.originNodeId ||
    message.originSequence !== identity.originSequence || message.timestamp !== identity.timestamp ||
    message.lamportClock !== identity.lamportClock
  ) throw new Error('message detail hydration identity does not match its projection');
}

function sameIdentity(left: ConversationMessageIdentity, right: ConversationMessageIdentity): boolean {
  return left.messageId === right.messageId && left.timestamp === right.timestamp &&
    left.lamportClock === right.lamportClock && left.originNodeId === right.originNodeId;
}
