import { MemeLoopComposer, MemeLoopMessage, MemeLoopRuntimeProvider, type WebMemeLoopChatAdapter } from '@memeloop/react-ui/chat';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { AgentInstanceLatestStatus, AgentRuntimeView, ConversationMessageListProjection } from 'memeloop';
import React from 'react';
import { EMPTY, type Observable, Subject } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesktopAvatarThumbnail, pickDesktopAvatar } from '../desktopAvatarUpload';
import { loadDesktopCanonicalMessage } from '../DesktopMessageContent';
import { openDesktopToolConversation } from '../openToolConversation';
import { useParticipantDraftStore } from '../participantDraftStore';
import { useDesktopParticipants } from '../useDesktopParticipants';
vi.mock('@/services/auth/hooks', () => ({ useUserInfoObservable: () => ({ userName: 'Alice' }) }));
vi.mock('../desktopAvatarUpload', () => ({ pickDesktopAvatar: vi.fn(), createDesktopAvatarThumbnail: vi.fn() }));
vi.mock('../DesktopMessageContent', () => ({ loadDesktopCanonicalMessage: vi.fn() }));
vi.mock('../openToolConversation', () => ({ openDesktopToolConversation: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: Record<string, string>) => key + (values?.name ? ':' + values.name : '') }) }));
const agent = { id: 'current', name: 'Current conversation' } as AgentRuntimeView;
const message: ConversationMessageListProjection = {
  messageId: 'reply',
  conversationId: 'current',
  turnId: 'turn',
  role: 'assistant',
  content: 'A reply',
  timestamp: 1,
  originNodeId: 'node',
  originSequence: 1,
  lamportClock: 1,
};
const services = window.service as unknown as Record<string, unknown>;
const getAgentMetadata = vi.fn();
const updateAgent = vi.fn();
const uploadAgentAvatar = vi.fn();
const updates = new Map<string, Subject<AgentRuntimeView>>();
function subscribeToAgentUpdates(id: string): Observable<AgentRuntimeView>;
function subscribeToAgentUpdates(id: string, messageId: string): Observable<AgentInstanceLatestStatus>;
function subscribeToAgentUpdates(id: string, messageId?: string): Observable<AgentRuntimeView | AgentInstanceLatestStatus> {
  if (messageId !== undefined) return EMPTY;
  const subject = updates.get(id) ?? new Subject<AgentRuntimeView>();
  updates.set(id, subject);
  return subject.asObservable();
}
beforeEach(() => {
  // The global autocomplete fixture stubs body events; real portal menus need native delegation.
  document.body.addEventListener = EventTarget.prototype.addEventListener;
  document.body.removeEventListener = EventTarget.prototype.removeEventListener;
  vi.clearAllMocks();
  updates.clear();
  window.observables.agentInstance.subscribeToAgentUpdates = subscribeToAgentUpdates;
  useParticipantDraftStore.setState({ pending: {} });
  getAgentMetadata.mockImplementation(async (id: string) => (id === 'current' ? agent : { id, name: 'Live ' + id, avatarUrl: 'https://example.test/' + id + '.png' }));
  updateAgent.mockResolvedValue({});
  uploadAgentAvatar.mockImplementation(async (id: string, avatarUrl: string) => {
    updates.get(id)?.next({ ...agent, id, avatarUrl });
    return { avatarUrl };
  });
  services.agentInstance = { getAgentMetadata, updateAgent, uploadAgentAvatar };
});

describe('Desktop participant binding', () => {
  it('copies the visible name, current conversation, message anchor and full text on demand', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const { result } = renderHook(() => useDesktopParticipants('current', agent, [message]));
      await waitFor(() => {
        expect(result.current.participants.byConversationId?.current).toBeDefined();
      });
      const participants = result.current.participants;
      expect(participants.canOpen?.(participants.agent!)).toBe(false);
      expect(participants.canOpen?.(participants.user!)).toBe(true);
      const copy = participants.onCopyMessageAction!;
      const context = { conversationId: 'current', messageId: message.messageId, signal: new AbortController().signal };
      await copy({ ...context, action: 'copy-name', text: '小柚' });
      await copy({ ...context, action: 'copy-conversation-link' });
      await copy({ ...context, action: 'copy-message-link' });
      await copy({ ...context, action: 'copy-message', text: message.content });
      expect(loadDesktopCanonicalMessage).not.toHaveBeenCalled();
      vi.mocked(loadDesktopCanonicalMessage).mockResolvedValueOnce({ ...message, content: 'Full text', parts: [{ type: 'text', text: 'Full text' }] });
      await copy({ ...context, action: 'copy-message' });
      await expect(copy({ ...context, action: 'copy-message', signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
      expect(loadDesktopCanonicalMessage).toHaveBeenCalledOnce();
      expect(writeText.mock.calls.flat()).toEqual([
        '小柚',
        'tidgi-test://agent?conversationId=current',
        'tidgi-test://agent?conversationId=current&messageId=reply',
        'A reply',
        'Full text',
      ]);
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
  it('shares visible tool targets with inbox identities and releases only unused targets', async () => {
    const inbox = {
      ...message,
      metadata: { conversationInbox: { references: [{ sourceConversationId: 'source', sourceTitle: 'Snapshot', messages: [{ messageId: 'anchor' }] }] } },
    };
    const original = JSON.stringify(inbox);
    const { result, unmount } = renderHook(() => useDesktopParticipants('current', agent, [inbox]));
    await waitFor(() => {
      expect(result.current.participants.byConversationId?.source?.name).toBe('Live source');
    });
    let releaseSource: () => void = () => {};
    let releaseTarget: () => void = () => {};
    let releaseDuplicate: () => void = () => {};
    act(() => {
      releaseSource = result.current.participants.observeConversation!('source');
      releaseTarget = result.current.participants.observeConversation!('target');
      releaseDuplicate = result.current.participants.observeConversation!('target');
    });
    await waitFor(() => {
      expect(result.current.participants.byConversationId?.target?.name).toBe('Live target');
    });
    expect(getAgentMetadata.mock.calls.map(([id]) => String(id)).sort()).toEqual(['current', 'source', 'target']);
    expect(updates.get('target')?.observed).toBe(true);
    act(() => {
      updates.get('target')?.next({ ...agent, id: 'target', name: 'Renamed', avatarUrl: 'data:image/png;base64,new' });
    });
    expect(result.current.participants.byConversationId?.target).toMatchObject({ name: 'Renamed', avatarUrl: 'data:image/png;base64,new' });
    expect(JSON.stringify(inbox)).toBe(original);
    act(() => {
      releaseTarget();
      releaseSource();
    });
    expect(updates.get('target')?.observed).toBe(true);
    expect(updates.get('source')?.observed).toBe(true);
    act(() => {
      releaseDuplicate();
    });
    expect(updates.get('target')?.observed).toBe(false);
    expect(getAgentMetadata).toHaveBeenCalledTimes(3);
    unmount();
    expect(updates.get('source')?.observed).toBe(false);
  });
  it('uses every structured inbox source and keeps the local user separate', async () => {
    const inbox = {
      ...message,
      role: 'user' as const,
      metadata: {
        conversationInbox: {
          references: [{ sourceConversationId: 'source-a', sourceTitle: 'A', messages: [{ messageId: 'source-message' }] }, { sourceConversationId: 'source-b', sourceTitle: 'B' }],
        },
      },
    };
    const { result } = renderHook(() => useDesktopParticipants('current', agent, [inbox]));
    await waitFor(() => {
      expect(result.current.participants.byMessageId?.reply).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'source-a', name: 'Live source-a' }), expect.objectContaining({ id: 'source-b', name: 'Live source-b' })]),
      );
    });
    expect(result.current.participants.user?.name).toBe('Alice');
    const identity = (result.current.participants.byMessageId?.reply as readonly { id: string; name: string; conversationId: string }[])[0];
    await result.current.participants.onOpen?.(identity, { conversationId: 'current', signal: new AbortController().signal });
    expect(openDesktopToolConversation).toHaveBeenCalledWith({ conversationId: 'source-a', title: 'Live source-a', messageId: 'source-message' });
  });
  it('refreshes source identities across mounted conversations and releases subscriptions', async () => {
    const inbox = { ...message, metadata: { conversationInbox: { references: [{ sourceConversationId: 'source', sourceTitle: 'Source' }] } } };
    const first = renderHook(() => useDesktopParticipants('current', agent, [inbox]));
    const second = renderHook(() => useDesktopParticipants('other', { ...agent, id: 'other' }, [inbox]));
    await waitFor(() => {
      expect(updates.get('source')?.observed).toBe(true);
    });
    act(() => {
      updates.get('source')!.next({ ...agent, id: 'source', name: 'Updated source', avatarUrl: 'data:image/png;base64,new' });
    });
    for (const hook of [first, second]) {
      expect(hook.result.current.participants.byMessageId?.reply).toEqual([expect.objectContaining({ name: 'Updated source', avatarUrl: 'data:image/png;base64,new' })]);
    }
    first.unmount();
    second.unmount();
    expect(updates.get('source')?.observed).toBe(false);
  });
  it('uploads a thumbnail through the synchronized avatar command and refreshes the identity', async () => {
    vi.mocked(pickDesktopAvatar).mockResolvedValue(new File(['png'], 'avatar.png', { type: 'image/png' }));
    vi.mocked(createDesktopAvatarThumbnail).mockResolvedValue('data:image/png;base64,verified');
    const { result } = renderHook(() => useDesktopParticipants('current', agent, [message]));
    await act(async () => {
      await result.current.participants.uploadAvatar?.(result.current.participants.agent!, { conversationId: 'current', signal: new AbortController().signal });
    });
    expect(uploadAgentAvatar).toHaveBeenCalledWith('current', 'data:image/png;base64,verified');
    expect(updateAgent).not.toHaveBeenCalled();
    expect(result.current.participants.agent?.avatarUrl).toBe('data:image/png;base64,verified');
  });
  it('routes a source generation request to that source draft without executing a run', async () => {
    const { result } = renderHook(() => useDesktopParticipants('current', agent, [message]));
    await act(async () => {
      await result.current.participants.generateAvatar?.({ id: 'source', conversationId: 'source', name: 'Source' }, {
        conversationId: 'current',
        signal: new AbortController().signal,
      });
    });
    expect(useParticipantDraftStore.getState().pending.source?.text).toContain('GeneratePrompt:Source');
    expect(useParticipantDraftStore.getState().pending.current).toBeUndefined();
    expect(openDesktopToolConversation).toHaveBeenCalledWith({ conversationId: 'source', title: 'Source' });
    expect(updateAgent).not.toHaveBeenCalled();
  });
  it('removes a queued source draft when navigation fails', async () => {
    vi.mocked(openDesktopToolConversation).mockRejectedValueOnce(new Error('missing conversation'));
    const { result } = renderHook(() => useDesktopParticipants('current', agent, [message]));
    await act(async () => {
      await expect(result.current.participants.generateAvatar?.({ id: 'source', name: 'Source' }, { conversationId: 'current', signal: new AbortController().signal })).rejects
        .toThrow('missing conversation');
    });
    expect(useParticipantDraftStore.getState().pending.source).toBeUndefined();
  });
  it('renders host identities and right-click generation appends a real editable composer draft without sending', async () => {
    const sendMessage = vi.fn();
    const messages = [message];
    function Host() {
      const binding = useDesktopParticipants('current', agent, messages);
      const adapter: WebMemeLoopChatAdapter = {
        conversationId: 'current',
        messages,
        ...binding,
        isRunning: false,
        isLoading: false,
        error: null,
        sendMessage,
        cancel: vi.fn(),
        deleteTurn: vi.fn(),
        retryTurn: vi.fn(),
      };
      return (
        <MemeLoopRuntimeProvider adapter={adapter}>
          <MemeLoopMessage message={message} participants={binding.participants} />
          <MemeLoopComposer />
        </MemeLoopRuntimeProvider>
      );
    }
    render(<Host />);
    expect(screen.getByText('Current conversation')).toBeInTheDocument();
    expect(screen.getByTestId('participant-identicon')).toHaveAttribute('data-identicon-seed', 'current:current');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'My existing draft' } });
    fireEvent.contextMenu(screen.getByTestId('message-participant'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Chat.Participant.Generate' }));
    await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue('My existing draft\n\nChat.Participant.GeneratePrompt:Current conversation'));
    expect(sendMessage).not.toHaveBeenCalled();
    expect(useParticipantDraftStore.getState().pending.current).toBeUndefined();
  });
});

it('uses saved short names for identities while leaving descriptive metadata names intact', async () => {
  const metadata = { ...agent, name: 'A detailed release investigation', shortName: 'Astra' };
  getAgentMetadata.mockResolvedValue(metadata);
  const { result } = renderHook(() => useDesktopParticipants('current', metadata, []));
  await waitFor(() => {
    expect(result.current.participants.agent?.name).toBe('Astra');
  });
  act(() => {
    updates.get('current')?.next({ ...metadata, name: 'Manually renamed release investigation' });
  });
  expect(result.current.participants.agent?.name).toBe('Astra');
  expect(metadata.name).toBe('A detailed release investigation');
});
