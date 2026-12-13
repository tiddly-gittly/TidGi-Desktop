import { act, renderHook, waitFor } from '@testing-library/react';
import type { ConversationListPage, ConversationListPageSuccess } from 'memeloop';
import { BehaviorSubject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { type DesktopConversationDirectoryClient, useConversationDirectory } from '../useConversationDirectory';

function page(title: string, revision = '1'): ConversationListPageSuccess {
  return {
    reset: false,
    revision,
    total: 21,
    items: [{
      conversationId: title,
      title,
      definitionId: 'definition',
      originNodeId: 'phone',
      originClock: 1,
      lastMessageTimestamp: 1,
      lastMessagePreview: '',
      messageCount: 0,
      isUserInitiated: true,
    }],
    hasMoreBefore: true,
    hasMoreAfter: false,
    startCursor: 'first',
    endCursor: 'last',
  };
}

describe('open desktop conversation directory', () => {
  it('refreshes on committed notifications, keeps bounded revisioned paging and unsubscribes', async () => {
    const changes = new BehaviorSubject<null>(null);
    const list = vi.fn<DesktopConversationDirectoryClient['list']>().mockResolvedValue(page('existing'));
    const client = { list, observe: (listener: () => void) => changes.subscribe(listener) };
    const { result, rerender, unmount } = renderHook(({ open }) => useConversationDirectory(open, client), { initialProps: { open: true } });
    await waitFor(() => {
      expect(result.current.page?.items[0].title).toBe('existing');
    });
    list.mockResolvedValue(page('phone-created', '2'));
    act(() => {
      changes.next(null);
    });
    await waitFor(() => {
      expect(result.current.page?.items[0].title).toBe('phone-created');
    });
    await act(() => result.current.older());
    expect(list).toHaveBeenLastCalledWith({ limit: 20, maxBytes: 256 * 1024, beforeCursor: 'last', expectedRevision: '2' });
    list.mockResolvedValueOnce({ reset: true, revision: '3' }).mockResolvedValue(page('renamed', '3'));
    await act(() => result.current.newer());
    expect(result.current.page?.items[0].title).toBe('renamed');
    rerender({ open: false });
    const calls = list.mock.calls.length;
    act(() => {
      changes.next(null);
    });
    expect(list).toHaveBeenCalledTimes(calls);
    unmount();
    expect(changes.observed).toBe(false);
  });

  it('ignores an older page response after a newer directory invalidation', async () => {
    const changes = new BehaviorSubject<null>(null);
    let resolve!: (page: ConversationListPage) => void;
    const list = vi.fn<DesktopConversationDirectoryClient['list']>().mockImplementationOnce(() =>
      new Promise(done => {
        resolve = done;
      })
    ).mockResolvedValue(page('fresh', '2'));
    const client = { list, observe: (listener: () => void) => changes.subscribe(listener) };
    const { result } = renderHook(() => useConversationDirectory(true, client));
    act(() => {
      changes.next(null);
    });
    await waitFor(() => {
      expect(result.current.page?.items[0].title).toBe('fresh');
    });
    await act(async () => {
      resolve(page('stale'));
      await Promise.resolve();
    });
    expect(result.current.page?.items[0].title).toBe('fresh');
  });
});
