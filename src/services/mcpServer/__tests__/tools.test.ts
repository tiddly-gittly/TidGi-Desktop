import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import { WindowNames } from '@services/windows/WindowProperties';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMcpServerWithTools } from '../sdkAdapter';
import { callTool, TOOLS } from '../tools';

const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: class {
    registerTool(name: string, _schema: unknown, handler: (input: unknown) => Promise<unknown>) {
      handlers.set(name, handler);
    }
  },
}));

const mockGet = vi.fn();
const mockOpen = vi.fn();
const mockClose = vi.fn();

function createSnapshotWindowMock(snapshot: unknown) {
  const listeners = new Map<string, Set<() => void>>();
  const emit = (event: string) => {
    const eventListeners = listeners.get(event);
    listeners.delete(event);
    for (const listener of eventListeners ?? []) {
      listener();
    }
  };
  const sendInputEvent = vi.fn();
  const insertText = vi.fn(async () => undefined);
  const webContents = {
    isDestroyed: vi.fn(() => false),
    focus: vi.fn(),
    sendInputEvent,
    insertText,
    loadURL: vi.fn(async () => undefined),
    once: vi.fn((event: string, listener: () => void) => {
      const eventListeners = listeners.get(event) ?? new Set<() => void>();
      eventListeners.add(listener);
      listeners.set(event, eventListeners);
    }),
    removeListener: vi.fn((event: string, listener: () => void) => {
      listeners.get(event)?.delete(listener);
    }),
    executeJavaScript: vi.fn((_script: string, _userGesture?: boolean) => Promise.resolve(snapshot)),
    debugger: {
      isAttached: vi.fn(() => false),
      attach: vi.fn(),
      detach: vi.fn(),
      sendCommand: vi.fn(async () => snapshot),
    },
  };
  return {
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    getTitle: vi.fn(() => 'TidGi [Snapshot]'),
    focus: vi.fn(),
    webContents,
    emit,
    sendInputEvent,
    insertText,
  };
}

function createBrowserWindowMock(overrides: Partial<{ destroyed: boolean; visible: boolean; title: string }> = {}) {
  const { destroyed = false, visible = true, title = 'TidGi Window' } = overrides;
  return {
    isDestroyed: vi.fn(() => destroyed),
    isVisible: vi.fn(() => visible),
    getTitle: vi.fn(() => title),
  };
}

function createInputWindowMock() {
  const sendInputEvent = vi.fn();
  const insertText = vi.fn(async () => undefined);
  const webContents = {
    isDestroyed: vi.fn(() => false),
    focus: vi.fn(),
    sendInputEvent,
    insertText,
  };
  const browserWindow = {
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => false),
    focus: vi.fn(),
    isVisible: vi.fn(() => true),
    getTitle: vi.fn(() => 'TidGi [Input]'),
    webContents,
  };
  return { browserWindow, webContents, sendInputEvent, insertText };
}

describe('MCP tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (container.isBound(serviceIdentifier.Window)) {
      container.unbind(serviceIdentifier.Window);
    }

    container.bind(serviceIdentifier.Window).toConstantValue({
      get: mockGet,
      open: mockOpen,
      close: mockClose,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (container.isBound(serviceIdentifier.Window)) {
      container.unbind(serviceIdentifier.Window);
    }
    if (container.isBound(serviceIdentifier.View)) {
      container.unbind(serviceIdentifier.View);
    }
  });

  it('exposes ui-window in MCP tool definitions', () => {
    expect(TOOLS.some(tool => tool.name === 'ui-window')).toBe(true);
  });

  it('sends PNG content through the registered MCP handler without serializing the image as text', async () => {
    const target = createInputWindowMock();
    const png = Buffer.from([137, 80, 78, 71]);
    Object.assign(target.webContents, { capturePage: async () => ({ isEmpty: () => false, toPNG: () => png }) });
    mockGet.mockReturnValue(target.browserWindow);
    createMcpServerWithTools();
    await expect(handlers.get('ui-screenshot')!({ workspaceId: 'main-window' })).resolves.toEqual({
      content: [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }],
    });
    await expect(handlers.get('ui-window')!({ action: 'list' })).resolves.toMatchObject({ content: [{ type: 'text' }] });
  });

  it.each([true, false])('reports empty captures, including zero-byte PNGs (isEmpty: %s)', async isEmpty => {
    const target = createInputWindowMock();
    const toPNG = vi.fn(() => Buffer.alloc(0));
    Object.assign(target.webContents, { capturePage: async () => ({ isEmpty: () => isEmpty, toPNG }) });
    mockGet.mockReturnValue(target.browserWindow);
    await expect(callTool('ui-screenshot', { workspaceId: 'main-window' })).rejects.toThrow('empty image');
    expect(toPNG).toHaveBeenCalledTimes(isEmpty ? 0 : 1);
  });

  it('lists app windows and MCP target aliases', async () => {
    mockGet.mockImplementation((windowName: WindowNames) => {
      if (windowName === WindowNames.main) {
        return createBrowserWindowMock({ title: 'TidGi [App]' });
      }

      return undefined;
    });

    const result = await callTool('ui-window', { action: 'list' }) as {
      targetAliases: Record<string, string>;
      windows: Array<{ windowName: WindowNames; target: string | null; isOpen: boolean; isVisible: boolean; title: string | null }>;
    };

    expect(result.targetAliases).toEqual({
      'main-window': 'main',
      'preferences-window': 'preferences',
    });
    expect(result.windows).toContainEqual(expect.objectContaining({
      windowName: WindowNames.main,
      target: 'main-window',
      isOpen: true,
      isVisible: true,
      title: 'TidGi [App]',
    }));
    expect(result.windows).toContainEqual(expect.objectContaining({
      windowName: WindowNames.preferences,
      target: 'preferences-window',
      isOpen: false,
      isVisible: false,
      title: null,
    }));
  });

  it('opens a window by MCP target alias', async () => {
    mockOpen.mockResolvedValue(undefined);
    mockGet.mockImplementation((windowName: WindowNames) => {
      if (windowName === WindowNames.preferences) {
        return createBrowserWindowMock({ title: 'TidGi [Preferences]' });
      }

      return undefined;
    });

    const result = await callTool('ui-window', {
      action: 'open',
      window: 'preferences-window',
      meta: { preferenceGotoTab: 'notifications' },
      recreate: true,
    }) as { windowName: WindowNames; target: string | null; isOpen: boolean };

    expect(mockOpen).toHaveBeenCalledWith(
      WindowNames.preferences,
      { preferenceGotoTab: 'notifications' },
      { recreate: true },
    );
    expect(result).toEqual(expect.objectContaining({
      windowName: WindowNames.preferences,
      target: 'preferences-window',
      isOpen: true,
    }));
  });

  it('closes a window by internal window name', async () => {
    mockClose.mockResolvedValue(undefined);

    const result = await callTool('ui-window', {
      action: 'close',
      window: 'preferences',
    }) as { success: boolean; windowName: WindowNames; target: string | null; isOpen: boolean };

    expect(mockClose).toHaveBeenCalledWith(WindowNames.preferences);
    expect(result).toEqual({
      success: true,
      windowName: WindowNames.preferences,
      target: 'preferences-window',
      isOpen: false,
    });
  });

  it('returns a structural summary for oversized snapshots', async () => {
    const target = createSnapshotWindowMock({
      nodes: Array.from({ length: 120 }, (_, index) => ({ nodeId: String(index), name: `node-${index}`, childIds: [index + 1] })),
      metadata: { title: 'Preferences' },
    });
    mockGet.mockReturnValue(target);

    const result = await callTool('ui-snapshot', {
      workspaceId: 'main-window',
      maxBytes: 500,
    }) as {
      truncated: boolean;
      path: string;
      children: Array<{ key: string; path: string; serializedBytes: number }>;
    };

    expect(result.truncated).toBe(true);
    expect(result.path).toBe('root');
    expect(result.children).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'nodes', path: 'nodes' }),
      expect.objectContaining({ key: 'metadata', path: 'metadata' }),
    ]));
    expect(target.webContents.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(target.webContents.debugger.attach).not.toHaveBeenCalled();
  });

  it('supports drilling into an oversized array snapshot with slices', async () => {
    mockGet.mockReturnValue(createSnapshotWindowMock({
      nodes: Array.from({ length: 80 }, (_, index) => ({ nodeId: String(index), text: `node-${index}` })),
    }));

    const result = await callTool('ui-snapshot', {
      workspaceId: 'main-window',
      path: 'nodes',
      sliceStart: 10,
      sliceCount: 5,
      maxBytes: 10_000,
    }) as Array<{ nodeId: string; text: string }>;

    expect(result).toHaveLength(5);
    expect(result[0]).toEqual({ nodeId: '10', text: 'node-10' });
    expect(result[4]).toEqual({ nodeId: '14', text: 'node-14' });
  });

  it('supports drilling into array ranges returned by snapshot summaries', async () => {
    mockGet.mockReturnValue(createSnapshotWindowMock({
      nodes: Array.from({ length: 80 }, (_, index) => ({ nodeId: String(index), text: `node-${index}` })),
    }));

    const result = await callTool('ui-snapshot', {
      workspaceId: 'main-window',
      path: 'nodes.10:14',
      maxBytes: 10_000,
    }) as Array<{ nodeId: string; text: string }>;

    expect(result).toHaveLength(5);
    expect(result[0]).toEqual({ nodeId: '10', text: 'node-10' });
    expect(result[4]).toEqual({ nodeId: '14', text: 'node-14' });
  });

  it('reuses a fresh root snapshot for interactive drilldown without another renderer command', async () => {
    const target = createSnapshotWindowMock({
      nodes: [{ nodeId: '0' }],
      interactive: [
        { text: 'Save', x: 240, y: 180 },
        { text: 'Cancel', x: 320, y: 180 },
      ],
    });
    mockGet.mockReturnValue(target);

    await callTool('ui-snapshot', {
      workspaceId: 'main-window',
      maxBytes: 20_000,
    });
    const interactive = await callTool('ui-snapshot', {
      workspaceId: 'main-window',
      path: 'interactive',
      sliceStart: 0,
      sliceCount: 100,
      maxBytes: 20_000,
    });

    expect(interactive).toEqual([
      { text: 'Save', x: 240, y: 180 },
      { text: 'Cancel', x: 320, y: 180 },
    ]);
    expect(target.webContents.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(target.webContents.executeJavaScript).toHaveBeenCalledWith(
      expect.stringContaining('getBoundingClientRect'),
      true,
    );
    expect(target.webContents.executeJavaScript).toHaveBeenCalledWith(
      expect.stringContaining('const x = Math.max'),
      true,
    );
  });

  it('omits offscreen interactive controls and rejects cached viewport-external clicks', async () => {
    const target = createSnapshotWindowMock(undefined);
    const widthDescriptor = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const heightDescriptor = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    const elementFromPointDescriptor = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    const originalBody = document.body.innerHTML;
    const boundingRect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
      const top = this.id === 'offscreen' ? 900 : 100;
      return {
        x: 20,
        y: top,
        width: 120,
        height: 40,
        top,
        right: 140,
        bottom: top + 40,
        left: 20,
        toJSON: () => ({}),
      };
    });

    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 300 });
      document.body.innerHTML = '<button id="visible">Visible</button><button id="offscreen">Offscreen</button>';
      const visible = document.getElementById('visible')!;
      const elementFromPoint = vi.fn(() => visible);
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: elementFromPoint });
      // Execute the exact renderer payload against jsdom so this regression
      // test covers the DOM geometry filter rather than only its source text.
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const runRendererSnapshot = new Function('window', 'document', 'NodeFilter', 'script', 'return eval(script);');
      target.webContents.executeJavaScript.mockImplementation((script: string) => Promise.resolve(runRendererSnapshot(window, document, NodeFilter, script)));
      mockGet.mockReturnValue(target);

      const snapshot = await callTool('ui-snapshot', { workspaceId: 'main-window' }) as {
        interactive: Array<{ text: string; x: number; y: number }>;
      };

      expect(snapshot.interactive).toEqual([
        expect.objectContaining({ text: 'Visible', x: 80, y: 120 }),
      ]);
      expect(elementFromPoint).toHaveBeenCalledWith(80, 120);
      await expect(callTool('ui-click', {
        workspaceId: 'main-window',
        x: 400,
        y: 120,
      })).rejects.toThrow('outside the current viewport');
      expect(target.sendInputEvent).not.toHaveBeenCalled();
    } finally {
      boundingRect.mockRestore();
      if (widthDescriptor !== undefined) Object.defineProperty(window, 'innerWidth', widthDescriptor);
      if (heightDescriptor !== undefined) Object.defineProperty(window, 'innerHeight', heightDescriptor);
      if (elementFromPointDescriptor !== undefined) {
        Object.defineProperty(document, 'elementFromPoint', elementFromPointDescriptor);
      } else {
        Reflect.deleteProperty(document, 'elementFromPoint');
      }
      document.body.innerHTML = originalBody;
    }
  });

  it('invalidates a cached snapshot after an MCP UI mutation', async () => {
    const target = createSnapshotWindowMock({ interactive: [{ text: 'Save', x: 240, y: 180 }] });
    mockGet.mockReturnValue(target);

    await callTool('ui-snapshot', { workspaceId: 'main-window' });
    await callTool('ui-click', { workspaceId: 'main-window', x: 240, y: 180 });
    await callTool('ui-snapshot', { workspaceId: 'main-window' });

    expect(target.webContents.executeJavaScript).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['typing', async () => callTool('ui-type', { workspaceId: 'main-window', text: 'draft value' }), 2],
    ['a keypress', async () => callTool('ui-key', { workspaceId: 'main-window', key: 'Enter' }), 2],
    ['ui-evaluate', async (target: ReturnType<typeof createSnapshotWindowMock>) => {
      target.webContents.executeJavaScript.mockResolvedValueOnce(JSON.stringify({ ok: true, value: 'read' }));
      await callTool('ui-evaluate', { workspaceId: 'main-window', script: '"read"' });
    }, 3],
  ])('invalidates a cached snapshot after %s', async (_name, action, expectedRendererCommands) => {
    const target = createSnapshotWindowMock({ interactive: [{ text: 'Save', x: 240, y: 180 }] });
    mockGet.mockReturnValue(target);

    await callTool('ui-snapshot', { workspaceId: 'main-window' });
    await action(target);
    await callTool('ui-snapshot', { workspaceId: 'main-window' });

    expect(target.webContents.executeJavaScript).toHaveBeenCalledTimes(expectedRendererCommands);
  });

  it('invalidates a workspace snapshot before navigation', async () => {
    const target = createSnapshotWindowMock({ interactive: [{ text: 'Save', x: 240, y: 180 }] });
    container.bind(serviceIdentifier.View).toConstantValue({
      getView: vi.fn(() => ({ webContents: target.webContents })),
    });

    await callTool('ui-snapshot', { workspaceId: 'workspace-id' });
    await callTool('ui-navigate', { workspaceId: 'workspace-id', url: 'https://example.com' });
    await callTool('ui-snapshot', { workspaceId: 'workspace-id' });

    expect(target.webContents.loadURL).toHaveBeenCalledWith('https://example.com');
    expect(target.webContents.executeJavaScript).toHaveBeenCalledTimes(2);
  });

  it('invalidates a cached snapshot when the renderer reloads', async () => {
    const target = createSnapshotWindowMock({ interactive: [{ text: 'Save', x: 240, y: 180 }] });
    mockGet.mockReturnValue(target);

    await callTool('ui-snapshot', { workspaceId: 'main-window' });
    target.emit('did-start-loading');
    await callTool('ui-snapshot', { workspaceId: 'main-window' });

    expect(target.webContents.executeJavaScript).toHaveBeenCalledTimes(2);
  });

  it('expires a cached snapshot after its short drilldown window', async () => {
    vi.useFakeTimers();
    const target = createSnapshotWindowMock({ interactive: [{ text: 'Save', x: 240, y: 180 }] });
    mockGet.mockReturnValue(target);

    await callTool('ui-snapshot', { workspaceId: 'main-window' });
    await vi.advanceTimersByTimeAsync(15_001);
    await callTool('ui-snapshot', { workspaceId: 'main-window' });

    expect(target.webContents.executeJavaScript).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('fails fast after a renderer command times out instead of queuing another command', async () => {
    vi.useFakeTimers();
    let settleSnapshot: ((snapshot: unknown) => void) | undefined;
    const target = createSnapshotWindowMock(undefined);
    target.webContents.executeJavaScript.mockImplementationOnce(() =>
      new Promise((resolve) => {
        settleSnapshot = resolve;
      })
    );
    mockGet.mockReturnValue(target);

    const timedOutSnapshot = callTool('ui-snapshot', { workspaceId: 'main-window' });
    const timeoutExpectation = expect(timedOutSnapshot).rejects.toThrow('ui-snapshot timed out after 10000ms');
    await vi.advanceTimersByTimeAsync(10_000);
    await timeoutExpectation;

    await expect(callTool('ui-evaluate', {
      workspaceId: 'main-window',
      script: '1 + 1',
    })).rejects.toThrow('ui-snapshot is still running');
    expect(target.webContents.executeJavaScript).toHaveBeenCalledTimes(1);

    settleSnapshot?.({ title: 'Recovered' });
    await vi.advanceTimersByTimeAsync(0);
    target.webContents.executeJavaScript.mockResolvedValueOnce(JSON.stringify({ ok: true, value: 2 }));

    await expect(callTool('ui-evaluate', {
      workspaceId: 'main-window',
      script: '1 + 1',
    })).resolves.toBe(2);
    vi.useRealTimers();
  });

  it('focuses the target before clicking so modal controls receive the pointer event', async () => {
    const target = createInputWindowMock();
    mockGet.mockReturnValue(target.browserWindow);

    await callTool('ui-click', {
      workspaceId: 'main-window',
      x: 240,
      y: 180,
    });

    expect(target.browserWindow.focus).toHaveBeenCalledTimes(1);
    expect(target.webContents.focus).toHaveBeenCalledTimes(1);
    expect(target.sendInputEvent.mock.calls).toEqual([
      [{ type: 'mouseMove', x: 240, y: 180 }],
      [{ type: 'mouseDown', x: 240, y: 180, button: 'left', clickCount: 1 }],
      [{ type: 'mouseUp', x: 240, y: 180, button: 'left', clickCount: 1 }],
    ]);
  });

  it.each([true, false])('routes clicks through Chromium for a cross-process Wiki (existing debugger: %s)', async attached => {
    const target = createSnapshotWindowMock({});
    const client = target.webContents.debugger;
    let active = attached;
    client.isAttached.mockImplementation(() => active);
    client.attach.mockImplementation(() => {
      active = true;
    });
    Object.assign(target.webContents, { mainFrame: { processId: 4, framesInSubtree: [{ processId: 4 }, { processId: 5 }] } });
    mockGet.mockReturnValue(target);
    await callTool('ui-click', { workspaceId: 'main-window', x: 320, y: 120 });
    expect(client.sendCommand.mock.calls).toEqual([
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 320, y: 120 }],
      ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 320, y: 120, button: 'left', clickCount: 1 }],
      ['Input.dispatchMouseEvent', { type: 'mouseReleased', x: 320, y: 120, button: 'left', clickCount: 1 }],
    ]);
    expect(client.attach).toHaveBeenCalledTimes(attached ? 0 : 1);
    expect(client.detach).toHaveBeenCalledTimes(attached ? 0 : 1);
    expect(target.sendInputEvent).not.toHaveBeenCalled();
  });

  it('reports a crashed renderer without attempting to insert text', async () => {
    const target = createInputWindowMock();
    Object.assign(target.webContents, { isCrashed: () => true });
    mockGet.mockImplementation((name: WindowNames) => name === WindowNames.main ? target.browserWindow : undefined);
    await expect(callTool('ui-window', { action: 'list' })).resolves.toMatchObject({
      windows: expect.arrayContaining([expect.objectContaining({ target: 'main-window', isCrashed: true })]),
    });
    await expect(callTool('ui-type', { workspaceId: 'main-window', text: 'once' })).rejects.toThrow('crashed');
    expect(target.insertText).not.toHaveBeenCalled();
  });

  it('times out a stalled insertion without replaying it or allowing a duplicate while pending', async () => {
    vi.useFakeTimers();
    const target = createInputWindowMock();
    const pending = Promise.withResolvers<undefined>();
    target.insertText.mockReturnValueOnce(pending.promise);
    mockGet.mockReturnValue(target.browserWindow);
    const input = { workspaceId: 'main-window', text: 'once' };
    const timeout = expect(callTool('ui-type', input)).rejects.toThrow('ui-type timed out after 10000ms');
    await vi.advanceTimersByTimeAsync(10_000);
    await timeout;
    await expect(callTool('ui-type', input)).rejects.toThrow('ui-type is still running');
    pending.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(target.insertText).toHaveBeenCalledOnce();
    expect(target.sendInputEvent).not.toHaveBeenCalled();
    vi.useRealTimers();
    await callTool('ui-type', { ...input, text: 'next' });
    expect(target.insertText.mock.calls).toEqual([['once'], ['next']]);
  });

  it('focuses before typing into a dialog field and waits for insertion', async () => {
    const target = createInputWindowMock();
    const mainFrame = { executeJavaScript: vi.fn() };
    Object.assign(target.webContents, { mainFrame, focusedFrame: mainFrame });
    mockGet.mockReturnValue(target.browserWindow);

    const result = await callTool('ui-type', {
      workspaceId: 'main-window',
      text: 'draft value',
    });

    expect(target.browserWindow.focus).toHaveBeenCalledTimes(1);
    expect(target.webContents.focus).toHaveBeenCalledTimes(1);
    expect(target.insertText).toHaveBeenCalledWith('draft value');
    expect(mainFrame.executeJavaScript).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true, length: 11 });
  });

  it('inserts once in the originally focused child frame even if focusing the host changes focusedFrame', async () => {
    const target = createInputWindowMock();
    const mainFrame = { executeJavaScript: vi.fn() };
    const child = { executeJavaScript: vi.fn().mockResolvedValue(true) };
    const contents = Object.assign(target.webContents, { mainFrame, focusedFrame: child });
    contents.focus.mockImplementation(() => {
      contents.focusedFrame = mainFrame;
    });
    mockGet.mockReturnValue(target.browserWindow);
    const text = 'He said "hello"\n`中文` \\ ${value}';
    await expect(callTool('ui-type', { workspaceId: 'main-window', text })).resolves.toEqual({ success: true, length: text.length });
    expect(child.executeJavaScript.mock.calls).toEqual([[`document.execCommand('insertText', false, ${JSON.stringify(text)})`, true]]);
    expect(mainFrame.executeJavaScript).not.toHaveBeenCalled();
    expect(target.insertText).not.toHaveBeenCalled();
  });

  it('reports a rejected or detached iframe without falling back to the host', async () => {
    const target = createInputWindowMock();
    const executeJavaScript = vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Frame detached'));
    Object.assign(target.webContents, { mainFrame: {}, focusedFrame: { executeJavaScript } });
    mockGet.mockReturnValue(target.browserWindow);
    const input = { workspaceId: 'main-window', text: 'only in the Wiki' };
    await expect(callTool('ui-type', input)).rejects.toThrow('focused iframe rejected text insertion');
    await expect(callTool('ui-type', input)).rejects.toThrow('Frame detached');
    expect(executeJavaScript).toHaveBeenCalledTimes(2);
    expect(target.insertText).not.toHaveBeenCalled();
  });

  it('keeps a stalled child-frame insertion guarded if focus returns to the main frame', async () => {
    vi.useFakeTimers();
    const target = createInputWindowMock();
    const pending = Promise.withResolvers<boolean>();
    const executeJavaScript = vi.fn(() => pending.promise);
    const mainFrame = {};
    Object.assign(target.webContents, { mainFrame, focusedFrame: { executeJavaScript } });
    mockGet.mockReturnValue(target.browserWindow);
    const input = { workspaceId: 'main-window', text: 'once' };
    const timeout = expect(callTool('ui-type', input)).rejects.toThrow('ui-type timed out');
    await vi.advanceTimersByTimeAsync(10_000);
    await timeout;
    Object.assign(target.webContents, { focusedFrame: mainFrame });
    await expect(callTool('ui-type', input)).rejects.toThrow('ui-type is still running');
    pending.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(executeJavaScript).toHaveBeenCalledOnce();
    expect(target.insertText).not.toHaveBeenCalled();
  });

  it('normalizes keyboard aliases and printable keys for dialog activation', async () => {
    const target = createInputWindowMock();
    mockGet.mockReturnValue(target.browserWindow);

    await callTool('ui-key', {
      workspaceId: 'main-window',
      key: 'Control+s',
    });
    await callTool('ui-key', {
      workspaceId: 'main-window',
      key: 'Esc',
    });

    expect(target.browserWindow.focus).toHaveBeenCalledTimes(2);
    expect(target.webContents.focus).toHaveBeenCalledTimes(2);
    expect(target.sendInputEvent.mock.calls).toEqual([
      [{ type: 'keyDown', keyCode: 'S', modifiers: ['control'] }],
      [{ type: 'keyUp', keyCode: 'S', modifiers: ['control'] }],
      [{ type: 'keyDown', keyCode: 'Escape', modifiers: [] }],
      [{ type: 'keyUp', keyCode: 'Escape', modifiers: [] }],
    ]);
  });

  it('rejects ui-navigate for app window targets', async () => {
    await expect(callTool('ui-navigate', {
      workspaceId: 'main-window',
      url: 'https://example.com',
    })).rejects.toThrow('ui-navigate does not support app window target "main-window"');

    await expect(callTool('ui-navigate', {
      workspaceId: 'preferences-window',
      url: 'https://example.com',
    })).rejects.toThrow('ui-navigate does not support app window target "preferences-window"');
  });
});
