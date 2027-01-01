import { WikiChannel } from '@/constants/channels';
import { RenderedMessageContent } from '@memeloop/react-ui/chat';
import { bootWiki, serveWikiRequest } from '@memeloop/tiddlywiki/node';
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { NEVER, Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useConversationWorkspace, wikiRenderer } from '../useConversationWorkspace';

const { service, observables } = window;
let instance: ReturnType<typeof bootWiki> | undefined;

function setup(initial: string | null | undefined, sourceWikiId?: string) {
  const changes = new Subject<{ conversationId: string; workspaceId: string | null }>();
  const getConversationWorkspace = vi.fn().mockResolvedValue(initial);
  const setConversationWorkspace = vi.fn(async (_conversationId: string, id: string | null) => id);
  const getActiveWikiWorkspaceId = vi.fn().mockResolvedValue('a');
  const getWikiChangeObserver$ = vi.fn(() => NEVER);
  const wikiOperationInServer = vi.fn().mockResolvedValue('<p>selected Wiki</p>');
  const renderConversationWiki = vi.fn(async (_node: string | null, workspaceId: string, body: string) => {
    const wiki = await (instance ??= bootWiki({ tiddlers: [{ title: 'note', text: 'default note' }] }));
    return (await serveWikiRequest(wiki, { method: 'RENDER', path: '/', workspaceId, body })).body;
  });
  const workspaces = ['a', 'b', 'c'].map(id => ({ id, name: id, wikiFolderLocation: id, workspaceType: 'folder' }));
  Object.assign(window, {
    service: {
      agentInstance: { getConversationWorkspace, setConversationWorkspace, renderConversationWiki },
      workspace: { getWorkspacesAsList: async () => [...workspaces, { ...workspaces[0], id: 'sub', isSubWiki: true, mainWikiID: 'b' }, { id: 'agent' }] },
      workspaceView: { getActiveWikiWorkspaceId },
      wiki: { wikiOperationInServer },
      native: { log: vi.fn() },
    },
    observables: {
      agentInstance: { conversationWorkspaceChanged$: changes },
      workspace: { workspaces$: NEVER },
      wiki: { getWikiChangeObserver$ },
    },
  });
  const view = renderHook((id: string) => useConversationWorkspace(id, sourceWikiId), { initialProps: 'chat' });
  const notify = (workspaceId: string | null, conversationId = 'chat') => {
    changes.next({ conversationId, workspaceId });
  };
  return { ...view, getConversationWorkspace, setConversationWorkspace, getActiveWikiWorkspaceId, getWikiChangeObserver$, wikiOperationInServer, notify };
}

describe('local conversation Wiki', () => {
  afterEach(() => {
    Object.assign(window, { service, observables });
  });

  it('keeps a cleared override even when reopened from a Wiki and lists only top-level Wikis', async () => {
    const { result, getActiveWikiWorkspaceId, setConversationWorkspace } = setup(null, 'b');
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.pickerWorkspaceId).toBeNull();
    expect(result.current.workspaces.map(wiki => wiki.id)).toEqual(['a', 'b', 'c']);
    expect(await result.current.renderHtml("''answer''", new AbortController().signal)).toContain('<strong>answer</strong>');
    expect(getActiveWikiWorkspaceId).not.toHaveBeenCalled();
    expect(setConversationWorkspace).not.toHaveBeenCalled();
  });

  it('uses the requested remote Wiki for transclusions without a local workspace', async () => {
    const { result } = setup(null);
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    const render = wikiRenderer('node-b', 'default');
    expect(await render('{{note}}', new AbortController().signal)).toContain('default note');
    expect(window.service.agentInstance.renderConversationWiki).toHaveBeenCalledWith('node-b', 'default', '{{note}}');
  });

  it.each([undefined, 'missing'])('renders the full remote WikiText answer without parts or a local Wiki (choice: %s)', async initial => {
    const { result, getWikiChangeObserver$, wikiOperationInServer } = setup(initial);
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    const content = '!! MWC\n\n|!项目|!结果|h\n|渲染|完成|\n\n'.padEnd(6004, '文') + "''正文结束''";
    expect(content).toHaveLength(6012);
    const view = render(createElement(RenderedMessageContent, {
      message: {
        conversationId: 'chat',
        messageId: 'answer',
        turnId: 'turn',
        role: 'assistant',
        timestamp: 1,
        lamportClock: 1,
        originNodeId: 'remote',
        originSequence: 1,
        contentType: 'text/vnd.tiddlywiki',
        content,
      },
      renderHtml: result.current.renderHtml,
    }));
    const frame = await view.findByTestId('rendered-message') as HTMLIFrameElement;
    // jsdom does not load srcdoc. Supply the same mount point and trigger the frame's load handler.
    const body = frame.contentDocument!.createElement('main');
    body.id = 'message-body';
    frame.contentDocument!.body.append(body);
    fireEvent.load(frame);
    expect(body.querySelector('h2')?.textContent).toBe('MWC');
    expect(body.querySelector('td')?.textContent).toBe('渲染');
    expect(body.querySelector('strong')?.textContent).toBe('正文结束');
    expect(getWikiChangeObserver$).not.toHaveBeenCalled();
    expect(wikiOperationInServer).not.toHaveBeenCalled();
  });

  it.each([[undefined, undefined], ['b', 'b'], ['sub', 'b'], ['removed', undefined]])('only initializes a new chat with an explicit Wiki source (%s)', async (source, expected) => {
    const { result, getConversationWorkspace, getActiveWikiWorkspaceId, setConversationWorkspace, rerender } = setup('c', source);
    await waitFor(() => {
      expect(result.current.pickerWorkspaceId).toBe('c');
    });
    getConversationWorkspace.mockResolvedValue(undefined);
    rerender('new');
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.selectedWorkspace?.id).toBe(expected);
    expect(getActiveWikiWorkspaceId).not.toHaveBeenCalled();
    expect(setConversationWorkspace.mock.calls).toEqual(expected ? [['new', expected, 'initial']] : []);
  });

  it('coalesces queued writes, ignores old echoes and only renders the final confirmed Wiki', async () => {
    const { result, setConversationWorkspace, getConversationWorkspace, notify, getWikiChangeObserver$, wikiOperationInServer } = setup('a');
    await waitFor(() => {
      expect(result.current.pickerWorkspaceId).toBe('a');
    });
    const original = result.current.renderHtml;
    const first = Promise.withResolvers<string>();
    const last = Promise.withResolvers<string>();
    setConversationWorkspace.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    await act(async () => {
      void result.current.select('b');
    });
    expect(result.current.pickerWorkspaceId).toBe('b');
    const send = vi.fn();
    const sending = result.current.waitForSave().then(send);
    await act(async () => {
      void result.current.select(null);
      void result.current.select('c');
      notify('b');
      first.resolve('b');
    });
    expect(setConversationWorkspace.mock.calls).toEqual([['chat', 'b'], ['chat', 'c']]);
    expect(result.current.pickerWorkspaceId).toBe('c');
    expect(result.current.selectedWorkspace?.id).toBe('a');
    expect(result.current.renderHtml).toBe(original);
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      notify('c');
      last.resolve('c');
      await sending;
    });
    expect(send).toHaveBeenCalledOnce();
    expect(result.current.selectedWorkspace?.id).toBe('c');
    getConversationWorkspace.mockResolvedValue('c');
    await act(async () => {
      notify('b');
    });
    expect(result.current.pickerWorkspaceId).toBe('c');
    expect(getWikiChangeObserver$.mock.calls).toEqual([['a'], ['c']]);
    const signal = new AbortController().signal;
    expect(await result.current.renderHtml('{{note}}', signal)).toBe('<p>selected Wiki</p>');
    expect(wikiOperationInServer).toHaveBeenCalledWith(WikiChannel.renderWikiText, 'c', ['{{note}}']);
    getConversationWorkspace.mockResolvedValue(null);
    await act(async () => {
      notify(null);
    });
    expect(result.current.pickerWorkspaceId).toBeNull();
    expect(await result.current.renderHtml('{{note}}', signal)).toContain('default note');
    expect(wikiOperationInServer).toHaveBeenCalledOnce();
  });

  it('rolls a failed clear back to the last acknowledged value and allows retry', async () => {
    const { result, setConversationWorkspace } = setup('a');
    await waitFor(() => {
      expect(result.current.pickerWorkspaceId).toBe('a');
    });
    const first = Promise.withResolvers<string>();
    setConversationWorkspace.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(null);
    await act(async () => {
      void result.current.select('b');
    });
    let clear!: Promise<void>;
    act(() => {
      clear = result.current.select(null);
    });
    expect(result.current.pickerWorkspaceId).toBeNull();
    const send = vi.fn();
    const sending = result.current.waitForSave().then(send);
    await act(async () => {
      first.resolve('b');
      await expect(clear).rejects.toThrow('busy');
      await expect(sending).rejects.toThrow('busy');
    });
    expect(send).not.toHaveBeenCalled();
    expect(result.current.pickerWorkspaceId).toBe('b');
    expect(result.current.selectedWorkspace?.id).toBe('b');
    await act(() => result.current.select(null));
    expect(result.current.pickerWorkspaceId).toBeNull();
    await expect(result.current.renderHtml('cancelled', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('never applies an earlier conversation receipt to the next one', async () => {
    const { result, rerender, setConversationWorkspace, getConversationWorkspace, notify } = setup('a');
    await waitFor(() => {
      expect(result.current.pickerWorkspaceId).toBe('a');
    });
    const late = Promise.withResolvers<string>();
    setConversationWorkspace.mockReturnValueOnce(late.promise);
    await act(async () => {
      void result.current.select('b');
    });
    getConversationWorkspace.mockResolvedValue('c');
    rerender('other');
    await waitFor(() => {
      expect(result.current.pickerWorkspaceId).toBe('c');
    });
    await act(async () => {
      notify('b');
      late.resolve('b');
    });
    expect(result.current.selectedWorkspace?.id).toBe('c');
  });
});
