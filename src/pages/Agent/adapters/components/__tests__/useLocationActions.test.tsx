import { AgentChatShell } from '@memeloop/react-ui/agent';
import type { ConversationLocations, ConversationResource } from '@services/agentInstance/interface';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { NEVER, Subject } from 'rxjs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { useConversationFolder } from '../../hooks/useConversationFolder';
import { useConversationWorkspace } from '../../hooks/useConversationWorkspace';
import { useLocationActions } from '../useLocationActions';

const { service, observables } = window;
const path = String.raw`D:\Work files\你好`;

function setup() {
  const changes = new Subject<{ conversationId: string; folder: string | null }>();
  const locationChanges = new Subject<string>();
  const stored: ConversationLocations = {};
  const getConversationLocations = vi.fn(async () => ({ ...stored }));
  const setConversationResources = vi.fn(async (id: string, resources: ConversationResource[]) => {
    stored.resources = resources;
    locationChanges.next(id);
  });
  const listConversationWikis = vi.fn().mockResolvedValue([{ workspaceId: 'notes', title: 'Remote Notes' }]);
  const listConversationFolders = vi.fn().mockResolvedValue({ path: '/work', folders: ['docs'], parent: '/', offset: 0, total: 1 });
  const setConversationLocation = vi.fn(async (id: string, nodeId: string, change: { folder?: string | null; wiki?: string | null }) => {
    if (change.folder !== undefined) stored.folder = change.folder ? { nodeId, path: change.folder } : null;
    if (change.wiki !== undefined) stored.wiki = change.wiki ? { nodeId, workspaceId: change.wiki } : null;
    locationChanges.next(id);
  });
  const getConversationFolder = vi.fn().mockResolvedValue(null);
  const setConversationFolder = vi.fn().mockResolvedValue(undefined);
  const setConversationWorkspace = vi.fn().mockResolvedValue('notes');
  const pickDirectory = vi.fn().mockResolvedValue([path]);
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  const wiki = { id: 'notes', name: 'Notes', wikiFolderLocation: 'private-path', workspaceType: 'folder' };
  Object.assign(window, {
    service: {
      native: { pickDirectory, log: vi.fn() },
      agentInstance: {
        getConversationFolder,
        setConversationFolder,
        getConversationWorkspace: async () => undefined,
        setConversationWorkspace,
        getConversationLocations,
        setConversationResources,
        setConversationLocation,
        listConversationFolders,
        listConversationWikis,
      },
      workspace: { getWorkspacesAsList: async () => [wiki] },
    },
    observables: {
      agentInstance: { conversationFolderChanged$: changes, conversationWorkspaceChanged$: NEVER, conversationLocationsChanged$: locationChanges },
      workspace: { workspaces$: NEVER },
      wiki: { getWikiChangeObserver$: () => NEVER },
    },
  });
  function Chat({ peerId, offline = false }: { peerId?: string; offline?: boolean }) {
    const workspace = useConversationWorkspace('chat');
    const locations = useLocationActions('chat', workspace, {
      peerId,
      peers: ['peer', 'second'].map(id => ({ peerId: id, offline: offline && id === peerId })),
      localPeerId: 'home',
      deviceName: id => id === 'peer' ? 'Laptop' : id === 'second' ? 'Server' : 'Desktop',
      offline,
    }, workspace.loading);
    return (
      <AgentChatShell
        adapter={{
          conversationId: 'chat',
          messages: [],
          isRunning: false,
          isLoading: false,
          error: null,
          sendMessage,
          cancel: vi.fn(),
          deleteTurn: vi.fn(),
          retryTurn: vi.fn(),
        }}
        header={{ title: 'Chat' }}
        resolveErrorPresentation={() => null}
        genericErrorPresentation={{ title: 'Error', message: 'Failed' }}
        dialogs={<>{locations.notice}{locations.dialog}</>}
        attachmentSelector={{
          actions: locations.actions,
          loadOptions: async () => [],
          labels: { addAttachment: 'Add', addFile: 'File', noOptions: 'Empty', searchPlaceholder: 'Search' },
        }}
      />
    );
  }
  return {
    Chat,
    changes,
    pickDirectory,
    sendMessage,
    getConversationFolder,
    setConversationFolder,
    setConversationWorkspace,
    listConversationFolders,
    listConversationWikis,
    getConversationLocations,
    setConversationResources,
    setConversationLocation,
    locationChanges,
    stored,
  };
}

async function openMenu() {
  await act(async () => {
    fireEvent.click(screen.getByTestId('agent-attach-button'));
  });
}

async function choose(action: string) {
  await openMenu();
  const item = await screen.findByTestId(action);
  await waitFor(() => expect(item).not.toHaveAttribute('aria-disabled', 'true'));
  await act(async () => {
    fireEvent.click(item);
  });
}

async function switchDevice(name: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: /Chat.Location.Device/ }));
  const option = await screen.findByRole('option', { name });
  await act(async () => {
    fireEvent.click(option);
  });
}

async function reviewDefault(kind: 'folder' | 'wiki') {
  await choose(`attach-${kind}`);
  fireEvent.click(await screen.findByTestId(`conversation-default-${kind}`));
}

async function confirm(persist = false) {
  const checkbox = await screen.findByRole('checkbox', { name: 'Chat.Location.SetDefault' });
  expect(checkbox).not.toBeChecked();
  if (persist) fireEvent.click(checkbox);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: persist ? 'EditAgent.Save' : 'Chat.Location.Attach' }));
  });
}

async function clickButton(name: string | RegExp) {
  const button = await screen.findByRole('button', { name });
  await act(async () => {
    fireEvent.click(button);
  });
}

describe('Desktop conversation locations', () => {
  beforeAll(() => {
    const scrollTo = HTMLElement.prototype.scrollTo;
    HTMLElement.prototype.scrollTo = vi.fn();
    const { addEventListener, removeEventListener } = document.body;
    document.body.addEventListener = HTMLElement.prototype.addEventListener;
    document.body.removeEventListener = HTMLElement.prototype.removeEventListener;
    return () => {
      HTMLElement.prototype.scrollTo = scrollTo;
      Object.assign(document.body, { addEventListener, removeEventListener });
    };
  });
  afterEach(() => {
    Object.assign(window, { service, observables });
  });

  it('exposes Wiki binding and readiness from the existing location read and notifications', async () => {
    const { getConversationLocations, stored, locationChanges } = setup();
    stored.wiki = { nodeId: 'peer', workspaceId: 'notes' };
    const target = { localPeerId: 'home', peerId: undefined, offline: false, peers: [], deviceName: () => 'Desktop' };
    const { result } = renderHook(() => useLocationActions('chat', { workspaces: [], loading: false, select: vi.fn() }, target, false));
    expect(result.current.locationsReady).toBe(false);
    await waitFor(() => {
      expect(result.current.locationsReady).toBe(true);
    });
    expect(result.current.wikiBinding).toEqual(stored.wiki);
    expect(getConversationLocations).toHaveBeenCalledExactlyOnceWith('chat');
    stored.wiki = null;
    await act(async () => {
      locationChanges.next('chat');
    });
    expect(result.current.locationsReady).toBe(true);
    expect(result.current.wikiBinding).toBeNull();
    expect(getConversationLocations).toHaveBeenCalledTimes(2);
  });

  it('binds local resources to the conversation and sends the original draft unchanged', async () => {
    const { Chat, pickDirectory, sendMessage, setConversationFolder, setConversationWorkspace, setConversationResources } = setup();
    render(<Chat />);
    const input = screen.getByTestId('agent-message-input');
    fireEvent.change(input, { target: { value: 'Compare' } });
    await choose('attach-folder');
    expect(pickDirectory).not.toHaveBeenCalled();
    await clickButton('Chat.Location.ChooseFolder');
    expect(pickDirectory).toHaveBeenCalledExactlyOnceWith();
    expect(await screen.findByText(path)).toBeVisible();
    await confirm();
    const folder = { type: 'folder', nodeId: 'home', path };
    expect(setConversationResources).toHaveBeenCalledExactlyOnceWith('chat', [folder]);
    expect(input).toHaveValue('Compare');
    await choose('attach-wiki');
    expect(screen.getByRole('list', { name: 'Chat.Location.Attached' })).toHaveTextContent(`Desktop · ${path}`);
    const wiki = await screen.findByRole('combobox', { name: 'Chat.Workspace.Label' });
    expect(wiki).toHaveValue('');
    fireEvent.keyDown(wiki, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Notes' }));
    await confirm();
    expect(setConversationResources).toHaveBeenLastCalledWith('chat', [folder, { type: 'wiki', nodeId: 'home', workspaceId: 'notes', name: 'Notes' }]);
    expect(input).toHaveValue('Compare');
    expect(setConversationFolder).not.toHaveBeenCalled();
    expect(setConversationWorkspace).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('agent-send-button'));
    await waitFor(() => {
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ text: 'Compare', file: undefined, wikiTiddlers: undefined });
    });
    await waitFor(() => expect(input).toHaveValue(''));
  });

  it('attaches both defaults and clearing the folder default keeps both resources attached', async () => {
    const { Chat, setConversationFolder, setConversationWorkspace, stored } = setup();
    render(<Chat />);
    await choose('attach-folder');
    await clickButton('Chat.Location.ChooseFolder');
    await confirm(true);
    expect(setConversationFolder).toHaveBeenCalledExactlyOnceWith('chat', path);
    await choose('attach-wiki');
    const wiki = await screen.findByRole('combobox', { name: 'Chat.Workspace.Label' });
    fireEvent.keyDown(wiki, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Notes' }));
    await confirm(true);
    expect(setConversationWorkspace).toHaveBeenCalledExactlyOnceWith('chat', 'notes');
    await reviewDefault('folder');
    expect(screen.getByRole('dialog')).toHaveTextContent(path);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Chat.Location.ClearDefault' }));
    });
    expect(setConversationFolder).toHaveBeenLastCalledWith('chat', null);
    expect(stored.resources).toEqual([
      { type: 'folder', nodeId: 'home', path },
      { type: 'wiki', nodeId: 'home', workspaceId: 'notes', name: 'Notes' },
    ]);
    expect(screen.getByTestId('agent-message-input')).toHaveValue('');
    await choose('attach-folder');
    expect(screen.queryByTestId('conversation-default-folder')).toBeNull();
  });

  it('removes only the selected offline resource, preserving the default and newer bindings', async () => {
    const { Chat, stored, setConversationResources, setConversationLocation } = setup();
    const laptop = { type: 'folder', nodeId: 'peer', path: '/work' } as const;
    const server = { ...laptop, nodeId: 'second' };
    const wiki = { type: 'wiki', nodeId: 'peer', workspaceId: '/work' } as const;
    stored.folder = { nodeId: 'peer', path: '/work' };
    stored.resources = [laptop, server, laptop];
    render(<Chat peerId='peer' offline />);
    await choose('attach-folder');
    const list = screen.getByRole('list', { name: 'Chat.Location.Attached' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    // A new binding may reach storage before its notification reaches this dialog.
    stored.resources = [...stored.resources, wiki];
    const row = within(list).getByText('Laptop · /work').closest('li')!;
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: 'Chat.Location.Remove' }));
    });
    expect(setConversationResources).toHaveBeenCalledExactlyOnceWith('chat', [server, wiki]);
    expect(list).toHaveTextContent('Server · /work');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByTestId('conversation-default-folder')).toHaveTextContent('Laptop · /work');
    expect(setConversationLocation).not.toHaveBeenCalled();
  });

  it('retries a failed binding before setting the default and does not duplicate an existing Wiki', async () => {
    const { Chat, stored, setConversationResources, setConversationWorkspace } = setup();
    setConversationResources.mockRejectedValueOnce(new Error('unavailable'));
    render(<Chat />);
    await choose('attach-wiki');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Chat.Workspace.Label' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Notes' }));
    await confirm(true);
    expect(await screen.findByRole('alert')).toHaveTextContent('Chat.OperationError');
    expect(setConversationWorkspace).not.toHaveBeenCalled();
    await clickButton('EditAgent.Save');
    expect(setConversationWorkspace).toHaveBeenCalledExactlyOnceWith('chat', 'notes');
    await choose('attach-wiki');
    await confirm();
    expect(setConversationResources).toHaveBeenCalledTimes(2);
    expect(stored.resources).toEqual([{ type: 'wiki', nodeId: 'home', workspaceId: 'notes', name: 'Notes' }]);
  });

  it('keeps native cancellation in the dialog, retries failed saves and offers just two short entries on a remote host', async () => {
    const { Chat, pickDirectory, setConversationFolder, setConversationResources } = setup();
    pickDirectory.mockResolvedValueOnce([]);
    setConversationFolder.mockRejectedValueOnce(new Error('unavailable'));
    const view = render(<Chat />);
    await choose('attach-folder');
    await clickButton('Chat.Location.ChooseFolder');
    expect(screen.getByRole('button', { name: 'Chat.Location.Attach' })).toBeDisabled();
    expect(setConversationFolder).not.toHaveBeenCalled();
    await clickButton('Chat.Location.ChooseFolder');
    await confirm(true);
    expect(await screen.findByRole('alert')).toHaveTextContent('Chat.OperationError');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'EditAgent.Save' }));
    });
    expect(setConversationFolder.mock.calls).toEqual([['chat', path], ['chat', path]]);
    view.rerender(<Chat peerId='peer' />);
    await openMenu();
    expect(screen.getByTestId('attach-folder').textContent).toBe('Chat.Location.AttachFolder');
    expect(screen.getByTestId('attach-wiki').textContent).toBe('Chat.Location.AttachWiki');
    expect(screen.queryByTestId('conversation-default-folder')).toBeNull();
    expect(screen.queryByTestId('attach-remote-folder')).toBeNull();
    expect(screen.queryByTestId('attach-remote-wiki')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId('attach-folder'));
    });
    expect(screen.getByTestId('conversation-default-folder')).toHaveTextContent(`Desktop · ${path}`);
    expect(screen.getByRole('combobox', { name: /Chat.Location.Device/ })).toHaveTextContent('Laptop');
    await switchDevice('Desktop');
    expect(screen.queryByText('/work')).toBeNull();
    await clickButton('Chat.Location.ChooseFolder');
    await confirm();
    expect(setConversationResources).toHaveBeenCalledExactlyOnceWith('chat', [{ type: 'folder', nodeId: 'home', path }]);
    expect(screen.getByTestId('agent-message-input')).toHaveValue('');
  });

  it('does not let late folder reads or save receipts supersede a notification or leak across chats', async () => {
    const { changes, getConversationFolder, setConversationFolder } = setup();
    const initial = Promise.withResolvers<string>();
    getConversationFolder.mockReturnValueOnce(initial.promise);
    const { result, rerender, unmount } = renderHook(useConversationFolder, { initialProps: 'chat' });
    await act(async () => {
      changes.next({ conversationId: 'chat', folder: path });
      changes.next({ conversationId: 'other', folder: 'ignored' });
      initial.resolve('stale');
    });
    expect(result.current.folder).toBe(path);
    const saving = Promise.withResolvers<undefined>();
    setConversationFolder.mockReturnValueOnce(saving.promise);
    const receipt = result.current.select('old');
    rerender('other');
    await waitFor(() => {
      expect(result.current.folder).toBeNull();
    });
    await act(async () => {
      changes.next({ conversationId: 'chat', folder: 'old' });
      saving.resolve(undefined);
      await receipt;
    });
    expect(result.current.folder).toBeNull();
    unmount();
    expect(changes.observed).toBe(false);
  });

  it('browses a remote folder on demand, appends pages, goes up and attaches the selected device and path', async () => {
    const { Chat, pickDirectory, listConversationFolders, setConversationLocation, setConversationFolder, setConversationResources } = setup();
    listConversationFolders
      .mockResolvedValueOnce({ path: '/work', parent: '/', folders: ['docs'], offset: 0, total: 2, nextOffset: 1 })
      .mockResolvedValueOnce({ path: '/work', parent: '/', folders: ['notes'], offset: 1, total: 2 })
      .mockResolvedValueOnce({ path: '/work/notes', parent: '/work', folders: [], offset: 0, total: 0 });
    render(<Chat peerId='peer' />);
    expect(listConversationFolders).not.toHaveBeenCalled();
    await choose('attach-folder');
    expect(screen.getByRole('dialog')).toHaveTextContent('Laptop');
    await clickButton(/Chat.Location.MoreFolders/);
    expect(screen.getByText('docs')).toBeVisible();
    await clickButton('notes');
    expect(screen.getByText('Chat.Location.NoSubfolders')).toBeVisible();
    await clickButton('Chat.Location.ParentFolder');
    expect(listConversationFolders.mock.calls).toEqual([
      ['chat', 'peer', undefined, undefined],
      ['chat', 'peer', '/work', 1],
      ['chat', 'peer', '/work/notes', undefined],
      ['chat', 'peer', '/work', undefined],
    ]);
    await confirm();
    expect(setConversationResources).toHaveBeenCalledExactlyOnceWith('chat', [{ type: 'folder', nodeId: 'peer', path: '/work' }]);
    expect(screen.getByTestId('agent-message-input')).toHaveValue('');
    expect(pickDirectory).not.toHaveBeenCalled();
    expect(setConversationLocation).not.toHaveBeenCalled();
    expect(setConversationFolder).not.toHaveBeenCalled();
  });

  it('switches folder devices in place without reusing a previous path or changing the next dialog’s device', async () => {
    const { Chat, listConversationFolders, setConversationLocation, pickDirectory } = setup();
    const late = Promise.withResolvers<unknown>();
    listConversationFolders.mockReturnValueOnce(late.promise);
    render(<Chat />);
    await choose('attach-folder');
    const dialog = screen.getByRole('dialog');
    await clickButton('Chat.Location.ChooseFolder');
    await switchDevice('Laptop');
    expect(screen.queryByText(path)).toBeNull();
    expect(screen.getByRole('button', { name: 'Chat.Location.Attach' })).toBeDisabled();
    await switchDevice('Server');
    await act(async () => {
      late.resolve({ path: '/old', folders: [], parent: '/', offset: 0, total: 0 });
    });
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(dialog).not.toHaveTextContent('/old');
    expect(listConversationFolders.mock.calls).toEqual([['chat', 'peer', undefined, undefined], ['chat', 'second', undefined, undefined]]);
    await confirm(true);
    expect(setConversationLocation).toHaveBeenCalledExactlyOnceWith('chat', 'second', { folder: '/work' });
    expect(pickDirectory).toHaveBeenCalledOnce();
    await choose('attach-wiki');
    expect(screen.getByRole('combobox', { name: /Chat.Location.Device/ })).toHaveTextContent('Desktop');
  });

  it('can leave an offline target, reset same-ID Wiki choices, and save a localized default on another device', async () => {
    const { Chat, listConversationWikis, setConversationLocation, setConversationWorkspace } = setup();
    listConversationWikis.mockResolvedValueOnce([{ workspaceId: 'notes', title: 'Server Notes' }, { workspaceId: 'default', title: 'default' }]);
    render(<Chat peerId='peer' offline />);
    await choose('attach-wiki');
    expect(screen.getByRole('dialog')).toHaveTextContent('Chat.Location.Unavailable');
    await switchDevice('Desktop');
    const wikiInput = () => screen.getByRole('combobox', { name: 'Chat.Workspace.Label' });
    fireEvent.keyDown(wikiInput(), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Notes' }));
    await switchDevice('Server');
    expect(wikiInput()).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Chat.Location.Attach' })).toBeDisabled();
    fireEvent.keyDown(wikiInput(), { key: 'ArrowDown' });
    expect(await screen.findByRole('option', { name: 'Server Notes' })).toBeVisible();
    fireEvent.click(screen.getByRole('option', { name: 'Chat.Workspace.ExecutionDefault' }));
    await confirm(true);
    expect(listConversationWikis).toHaveBeenCalledExactlyOnceWith('chat', 'second');
    expect(setConversationLocation).toHaveBeenCalledExactlyOnceWith('chat', 'second', { wiki: 'default' });
    expect(setConversationWorkspace).not.toHaveBeenCalled();
    expect(screen.getByTestId('agent-message-input')).toHaveValue('');
    await reviewDefault('wiki');
    expect(screen.getByRole('dialog')).toHaveTextContent('Server · Chat.Workspace.ExecutionDefault');
    await clickButton('Chat.Location.ClearDefault');
    expect(setConversationLocation).toHaveBeenLastCalledWith('chat', 'second', { wiki: null });
  });

  it('saves and clears the exact peer’s folder and Wiki, including Windows paths and offline clears', async () => {
    const { Chat, listConversationFolders, setConversationLocation, setConversationWorkspace, setConversationFolder, stored } = setup();
    listConversationFolders
      .mockResolvedValueOnce({ path: 'C:\\', parent: null, folders: ['Team'], offset: 0, total: 1 })
      .mockResolvedValueOnce({ path: 'C:\\Team', parent: 'C:\\', folders: [], offset: 0, total: 0 });
    const view = render(<Chat peerId='peer' />);
    await choose('attach-folder');
    expect(screen.queryByText('Chat.Location.ParentFolder')).toBeNull();
    await clickButton('Team');
    expect(listConversationFolders).toHaveBeenLastCalledWith('chat', 'peer', 'C:\\Team', undefined);
    await confirm(true);
    await choose('attach-wiki');
    const input = screen.getByRole('combobox', { name: 'Chat.Workspace.Label' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.queryByRole('option', { name: 'Notes' })).toBeNull();
    fireEvent.click(await screen.findByRole('option', { name: 'Remote Notes' }));
    await confirm(true);
    expect(screen.getByTestId('agent-message-input')).toHaveValue('');
    await reviewDefault('wiki');
    expect(screen.getByRole('dialog')).toHaveTextContent('Remote Notes');
    await clickButton('Chat.Location.ClearDefault');
    view.rerender(<Chat peerId='peer' offline />);
    await reviewDefault('folder');
    expect(screen.getByRole('dialog')).toHaveTextContent('Laptop');
    expect(screen.getByRole('dialog')).toHaveTextContent('C:\\Team');
    await clickButton('Chat.Location.ClearDefault');
    expect(setConversationLocation.mock.calls).toEqual([
      ['chat', 'peer', { folder: 'C:\\Team' }],
      ['chat', 'peer', { wiki: 'notes' }],
      ['chat', 'peer', { wiki: null }],
      ['chat', 'peer', { folder: null }],
    ]);
    expect(stored.resources).toEqual([
      { type: 'folder', nodeId: 'peer', path: 'C:\\Team' },
      { type: 'wiki', nodeId: 'peer', workspaceId: 'notes', name: 'Remote Notes' },
    ]);
    expect(setConversationFolder).not.toHaveBeenCalled();
    expect(setConversationWorkspace).not.toHaveBeenCalled();
  });

  it('retries a failed Wiki catalog and keeps the peer and local Wikis with the same ID separate', async () => {
    const { Chat, listConversationWikis, setConversationLocation, setConversationWorkspace, pickDirectory, stored } = setup();
    stored.resources = [{ type: 'wiki', nodeId: 'home', workspaceId: 'notes', name: 'Notes' }];
    listConversationWikis.mockRejectedValueOnce(new Error('disconnected'));
    render(<Chat peerId='peer' />);
    expect(await screen.findByText('Chat.Location.LoadFailed')).toBeVisible();
    await clickButton('Chat.Actions.Retry');
    expect(listConversationWikis.mock.calls).toEqual([['chat', 'peer'], ['chat', 'peer']]);
    await choose('attach-wiki');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Chat.Workspace.Label' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Remote Notes' }));
    await confirm();
    expect(stored.resources).toEqual([
      { type: 'wiki', nodeId: 'home', workspaceId: 'notes', name: 'Notes' },
      { type: 'wiki', nodeId: 'peer', workspaceId: 'notes', name: 'Remote Notes' },
    ]);
    expect(screen.getByTestId('agent-message-input')).toHaveValue('');
    expect(setConversationLocation).not.toHaveBeenCalled();
    expect(setConversationWorkspace).not.toHaveBeenCalled();
    expect(pickDirectory).not.toHaveBeenCalled();
  });

  it('tracks notifications for this chat only and refuses to clear a default that changed owners while open', async () => {
    const { Chat, stored, getConversationLocations, locationChanges, setConversationLocation } = setup();
    stored.folder = { path: '/shared', nodeId: 'peer' };
    render(<Chat peerId='second' />);
    await reviewDefault('folder');
    expect(screen.getByRole('dialog')).toHaveTextContent('Laptop');
    act(() => {
      locationChanges.next('unrelated');
    });
    expect(getConversationLocations).toHaveBeenCalledOnce();
    stored.folder = { path: '/shared', nodeId: 'second' };
    await act(async () => {
      locationChanges.next('chat');
    });
    expect(screen.getByRole('button', { name: 'Chat.Location.ClearDefault' })).toBeDisabled();
    expect(setConversationLocation).not.toHaveBeenCalled();
    await clickButton('Chat.Cancel');
    await reviewDefault('folder');
    expect(screen.getByRole('dialog')).toHaveTextContent('Server');
  });

  it('retries a failed peer request and prevents a stale path from being accepted after disconnect or target switch', async () => {
    const { Chat, pickDirectory, listConversationFolders, setConversationLocation } = setup();
    const late = Promise.withResolvers<unknown>();
    listConversationFolders.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(late.promise);
    const view = render(<Chat peerId='peer' />);
    await choose('attach-folder');
    expect(await screen.findByText('Chat.Location.BrowseFailed')).toBeVisible();
    await clickButton('Chat.Actions.Retry');
    expect(listConversationFolders).toHaveBeenCalledTimes(2);
    view.rerender(<Chat peerId='peer' offline />);
    expect(screen.getByRole('dialog')).toHaveTextContent('Chat.Location.Unavailable');
    expect(screen.getByRole('button', { name: 'Chat.Location.Attach' })).toBeDisabled();
    view.rerender(<Chat peerId='second' />);
    await act(async () => {
      late.resolve({ path: '/stale', folders: [], parent: '/', offset: 0, total: 0 });
    });
    expect(screen.queryByText('/stale')).toBeNull();
    await choose('attach-folder');
    expect(listConversationFolders).toHaveBeenLastCalledWith('chat', 'second', undefined, undefined);
    expect(screen.getByRole('dialog')).toHaveTextContent('Server');
    expect(pickDirectory).not.toHaveBeenCalled();
    expect(setConversationLocation).not.toHaveBeenCalled();
  });
});
