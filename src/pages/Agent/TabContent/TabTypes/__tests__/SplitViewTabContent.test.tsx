import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type IChatTab, type ISplitViewTab, type TabItem, TabState, TabType } from '../../../types/tab';
import { SplitViewTabContent } from '../SplitViewTabContent';

const { updateSplitRatio, rendered } = vi.hoisted(() => ({
  updateSplitRatio: vi.fn(async (_ratio: number) => {}),
  rendered: vi.fn(),
}));

vi.mock('../../../store/tabStore', () => ({
  useTabStore: (select: (state: { updateSplitRatio: typeof updateSplitRatio }) => unknown) => select({ updateSplitRatio }),
}));
vi.mock('../../TabContentView', () => ({
  TabContentView: ({ tab, isSplitView }: { tab: TabItem; isSplitView: boolean }) => {
    rendered(tab.id, isSplitView);
    return <input aria-label={tab.id} data-split-mode={String(isSplitView)} />;
  },
}));

const chat: IChatTab = { type: TabType.CHAT, id: 'chat', title: 'Chat', state: TabState.ACTIVE, isPinned: false, createdAt: 1, updatedAt: 1 };
const wiki: TabItem = { ...chat, id: 'wiki', type: TabType.WIKI_EMBED, workspaceId: 'notes' };
const split: ISplitViewTab = { ...chat, id: 'pair', type: TabType.SPLIT_VIEW, childTabs: [chat, wiki], splitRatio: 50 };
const realign = vi.fn().mockResolvedValue(undefined);
const { service } = window;
const pointer = { pointerId: 7, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 500 };

function renderPair() {
  const view = render(<SplitViewTabContent tab={split} />);
  const grid = screen.getByTestId('split-view-container');
  const divider = screen.getByRole('separator');
  vi.spyOn(grid, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 500));
  const capture = vi.fn();
  const release = vi.fn();
  Object.assign(divider, { setPointerCapture: capture, hasPointerCapture: () => true, releasePointerCapture: release });
  return { ...view, grid, divider, capture, release };
}

describe('SplitViewTabContent', () => {
  beforeAll(() => {
    // The global autocomplete mock disables window events, including pointer capture fallback.
    const { addEventListener, removeEventListener } = window;
    const { jsdom } = globalThis as typeof globalThis & { jsdom: { window: Window } };
    window.addEventListener = jsdom.window.addEventListener.bind(jsdom.window);
    window.removeEventListener = jsdom.window.removeEventListener.bind(jsdom.window);
    return () => {
      Object.assign(window, { addEventListener, removeEventListener });
    };
  });

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(window, { service: { ...service, workspaceView: { ...service.workspaceView, realignActiveWorkspace: realign } } });
  });

  afterEach(() => {
    Object.assign(window, { service });
    vi.restoreAllMocks();
  });

  it('keeps the chat draft through standalone, right pane, single pane and standalone layouts', () => {
    const { rerender } = render(<SplitViewTabContent tab={chat} />);
    const input = screen.getByLabelText('chat');
    const grid = screen.getByTestId('split-view-container');
    fireEvent.change(input, { target: { value: 'unsent' } });
    expect(input).toHaveAttribute('data-split-mode', 'false');
    expect(input.parentElement).not.toHaveAttribute('data-split');
    expect(screen.queryByRole('separator')).toBeNull();
    rerender(<SplitViewTabContent tab={{ ...split, childTabs: [wiki, { ...chat }] }} />);
    expect(screen.getByLabelText('chat')).toBe(input);
    expect(input).toHaveAttribute('data-split-mode', 'true');
    expect(input.parentElement).toHaveStyle({ padding: '4px' });
    expect(grid).toHaveAttribute('data-paired');
    rerender(<SplitViewTabContent tab={{ ...split, childTabs: [chat] }} />);
    expect(screen.getByLabelText('chat')).toBe(input);
    expect(screen.queryByRole('separator')).toBeNull();
    expect(grid).toHaveStyle({ gridTemplateColumns: 'minmax(0, 1fr)' });
    rerender(<SplitViewTabContent tab={chat} />);
    expect(screen.getByLabelText('chat')).toBe(input);
    expect(input).toHaveValue('unsent');
    expect(input).toHaveAttribute('data-split-mode', 'false');
    expect(input.parentElement).not.toHaveAttribute('data-split');
  });

  it('previews within bounds without rendering either pane and commits only the captured pointer on release', async () => {
    const { grid, divider, capture, release, rerender } = renderPair();
    const left = screen.getByLabelText('chat');
    const right = screen.getByLabelText('wiki');
    expect(divider).toHaveStyle({ width: '6px' });
    expect(divider).toHaveAttribute('aria-orientation', 'vertical');
    expect(divider).toHaveAttribute('aria-valuemin', '20');
    expect(divider).toHaveAttribute('aria-valuemax', '80');
    fireEvent.pointerDown(divider, pointer);
    expect(capture).toHaveBeenCalledWith(7);
    fireEvent.pointerMove(window, { ...pointer, clientX: 10 });
    expect(divider).toHaveAttribute('aria-valuenow', '20');
    fireEvent.pointerMove(window, { ...pointer, clientX: 950 });
    expect(grid.style.getPropertyValue('--split-ratio')).toBe('80%');
    fireEvent.pointerMove(window, { ...pointer, pointerId: 8 });
    fireEvent.pointerUp(window, { ...pointer, pointerId: 8 });
    expect(divider).toHaveAttribute('aria-valuenow', '80');
    expect(updateSplitRatio).not.toHaveBeenCalled();
    expect(realign).not.toHaveBeenCalled();
    expect(rendered).toHaveBeenCalledTimes(2);
    fireEvent.pointerMove(window, { ...pointer, clientX: 645 });
    fireEvent.pointerUp(window, { ...pointer, clientX: 645 });
    expect(release).toHaveBeenCalledWith(7);
    expect(grid).not.toHaveAttribute('data-dragging');
    expect(updateSplitRatio).toHaveBeenCalledExactlyOnceWith(64.5);
    rerender(<SplitViewTabContent tab={{ ...split, splitRatio: 64.5 }} />);
    expect(screen.getByLabelText('chat')).toBe(left);
    expect(screen.getByLabelText('wiki')).toBe(right);
    expect(rendered).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(realign).toHaveBeenCalledOnce();
    });
  });

  it.each(['pointercancel', 'lostpointercapture', 'blur', 'missed release'])('rolls back on %s without saving or leaving listeners behind', event => {
    const { grid, divider, release } = renderPair();
    fireEvent.pointerDown(divider, pointer);
    fireEvent.pointerMove(window, { ...pointer, clientX: 700 });
    expect(grid).toHaveAttribute('data-dragging');
    if (event === 'blur') fireEvent.blur(window);
    else if (event === 'missed release') fireEvent.pointerMove(window, { ...pointer, buttons: 0, clientX: 710 });
    else fireEvent(divider, new PointerEvent(event, { ...pointer, bubbles: true }));
    expect(release).toHaveBeenCalledWith(7);
    expect(grid).not.toHaveAttribute('data-dragging');
    fireEvent.pointerMove(window, { ...pointer, clientX: 750 });
    fireEvent.pointerUp(window, pointer);
    expect(divider).toHaveAttribute('aria-valuenow', '50');
    expect(grid.style.getPropertyValue('--split-ratio')).toBe('50%');
    expect(updateSplitRatio).not.toHaveBeenCalled();
  });

  it('cancels an in-flight drag on tab replacement and unmount even when capture is unavailable', () => {
    const { divider, capture, rerender, unmount } = renderPair();
    capture.mockImplementation(() => {
      throw new DOMException('Pointer unavailable');
    });
    fireEvent.pointerDown(divider, pointer);
    fireEvent.pointerMove(window, { ...pointer, clientX: 700 });
    expect(divider).toHaveAttribute('aria-valuenow', '70');
    rerender(<SplitViewTabContent tab={{ ...split, id: 'other' }} />);
    fireEvent.pointerUp(window, pointer);
    expect(divider).toHaveAttribute('aria-valuenow', '50');
    fireEvent.pointerDown(divider, pointer);
    fireEvent.pointerMove(window, { ...pointer, clientX: 400 });
    unmount();
    fireEvent.pointerUp(window, pointer);
    expect(updateSplitRatio).not.toHaveBeenCalled();
  });

  it('supports keyboard resizing and clamps external ratios and arrow steps', () => {
    const { divider, rerender } = renderPair();
    expect(divider.tabIndex).toBe(0);
    rerender(<SplitViewTabContent tab={{ ...split, splitRatio: 99 }} />);
    expect(divider).toHaveAttribute('aria-valuenow', '80');
    fireEvent.keyDown(divider, { key: 'ArrowRight' });
    fireEvent.keyDown(divider, { key: 'ArrowLeft' });
    expect(divider).toHaveAttribute('aria-valuenow', '79');
    rerender(<SplitViewTabContent tab={{ ...split, splitRatio: 5 }} />);
    fireEvent.keyDown(divider, { key: 'ArrowLeft' });
    fireEvent.keyDown(divider, { key: 'ArrowRight' });
    expect(divider).toHaveAttribute('aria-valuenow', '21');
    expect(updateSplitRatio.mock.calls).toEqual([[79], [21]]);
    expect(rendered).toHaveBeenCalledTimes(2);
  });
});
