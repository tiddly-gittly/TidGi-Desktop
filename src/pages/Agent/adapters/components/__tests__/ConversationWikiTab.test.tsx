import type { ConversationLocations } from '@services/agentInstance/interface';
import { WindowNames } from '@services/windows/WindowProperties';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React, { useEffect, useState } from 'react';
import { BehaviorSubject, Subject } from 'rxjs';
import { afterEach, expect, it, vi } from 'vitest';
import { type IWikiEmbedTab, TabState, TabType } from '../../../types/tab';
import { ConversationWikiTab } from '../ConversationWikiTab';

const { service, observables } = window;
const first = 'http+tidgi-wiki://984afb57-c332-4409-9d71-a85daf97de91/';
const second = 'http+tidgi-wiki://ebc2b5d4-9dea-46ba-a18f-bfbb5d1ea6b8/';
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Object.assign(window, { service, observables });
});

const notes = { id: 'notes', name: 'Local notes', wikiFolderLocation: 'notes' };
const devices = (offline: boolean) => [{
  peerId: 'server',
  displayName: 'Server',
  trusted: true,
  capabilities: { agentLoop: true },
  reachability: { state: offline ? 'offline' : 'online' },
}];

function show({ tab, locations = {}, openConversationWiki = vi.fn().mockResolvedValue(first), offline = false, wake }: {
  tab?: Partial<IWikiEmbedTab>;
  locations?: ConversationLocations;
  openConversationWiki?: ReturnType<typeof vi.fn>;
  offline?: boolean;
  wake?: Promise<undefined>;
} = {}) {
  const tabs$ = new BehaviorSubject<IWikiEmbedTab[]>([{
    id: 'wiki-tab',
    type: TabType.WIKI_EMBED,
    title: 'Wiki',
    state: TabState.ACTIVE,
    isPinned: false,
    createdAt: 1,
    updatedAt: 1,
    conversationId: 'chat',
    peerId: 'server',
    workspaceId: 'default',
    ...tab,
  }]);
  const updateTab = vi.fn(async (id: string, patch: Partial<IWikiEmbedTab>) => {
    tabs$.next(tabs$.value.map(item => item.id === id ? { ...item, ...patch } : item));
  });
  const devices$ = new BehaviorSubject(devices(offline));
  const workspaces$ = new BehaviorSubject<Record<string, typeof notes>>({ notes });
  const changeConversation = vi.fn();
  const closeConversationWiki = vi.fn().mockResolvedValue(undefined);
  const wakeUpWorkspaceView = vi.fn(() => wake ?? Promise.resolve(undefined));
  const setViewBounds = vi.fn().mockResolvedValue(undefined);
  const conversationLocationsChanged$ = new Subject<string>();
  const getConversationLocations = vi.fn().mockResolvedValue(locations);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 100, 350, 500));
  Object.assign(window, {
    service: {
      agentBrowser: { updateTab },
      deviceNetwork: { getLocalIdentity: async () => ({ peerId: 'desktop' }) },
      agentInstance: {
        getConversationLocations,
        setConversationLocation: changeConversation,
        setConversationWorkspace: changeConversation,
        setConversationResources: changeConversation,
        listConversationWikis: async () => [{ workspaceId: 'other', title: 'Other' }, { workspaceId: 'notes', title: 'Notes' }],
        openConversationWiki,
        closeConversationWiki,
      },
      workspaceView: { wakeUpWorkspaceView },
      view: { setViewBounds },
      native: { log: vi.fn() },
    },
    observables: {
      agentBrowser: { tabs$ },
      agentInstance: { conversationLocationsChanged$ },
      deviceNetwork: { devices$ },
      workspace: { workspaces$ },
    },
  });
  function ControlledTab() {
    const [current, setCurrent] = useState(tabs$.value[0]);
    useEffect(() => {
      const subscription = tabs$.subscribe(items => {
        setCurrent(items[0]);
      });
      return () => {
        subscription.unsubscribe();
      };
    }, []);
    return <ConversationWikiTab tab={current} />;
  }
  const view = render(<ControlledTab />);
  const setOffline = (next: boolean) => {
    act(() => {
      devices$.next(devices(next));
    });
  };
  return {
    ...view,
    setOffline,
    workspaces$,
    tabs$,
    updateTab,
    changeConversation,
    openConversationWiki,
    closeConversationWiki,
    wakeUpWorkspaceView,
    setViewBounds,
    conversationLocationsChanged$,
    getConversationLocations,
  };
}

it('opens on first connection and preserves the editing frame across later disconnects', async () => {
  const { setOffline, openConversationWiki, closeConversationWiki } = show({ offline: true });
  await screen.findByRole('option', { name: 'Server' });
  expect(screen.getByRole('alert')).toBeInTheDocument();
  expect(openConversationWiki).not.toHaveBeenCalled();
  setOffline(false);
  const frame = await screen.findByTitle(/TiddlyWiki.*Server/);
  setOffline(true);
  expect(screen.getByTitle(/TiddlyWiki.*Server/)).toBe(frame);
  setOffline(false);
  expect(await screen.findByTitle(/TiddlyWiki.*Server/)).toBe(frame);
  expect(openConversationWiki).toHaveBeenCalledOnce();
  expect(closeConversationWiki).not.toHaveBeenCalled();
});

it('opens the execution default in a sandbox and closes each URL on device change and unmount', async () => {
  const { openConversationWiki, closeConversationWiki, updateTab, changeConversation, unmount } = show({
    openConversationWiki: vi.fn().mockResolvedValueOnce(first).mockResolvedValue(second),
  });
  const frame = await screen.findByTitle(/TiddlyWiki.*Server/);
  expect(frame.tagName).toBe('IFRAME');
  expect(frame).toHaveAttribute('src', first);
  expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-downloads allow-popups');
  expect(openConversationWiki).toHaveBeenCalledWith('chat', 'server', 'default');
  fireEvent.change(screen.getByRole('combobox', { name: /Location.Device/ }), { target: { value: 'desktop' } });
  expect(await screen.findByTitle(/TiddlyWiki.*ThisDevice/)).toHaveAttribute('src', second);
  expect(updateTab.mock.calls).toStrictEqual([['wiki-tab', { peerId: undefined, workspaceId: 'default', title: expect.stringMatching(/WikiReader.Default/) }]]);
  expect(changeConversation).not.toHaveBeenCalled();
  expect(openConversationWiki).toHaveBeenLastCalledWith('chat', null, 'default');
  expect(closeConversationWiki.mock.calls).toEqual([[first]]);
  unmount();
  expect(closeConversationWiki.mock.calls).toEqual([[first], [second]]);
});

it('uses the existing local View until switching to a remote Wiki with the same ID', async () => {
  const ready = Promise.withResolvers<undefined>();
  const { wakeUpWorkspaceView, setViewBounds, openConversationWiki, updateTab, changeConversation } = show({
    tab: { peerId: undefined, workspaceId: 'notes' },
    locations: { wiki: { nodeId: 'server', workspaceId: 'notes' } },
    wake: ready.promise,
  });
  await screen.findByTestId('wiki-embed-view');
  expect(wakeUpWorkspaceView).toHaveBeenCalledWith('notes');
  expect(setViewBounds).not.toHaveBeenCalled();
  expect(openConversationWiki).not.toHaveBeenCalled();
  ready.resolve(undefined);
  await waitFor(() => {
    expect(setViewBounds).toHaveBeenCalledWith('notes', WindowNames.main, { x: 400, y: 100, width: 350, height: 500 });
  });
  fireEvent.change(screen.getByRole('combobox', { name: /Location.Device/ }), { target: { value: 'server' } });
  expect(await screen.findByTitle(/TiddlyWiki.*Server/)).toHaveAttribute('src', first);
  expect(updateTab).toHaveBeenCalledWith('wiki-tab', { peerId: 'server', workspaceId: 'notes', title: 'notes' });
  expect(openConversationWiki).toHaveBeenCalledWith('chat', 'server', 'notes');
  expect(changeConversation).not.toHaveBeenCalled();
  expect(setViewBounds).toHaveBeenLastCalledWith('notes', WindowNames.main, undefined);
  expect(screen.queryByTestId('wiki-embed-view')).toBeNull();
});

it('never substitutes a default or remote Wiki for a missing local tab, and follows workspace availability', async () => {
  const { workspaces$, openConversationWiki, wakeUpWorkspaceView, setViewBounds, updateTab } = show({
    tab: { peerId: undefined, workspaceId: 'missing', title: 'Missing' },
    locations: { wiki: { nodeId: 'server', workspaceId: 'notes' } },
  });
  await screen.findByRole('option', { name: 'Server' });
  expect(screen.getByRole('alert')).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: /Workspace.Label/ })).toHaveValue('missing');
  expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
  act(() => {
    workspaces$.next({ notes, missing: { ...notes, id: 'missing', name: 'Restored' } });
  });
  await screen.findByTestId('wiki-embed-view');
  expect(wakeUpWorkspaceView.mock.calls).toEqual([['missing']]);
  act(() => {
    workspaces$.next({ notes });
  });
  expect(screen.getByRole('alert')).toBeInTheDocument();
  expect(setViewBounds).toHaveBeenLastCalledWith('missing', WindowNames.main, undefined);
  expect(openConversationWiki).not.toHaveBeenCalled();
  expect(updateTab).not.toHaveBeenCalled();
});

it('prioritizes attached Wikis, persists only the tab selection and closes a late frame', async () => {
  const old = Promise.withResolvers<string>();
  const locations: ConversationLocations = {
    wiki: { nodeId: 'server', workspaceId: 'notes' },
    resources: [
      { type: 'folder', nodeId: 'server', path: '/ignore' },
      { type: 'wiki', nodeId: 'desktop', workspaceId: 'notes', name: 'Local only' },
      { type: 'wiki', nodeId: 'server', workspaceId: 'extra', name: 'Attached' },
      { type: 'wiki', nodeId: 'server', workspaceId: 'notes', name: 'Remote notes' },
    ],
  };
  const view = show({
    tab: { workspaceId: 'notes' },
    locations,
    openConversationWiki: vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(second),
  });
  const { openConversationWiki, closeConversationWiki, wakeUpWorkspaceView, conversationLocationsChanged$, getConversationLocations } = view;
  await screen.findByRole('option', { name: 'Other' });
  const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: /Workspace.Label/ });
  expect(Array.from(picker.options, option => option.value)).toEqual(['extra', 'notes', 'default', 'other']);
  expect(picker.selectedOptions[0].text).toBe('Remote notes');
  expect(openConversationWiki).toHaveBeenCalledWith('chat', 'server', 'notes');
  expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
  fireEvent.change(picker, { target: { value: 'extra' } });
  expect(await screen.findByTitle(/Attached/)).toHaveAttribute('src', second);
  expect(view.updateTab.mock.calls).toEqual([['wiki-tab', { peerId: 'server', workspaceId: 'extra', title: 'Attached' }]]);
  expect(view.tabs$.value[0]).toMatchObject({ conversationId: 'chat', peerId: 'server', workspaceId: 'extra', title: 'Attached' });
  expect(view.changeConversation).not.toHaveBeenCalled();
  expect(openConversationWiki).toHaveBeenLastCalledWith('chat', 'server', 'extra');
  await act(async () => {
    old.resolve(first);
    getConversationLocations.mockResolvedValue({ resources: [{ type: 'wiki', nodeId: 'server', workspaceId: 'new', name: 'New' }] });
    conversationLocationsChanged$.next('chat');
  });
  expect(closeConversationWiki.mock.calls).toEqual([[first]]);
  expect(picker.options[0].text).toBe('New');
  expect(picker.value).toBe('extra');
  expect(screen.getByTitle(/TiddlyWiki/)).toHaveAttribute('src', second);
  expect(openConversationWiki).toHaveBeenCalledTimes(2);
});

it('keeps a standalone tab and its editing frame unchanged when saving a selection fails', async () => {
  const { updateTab, getConversationLocations, changeConversation, openConversationWiki, closeConversationWiki } = show({
    tab: { conversationId: undefined, workspaceId: 'notes' },
  });
  const frame = await screen.findByTitle(/TiddlyWiki.*Server/);
  expect(openConversationWiki).toHaveBeenCalledWith('wiki-tab', 'server', 'notes');
  expect(getConversationLocations).not.toHaveBeenCalled();
  updateTab.mockRejectedValueOnce(new Error('save failed'));
  const picker = screen.getByRole('combobox', { name: /Workspace.Label/ });
  fireEvent.change(picker, { target: { value: 'other' } });
  await screen.findByRole('alert');
  expect(updateTab).toHaveBeenCalledWith('wiki-tab', { peerId: 'server', workspaceId: 'other', title: 'Other' });
  expect(picker).toBeEnabled();
  expect(picker).toHaveValue('notes');
  expect(screen.getByTitle(/TiddlyWiki/)).toBe(frame);
  expect(closeConversationWiki).not.toHaveBeenCalled();
  expect(changeConversation).not.toHaveBeenCalled();
});

it('rejects foreign frame URLs and retries after a failed open', async () => {
  const open = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('https://example.org/').mockResolvedValue(first);
  show({ openConversationWiki: open });
  await screen.findByRole('option', { name: 'Server' });
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
  await screen.findByRole('alert');
  expect(screen.queryByTitle(/TiddlyWiki/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
  expect(await screen.findByTitle(/TiddlyWiki/)).toHaveAttribute('src', first);
});

it('releases the current URL on refresh and the pending replacement after closing the reader', async () => {
  const pending = Promise.withResolvers<string>();
  const { unmount, closeConversationWiki } = show({ openConversationWiki: vi.fn().mockResolvedValueOnce(first).mockReturnValueOnce(pending.promise) });
  await screen.findByTitle(/TiddlyWiki/);
  fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
  expect(closeConversationWiki.mock.calls).toEqual([[first]]);
  unmount();
  await act(async () => {
    pending.resolve(second);
  });
  expect(closeConversationWiki.mock.calls).toEqual([[first], [second]]);
});
