import { MEMELOOP_MESSAGE_DETAIL_LIMIT, MEMELOOP_MESSAGE_DETAIL_MAX_BYTES } from '@memeloop/react-ui/chat';
import { type ChatMessage, type ConversationMessageIdentity, type ConversationMessageListProjection, projectConversationMessageForList } from 'memeloop';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadDesktopCanonicalMessage } from '../DesktopMessageContent';
import { createDesktopMessageDetailLoader } from '../DesktopMessageDetailLoader';

const remotePage = vi.hoisted(() => vi.fn());
vi.mock('memeloop/device-network', () => ({ createAgentDeviceRpcClient: vi.fn(() => ({ getMessagePage: remotePage })) }));

const mutableService = window.service as unknown as Record<string, unknown>;
const originalAgentInstance = mutableService.agentInstance;
const originalDeviceNetwork = mutableService.deviceNetwork;

function identity(message: ChatMessage): ConversationMessageIdentity {
  return {
    messageId: message.messageId,
    timestamp: message.timestamp,
    lamportClock: message.lamportClock,
    originNodeId: message.originNodeId,
  };
}

function fullMessage(content = 'complete 🙂 response'): ChatMessage {
  return {
    messageId: 'message-1',
    conversationId: 'conversation-1',
    turnId: 'turn-1',
    originNodeId: 'peer-desktop',
    originSequence: 1,
    lamportClock: 1,
    timestamp: 1,
    role: 'assistant',
    content,
    parts: [{ type: 'text', text: content }],
    reasoning_content: 'private reasoning',
  };
}

function projection(message: ChatMessage): ConversationMessageListProjection {
  const projected = projectConversationMessageForList(message, 2_048);
  return {
    ...projected,
    content: 'complete…',
    metadata: {
      ...projected.metadata,
      displayTruncation: {
        truncated: true,
        originalCharacterCount: Array.from(message.content).length,
        originalEstimatedBytes: new TextEncoder().encode(message.content).byteLength,
        originalEstimatedRenderRows: 1,
        contentTruncated: true,
        omittedFields: ['reasoning_content'],
        capability: 'detail',
      },
    },
  };
}

function request(signal = new AbortController().signal, cursor?: string) {
  return {
    limit: MEMELOOP_MESSAGE_DETAIL_LIMIT,
    maxBytes: MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
    ...(cursor === undefined ? {} : { cursor }),
    signal,
  } as const;
}

describe('DesktopMessageDetailLoader', () => {
  beforeEach(() => {
    mutableService.agentInstance = {};
  });

  afterEach(() => {
    mutableService.agentInstance = originalAgentInstance;
    mutableService.deviceNetwork = originalDeviceNetwork;
    vi.restoreAllMocks();
  });

  it('loads the referenced child conversation rather than the parent turn and preserves pagination', async () => {
    const getAgentMessagePage = vi.fn().mockResolvedValue({
      items: [{ ...fullMessage('child result'), conversationId: 'child' }],
      hasMoreAfter: true,
      nextCursor: 'child-next',
    });
    mutableService.agentInstance = { getAgentMessagePage };
    mutableService.deviceNetwork = { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'peer-desktop' }) };
    const message = { ...projection(fullMessage()), detailRef: { type: 'agent-run' as const, conversationId: 'child', nodeId: 'peer-desktop' } };
    const page = await createDesktopMessageDetailLoader()(message, request(undefined, 'child-cursor'));
    expect(getAgentMessagePage).toHaveBeenCalledWith('child', {
      cursor: 'child-cursor',
      direction: 'forward',
      limit: MEMELOOP_MESSAGE_DETAIL_LIMIT,
      maxBytes: MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
    });
    expect(page).toMatchObject({ text: 'assistant: child result', truncated: true, nextCursor: 'child-next' });
  });

  it('routes remote child details through RPC and reports truncated message content', async () => {
    const localPage = vi.fn();
    mutableService.agentInstance = { getAgentMessagePage: localPage };
    mutableService.deviceNetwork = { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'peer-desktop' }) };
    remotePage.mockResolvedValue({ items: [projection(fullMessage())], hasMoreAfter: false });
    const message = { ...projection(fullMessage()), detailRef: { type: 'agent-run' as const, conversationId: 'remote-child', nodeId: 'peer-remote' } };
    const detailRequest = request();
    const page = await createDesktopMessageDetailLoader()(message, detailRequest);
    expect(localPage).not.toHaveBeenCalled();
    expect(remotePage).toHaveBeenCalledWith({
      conversationId: 'remote-child',
      cursor: undefined,
      direction: 'forward',
      limit: MEMELOOP_MESSAGE_DETAIL_LIMIT,
      maxBytes: MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
    }, { signal: detailRequest.signal });
    expect(page).toMatchObject({ truncated: true });
  });

  it('rejects a child page invalidated by a revision change', async () => {
    mutableService.agentInstance = { getAgentMessagePage: vi.fn().mockResolvedValue({ reset: true }) };
    mutableService.deviceNetwork = { getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'peer-desktop' }) };
    const message = { ...projection(fullMessage()), detailRef: { type: 'agent-run' as const, conversationId: 'child', nodeId: 'peer-desktop' } };
    await expect(createDesktopMessageDetailLoader()(message, request())).rejects.toThrow('agent_run_detail_revision_changed');
  });

  it('requests one host-bounded selected field page without hydrating canonical JSON', async () => {
    const readAgentMessageDetailPage = vi.fn(async () => ({ text: 'command: echo 🙂', itemCount: 1, truncated: true, nextCursor: 'opaque-next' }));
    const readAgentMessageDetailRange = vi.fn();
    mutableService.agentInstance = { readAgentMessageDetailPage, readAgentMessageDetailRange, getAgentMessageIdentity: vi.fn() };
    const selected = { ...request(undefined, 'opaque-current'), toolInput: { name: 'shell', callId: 'child', index: 2 } };
    const page = await createDesktopMessageDetailLoader()(projection(fullMessage()), selected);
    expect(page).toEqual({ text: 'command: echo 🙂', itemCount: 1, truncated: true, nextCursor: 'opaque-next' });
    expect(readAgentMessageDetailPage).toHaveBeenCalledTimes(1);
    expect(readAgentMessageDetailPage).toHaveBeenCalledWith({
      identity: expect.objectContaining({ conversationId: 'conversation-1', messageId: 'message-1', turnId: 'turn-1', originSequence: 1 }),
      maxBytes: MEMELOOP_MESSAGE_DETAIL_MAX_BYTES,
      cursor: 'opaque-current',
      toolInput: selected.toolInput,
      omittedFields: ['reasoning_content'],
    });
    expect(readAgentMessageDetailRange).not.toHaveBeenCalled();
  });

  it('rejects an oversized host page and observes cancellation after a bounded IPC read', async () => {
    mutableService.agentInstance = { readAgentMessageDetailPage: vi.fn(async () => ({ text: 'x'.repeat(MEMELOOP_MESSAGE_DETAIL_MAX_BYTES + 1), itemCount: 1, truncated: false })) };
    await expect(createDesktopMessageDetailLoader()(projection(fullMessage()), request())).rejects.toThrow();
    const controller = new AbortController();
    mutableService.agentInstance = {
      readAgentMessageDetailPage: vi.fn(async () => {
        controller.abort(new DOMException('closed', 'AbortError'));
        return { text: 'bounded', itemCount: 1, truncated: false };
      }),
    };
    await expect(createDesktopMessageDetailLoader()(projection(fullMessage()), request(controller.signal))).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('retains the separate full canonical hydration semantics for attachment/export consumers', async () => {
    const canonical = fullMessage('complete 🙂 response'.repeat(100));
    const bytes = new TextEncoder().encode(JSON.stringify(canonical));
    const readAgentMessageDetailRange = vi.fn(async (_conversationId: string, _messageId: string, offset: number, maxBytes: number) => ({
      found: true as const,
      offset,
      totalBytes: bytes.byteLength,
      bytes: bytes.slice(offset, offset + maxBytes),
    }));
    mutableService.agentInstance = { getAgentMessageIdentity: vi.fn(async () => identity(canonical)), readAgentMessageDetailRange, readAgentMessageDetailPage: vi.fn() };
    expect(await loadDesktopCanonicalMessage(projection(canonical), new AbortController().signal, 31)).toEqual(canonical);
    expect(readAgentMessageDetailRange.mock.calls.length).toBeGreaterThan(1);
  });

  it('does not request detail for an ordinary untruncated message', async () => {
    const readAgentMessageDetailPage = vi.fn();
    mutableService.agentInstance = { readAgentMessageDetailPage };
    await expect(createDesktopMessageDetailLoader()(projectConversationMessageForList(fullMessage(), 2_048), request())).resolves.toBeNull();
    expect(readAgentMessageDetailPage).not.toHaveBeenCalled();
  });
});
