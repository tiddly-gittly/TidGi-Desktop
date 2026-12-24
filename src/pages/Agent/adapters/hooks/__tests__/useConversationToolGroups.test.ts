import { CHAT_WIKI_REFRESH_INTERVAL_MS } from '@/constants/agent';
import { act, renderHook } from '@testing-library/react';
import { Subject } from 'rxjs';
import { expect, it, vi } from 'vitest';
import { useConversationToolGroups } from '../useConversationToolGroups';

it('follows the active conversation and Wiki, ignoring stale discovery requests and batched edits', async () => {
  const { service, observables, addEventListener, removeEventListener } = window;
  // The shared jsdom harness replaces window's listener methods with no-op spies.
  const events = new EventTarget();
  const workspaceChanges = new Subject<{ conversationId: string; workspaceId: string }>();
  const firstWiki = new Subject<void>();
  const secondWiki = new Subject<void>();
  const stale = Promise.withResolvers<string[]>();
  const getConversationToolGroups = vi.fn()
    .mockResolvedValueOnce(['conversation_send'])
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(['wiki_second'])
    .mockResolvedValueOnce(['wiki_updated'])
    .mockResolvedValueOnce(['generateImage']);
  Object.assign(window, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    service: {
      agentInstance: { getConversationWorkspace: async () => 'first', getConversationToolGroups },
    },
    observables: {
      agentInstance: { conversationWorkspaceChanged$: workspaceChanges },
      wiki: { getWikiChangeObserver$: (id: string) => id === 'first' ? firstWiki : secondWiki },
    },
  });
  vi.useFakeTimers();
  try {
    const { result, rerender, unmount } = renderHook((id?: string) => useConversationToolGroups(id, 'persona'), { initialProps: undefined as string | undefined });
    expect(getConversationToolGroups).not.toHaveBeenCalled();
    const tick = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CHAT_WIKI_REFRESH_INTERVAL_MS);
      });
    };
    rerender('chat');
    await tick();
    expect(result.current).toEqual(['conversation_send']);
    expect(getConversationToolGroups).toHaveBeenCalledWith('chat');
    workspaceChanges.next({ conversationId: 'other', workspaceId: 'unknown' });
    firstWiki.next();
    firstWiki.next();
    await tick();
    expect(getConversationToolGroups).toHaveBeenCalledTimes(2);
    workspaceChanges.next({ conversationId: 'chat', workspaceId: 'second' });
    await tick();
    expect(result.current).toEqual(['wiki_second']);
    stale.resolve(['wiki_stale']);
    firstWiki.next();
    await tick();
    expect(result.current).toEqual(['wiki_second']);
    secondWiki.next();
    await tick();
    expect(result.current).toEqual(['wiki_updated']);
    events.dispatchEvent(new Event('focus'));
    await tick();
    expect(result.current).toEqual(['generateImage']);
    unmount();
    secondWiki.next();
    events.dispatchEvent(new Event('focus'));
    await tick();
    expect(getConversationToolGroups).toHaveBeenCalledTimes(5);
  } finally {
    vi.useRealTimers();
    Object.assign(window, { service, observables, addEventListener, removeEventListener });
  }
});
