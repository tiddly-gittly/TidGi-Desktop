import { WikiChannel } from '@/constants/channels';
import { wikiWorkspaceDefaultValues, WorkspaceType } from '@/services/workspaces/interface';
import { afterEach, expect, it, vi } from 'vitest';
import { createDesktopConversationBindings } from '../desktopConversationBindings';

afterEach(() => vi.unstubAllGlobals());

it('routes same-title notes to their selected wiki and keeps the device shortcut independent', async () => {
  const folder = { ...wikiWorkspaceDefaultValues, id: 'folder', name: 'Folder', wikiFolderLocation: 'fixture' };
  const html = { ...folder, id: 'html', name: 'HTML', workspaceType: WorkspaceType.html, htmlFileLocation: 'fixture.html' };
  const workspaces = [folder, html];
  const setPreference = vi.fn();
  const server = vi.fn().mockResolvedValue([{ tiddlerTitle: 'Shared title', isDefault: true }]);
  const browser = vi.fn();
  vi.stubGlobal('window', {
    service: {
      workspace: { get: (id: string) => workspaces.find(workspace => workspace.id === id), getWorkspacesAsList: () => workspaces },
      preference: { get: () => 'current', set: setPreference },
      wiki: { wikiOperationInBrowser: browser, wikiOperationInServer: server },
    },
  });
  const port = createDesktopConversationBindings(html.id);
  expect((await port.listWorkspaces()).map(item => item.workspaceId)).toEqual(['html', 'folder']);
  expect(await port.isDeviceDefault('current')).toBe(true);
  await port.setDeviceDefault('current', false);
  expect(setPreference).toHaveBeenCalledWith('mainAgentConversationId', '');
  expect(server).not.toHaveBeenCalled();
  expect(browser).not.toHaveBeenCalled();
  expect(await port.listBindings('folder', 'current')).toEqual([{ workspaceId: 'folder', workspaceName: 'Folder', tiddlerTitle: 'Shared title', isDefault: true }]);
  await port.setTiddlerDefault('current', { workspaceId: 'html', tiddlerTitle: 'Shared title' });
  expect(browser).toHaveBeenCalledWith(WikiChannel.relatedChats, 'html', ['Shared title', { action: 'first', conversationId: 'current' }]);
  expect(server).toHaveBeenCalledTimes(1);
});
