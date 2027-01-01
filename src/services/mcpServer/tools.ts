import {
  DEFAULT_SNAPSHOT_ARRAY_SLICE_COUNT,
  DEFAULT_SNAPSHOT_MAX_BYTES,
  MAX_SNAPSHOT_SUMMARY_CHILDREN,
  RENDERER_COMMAND_TIMEOUT_MS,
  SNAPSHOT_CACHE_TTL_MS,
  SNAPSHOT_MAX_CANDIDATE_ELEMENTS,
  SNAPSHOT_MAX_INTERACTIVE_ELEMENTS,
  SNAPSHOT_MAX_TEXT_LENGTH,
  UI_EVALUATE_TIMEOUT_MS,
} from '@/constants/mcp';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IViewService } from '@services/view/interface';
import type { IWindowService } from '@services/windows/interface';
import { WindowNames } from '@services/windows/WindowProperties';
import type { IWorkspaceService } from '@services/workspaces/interface';
import { BrowserWindow, type WebContents } from 'electron';
import { z } from 'zod';
import type { McpToolDefinition, ToolInput } from './types';

/** Pass this as workspaceId to target the main React UI window instead of a wiki webview. */
const MAIN_WINDOW_TARGET = 'main-window';
const PREFERENCES_WINDOW_TARGET = 'preferences-window';

const WINDOW_TARGETS = new Map<string, WindowNames>([
  [MAIN_WINDOW_TARGET, WindowNames.main],
  [PREFERENCES_WINDOW_TARGET, WindowNames.preferences],
]);

const TARGET_WINDOW_NAMES = new Map<WindowNames, string>(
  Array.from(WINDOW_TARGETS, ([target, windowName]) => [windowName, target]),
);

const APP_WINDOW_NAMES = Object.values(WindowNames);

type SnapshotPathSegment = string | number;

interface RendererCommandState {
  name: string;
}

interface SnapshotCacheEntry {
  value: unknown;
  expiresAt: number;
  invalidationListener: () => void;
}

/**
 * A command which timed out may still be queued in Chromium. Sending another
 * renderer-evaluation command in that state can make the target progressively
 * less responsive. Keep the MCP HTTP server responsive and fail subsequent
 * renderer commands fast until Chromium settles the original promise.
 */
const rendererCommandStates = new WeakMap<WebContents, RendererCommandState>();
const snapshotCache = new WeakMap<WebContents, SnapshotCacheEntry>();

class RendererCommandTimeoutError extends Error {
  constructor(name: string, ms: number) {
    super(`${name} timed out after ${ms}ms`);
    this.name = 'RendererCommandTimeoutError';
  }
}

interface SnapshotSummaryChild {
  key: string;
  path: string;
  valueType: string;
  serializedBytes: number;
  childCount: number | null;
}

interface SnapshotSummary {
  truncated: true;
  path: string;
  valueType: string;
  serializedBytes: number;
  maxBytes: number;
  childCount: number | null;
  arraySlice?: {
    start: number;
    count: number;
    total: number;
    applied: boolean;
  };
  children?: SnapshotSummaryChild[];
  preview?: string;
}

function resolveWindowName(window: string): WindowNames {
  if (WINDOW_TARGETS.has(window)) {
    return WINDOW_TARGETS.get(window)!;
  }

  if (APP_WINDOW_NAMES.includes(window as WindowNames)) {
    return window as WindowNames;
  }

  throw new Error(
    `Unknown window: ${window}. Use one of: ${[...WINDOW_TARGETS.keys(), ...APP_WINDOW_NAMES].join(', ')}`,
  );
}

function getWindowState(windowService: IWindowService, windowName: WindowNames) {
  const win = windowService.get(windowName);
  const isOpen = !!win && !win.isDestroyed();

  return {
    windowName,
    target: TARGET_WINDOW_NAMES.get(windowName) ?? null,
    isOpen,
    isVisible: isOpen ? win.isVisible() : false,
    isCrashed: isOpen ? win.webContents?.isCrashed?.() ?? null : null,
    title: isOpen ? win.getTitle() : null,
  };
}

function getOpenConfig(input: {
  multiple?: boolean;
  recreate?: boolean;
  recreateUnlessWorkspaceID?: string;
}) {
  const { multiple, recreate, recreateUnlessWorkspaceID } = input;
  if (multiple === undefined && recreate === undefined && recreateUnlessWorkspaceID === undefined) {
    return undefined;
  }

  return {
    ...(multiple === undefined ? {} : { multiple }),
    ...(recreate === undefined ? {} : { recreate }),
    ...(recreateUnlessWorkspaceID === undefined ? {} : { recreateUnlessWorkspaceID }),
  };
}

function getSnapshotValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function getSnapshotChildCount(value: unknown): number | null {
  if (Array.isArray(value)) {
    return value.length;
  }

  if (value !== null && typeof value === 'object') {
    return Object.keys(value).length;
  }

  return null;
}

function getSerializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function formatSnapshotPath(pathSegments: SnapshotPathSegment[]): string {
  if (pathSegments.length === 0) {
    return 'root';
  }

  return pathSegments.reduce<string>((path, segment) => {
    if (typeof segment === 'number') {
      return `${path}[${segment}]`;
    }

    return path === '' ? segment : `${path}.${segment}`;
  }, '');
}

function parseSnapshotPath(path: string | undefined): SnapshotPathSegment[] {
  if (!path) {
    return [];
  }

  return path
    .split('.')
    .filter(segment => segment.length > 0)
    .flatMap((segment) => {
      const parts: SnapshotPathSegment[] = [];
      const pattern = /([^[]+)|(\[(\d+)\])/g;
      let match: RegExpExecArray | null;

      while ((match = pattern.exec(segment)) !== null) {
        if (match[1]) {
          parts.push(match[1]);
        } else if (match[3]) {
          parts.push(Number(match[3]));
        }
      }

      return parts;
    });
}

function getSnapshotValueAtPath(root: unknown, pathSegments: SnapshotPathSegment[]): unknown {
  let current = root;

  for (const segment of pathSegments) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) {
        throw new Error(`Snapshot path ${formatSnapshotPath(pathSegments)} expected an array before index ${segment}.`);
      }
      current = current[segment];
    } else {
      if (Array.isArray(current)) {
        const rangeMatch = /^(\d+):(\d+)$/.exec(segment);
        if (rangeMatch) {
          const start = Number(rangeMatch[1]);
          const end = Number(rangeMatch[2]);
          current = current.slice(start, end + 1);
          continue;
        }
      }
      if (current === null || typeof current !== 'object' || !(segment in current)) {
        throw new Error(`Snapshot path ${formatSnapshotPath(pathSegments)} not found.`);
      }
      current = (current as Record<string, unknown>)[segment];
    }
  }

  return current;
}

function createSnapshotSummaryChild(key: string, pathSegments: SnapshotPathSegment[], value: unknown): SnapshotSummaryChild {
  return {
    key,
    path: formatSnapshotPath(pathSegments),
    valueType: getSnapshotValueType(value),
    serializedBytes: getSerializedBytes(value),
    childCount: getSnapshotChildCount(value),
  };
}

function summarizeSnapshotValue(
  value: unknown,
  pathSegments: SnapshotPathSegment[],
  maxBytes: number,
  arraySlice: { start: number; count: number; total: number; applied: boolean } | undefined,
): SnapshotSummary {
  const summary: SnapshotSummary = {
    truncated: true,
    path: formatSnapshotPath(pathSegments),
    valueType: getSnapshotValueType(value),
    serializedBytes: getSerializedBytes(value),
    maxBytes,
    childCount: getSnapshotChildCount(value),
  };

  if (arraySlice) {
    summary.arraySlice = arraySlice;
  }

  if (Array.isArray(value)) {
    const total = value.length;
    const chunkSize = arraySlice?.count ?? DEFAULT_SNAPSHOT_ARRAY_SLICE_COUNT;
    const children: SnapshotSummaryChild[] = [];

    for (let start = 0; start < total && children.length < MAX_SNAPSHOT_SUMMARY_CHILDREN; start += chunkSize) {
      const end = Math.min(start + chunkSize, total);
      children.push(createSnapshotSummaryChild(`${start}-${end - 1}`, [...pathSegments, `${start}:${end - 1}`], value.slice(start, end)));
    }

    summary.children = children;
    return summary;
  }

  if (value !== null && typeof value === 'object') {
    summary.children = Object.entries(value)
      .slice(0, MAX_SNAPSHOT_SUMMARY_CHILDREN)
      .map(([key, childValue]) => createSnapshotSummaryChild(key, [...pathSegments, key], childValue));
    return summary;
  }

  summary.preview = typeof value === 'string' ? value.slice(0, 500) : String(value);
  return summary;
}

function selectSnapshotValue(
  root: unknown,
  options: { path?: string; sliceStart?: number; sliceCount?: number },
): {
  value: unknown;
  pathSegments: SnapshotPathSegment[];
  arraySlice?: { start: number; count: number; total: number; applied: boolean };
} {
  const pathSegments = parseSnapshotPath(options.path);
  const selectedValue = getSnapshotValueAtPath(root, pathSegments);

  if (!Array.isArray(selectedValue)) {
    return { value: selectedValue, pathSegments };
  }

  if (options.sliceStart === undefined && options.sliceCount === undefined) {
    return {
      value: selectedValue,
      pathSegments,
      arraySlice: {
        start: 0,
        count: DEFAULT_SNAPSHOT_ARRAY_SLICE_COUNT,
        total: selectedValue.length,
        applied: false,
      },
    };
  }

  const sliceStart = options.sliceStart ?? 0;
  const sliceCount = options.sliceCount ?? DEFAULT_SNAPSHOT_ARRAY_SLICE_COUNT;
  return {
    value: selectedValue.slice(sliceStart, sliceStart + sliceCount),
    pathSegments,
    arraySlice: {
      start: sliceStart,
      count: sliceCount,
      total: selectedValue.length,
      applied: true,
    },
  };
}

// ─── Tool Definitions ─────────────────────────────────────────────────────────

export const TOOLS: McpToolDefinition[] = [
  // ── UI interaction (like Chrome DevTools Protocol) ────────────────────────
  {
    name: 'ui-window',
    description:
      'List, open, or close app windows. Use this to open windows like Preferences before targeting them with other UI tools. Accepts either MCP targets such as "main-window" / "preferences-window" or internal window names such as "preferences" / "notifications".',
    inputSchema: {
      action: z.enum(['list', 'open', 'close']).describe('Window action to perform.'),
      window: z.string().optional().describe('Required for open/close. Supports MCP targets like "main-window" / "preferences-window" or window names like "preferences".'),
      meta: z.record(z.string(), z.unknown()).optional().describe('Optional window metadata to pass when opening a window.'),
      multiple: z.boolean().optional().describe('Allow multiple windows with the same name when opening.'),
      recreate: z.boolean().optional().describe('Recreate the window if it is already open.'),
      recreateUnlessWorkspaceID: z.string().optional().describe('Recreate the window unless its stored workspaceID already matches this value.'),
    },
  },
  {
    name: 'ui-snapshot',
    description:
      'Get a bounded DOM/text snapshot: page title, URL, text, interactive controls, and links. workspaceId targets a wiki webview; use "main-window" for the main React UI or "preferences-window" for Settings. For oversized results, the tool returns a structural summary and supports drilling into a path or array slice.',
    inputSchema: {
      workspaceId: z.string().optional().describe('Workspace ID, or "main-window" / "preferences-window" for app windows. Omit to use active workspace.'),
      path: z.string().optional().describe('Optional dot path into the snapshot result, for example "nodes" or "nodes[0].childIds".'),
      sliceStart: z.number().optional().describe('Optional start index when the selected path points to an array.'),
      sliceCount: z.number().optional().describe('Optional number of array items to return from the selected path.'),
      maxBytes: z.number().optional().describe('Maximum serialized JSON size before the result is summarized. Default: 49152 bytes.'),
    },
  },
  {
    name: 'ui-screenshot',
    description:
      'Capture a PNG image. workspaceId targets a wiki webview; use "main-window" for the main React UI or "preferences-window" for Settings. Omit to use active workspace. On high-DPI displays PNG pixels may differ from the ui-snapshot viewport. For ui-click use x = round(pixelX * viewport.width / PNG width), y = round(pixelY * viewport.height / PNG height) for the same target and size.',
    inputSchema: {
      workspaceId: z.string().optional().describe('Workspace ID, or "main-window" / "preferences-window" for app windows. Omit to use active workspace.'),
    },
  },
  {
    name: 'ui-click',
    description: 'Click at (x, y). workspaceId targets a wiki webview; use "main-window" for the main React UI or "preferences-window" for Settings. Omit to use active workspace.',
    inputSchema: {
      x: z.number().describe('X coordinate from the left in ui-snapshot viewport pixels, not raw screenshot pixels.'),
      y: z.number().describe('Y coordinate from the top in ui-snapshot viewport pixels, not raw screenshot pixels.'),
      workspaceId: z.string().optional().describe('Workspace ID, or "main-window" / "preferences-window" for app windows. Omit to use active workspace.'),
      button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button (default: left)'),
      clickCount: z.number().optional().describe('Number of clicks: 1=single, 2=double. Default: 1.'),
    },
  },
  {
    name: 'ui-type',
    description:
      'Type text into the currently focused element. workspaceId targets a wiki webview; use "main-window" for the main React UI or "preferences-window" for Settings. A timed-out insertion may still complete; verify the field before retrying.',
    inputSchema: {
      text: z.string().describe('Text to type'),
      workspaceId: z.string().optional().describe('Workspace ID, or "main-window" / "preferences-window" for app windows. Omit to use active workspace.'),
    },
  },
  {
    name: 'ui-key',
    description: 'Press a keyboard key or shortcut, e.g. "Enter", "Escape", "Control+s". Use "main-window" or "preferences-window" to target app windows.',
    inputSchema: {
      key: z.string().describe('Key name or combo, e.g. "Enter", "Tab", "Control+s"'),
      workspaceId: z.string().optional().describe('Workspace ID, or "main-window" / "preferences-window" for app windows. Omit to use active workspace.'),
    },
  },
  {
    name: 'ui-navigate',
    description: 'Navigate the workspace webview to a URL, e.g. "tidgi://workspaceId/#TiddlerTitle". Only works for wiki webviews, not "main-window".',
    inputSchema: {
      url: z.string().describe('URL to load'),
      workspaceId: z.string().optional().describe('Workspace ID. Omit to use active workspace.'),
    },
  },
  {
    name: 'ui-evaluate',
    description:
      'Run JavaScript inside a TidGi UI page to inspect the DOM, app window state or the wiki webview ($tw.wiki). Use run-tool-script to orchestrate tools and the approved host shell tool for terminal, SSH or filesystem work.',
    inputSchema: {
      script: z.string().describe('JavaScript for the page. Use an explicit return statement to return a value.'),
      workspaceId: z.string().optional().describe('Workspace ID, or "main-window" / "preferences-window" for app windows. Omit to use active workspace.'),
    },
  },
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new RendererCommandTimeoutError(label, ms));
    }, ms);

    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function runRendererCommand<T>(
  webContents: WebContents,
  name: string,
  timeoutMs: number,
  command: () => Promise<T>,
): Promise<T> {
  const activeCommand = rendererCommandStates.get(webContents);
  if (activeCommand !== undefined) {
    throw new Error(
      `${name} is unavailable because ${activeCommand.name} is still running for this window. ` +
        'Reload or close the window before trying another renderer-evaluation command.',
    );
  }

  const commandState: RendererCommandState = { name };
  rendererCommandStates.set(webContents, commandState);
  const execution = Promise.resolve().then(command);
  void execution.then(
    () => {
      if (rendererCommandStates.get(webContents) === commandState) {
        rendererCommandStates.delete(webContents);
      }
    },
    () => {
      if (rendererCommandStates.get(webContents) === commandState) {
        rendererCommandStates.delete(webContents);
      }
    },
  );

  try {
    return await withTimeout(execution, timeoutMs, name);
  } catch (error) {
    // A regular failure means Chromium has completed the command. A timeout is
    // different: its promise can remain pending after the MCP response has
    // returned, so retain the state to prevent an unbounded queue of commands.
    if (!(error instanceof RendererCommandTimeoutError) && rendererCommandStates.get(webContents) === commandState) {
      rendererCommandStates.delete(webContents);
    }
    throw error;
  }
}

function removeSnapshotInvalidationListener(webContents: WebContents, listener: () => void): void {
  webContents.removeListener('did-start-loading', listener);
  webContents.removeListener('did-navigate-in-page', listener);
  webContents.removeListener('destroyed', listener);
  webContents.removeListener('render-process-gone', listener);
}

function addSnapshotInvalidationListener(webContents: WebContents, listener: () => void): void {
  webContents.once('did-start-loading', listener);
  webContents.once('did-navigate-in-page', listener);
  webContents.once('destroyed', listener);
  webContents.once('render-process-gone', listener);
}

function invalidateSnapshotCache(webContents: WebContents): void {
  const entry = snapshotCache.get(webContents);
  if (entry === undefined) {
    return;
  }

  snapshotCache.delete(webContents);
  removeSnapshotInvalidationListener(webContents, entry.invalidationListener);
}

function getCachedSnapshot(webContents: WebContents): SnapshotCacheEntry | undefined {
  const entry = snapshotCache.get(webContents);
  if (entry === undefined) {
    return undefined;
  }

  if (entry.expiresAt <= Date.now()) {
    invalidateSnapshotCache(webContents);
    return undefined;
  }

  return entry;
}

function cacheSnapshot(webContents: WebContents, value: unknown): void {
  invalidateSnapshotCache(webContents);
  const invalidationListener = () => {
    invalidateSnapshotCache(webContents);
  };
  const entry: SnapshotCacheEntry = {
    value,
    expiresAt: Date.now() + SNAPSHOT_CACHE_TTL_MS,
    invalidationListener,
  };
  snapshotCache.set(webContents, entry);
  addSnapshotInvalidationListener(webContents, invalidationListener);
}

function getCachedSnapshotViewport(webContents: WebContents): { width: number; height: number } | undefined {
  const cachedSnapshot = getCachedSnapshot(webContents)?.value;
  if (cachedSnapshot === null || typeof cachedSnapshot !== 'object') {
    return undefined;
  }

  const viewport = (cachedSnapshot as Record<string, unknown>).viewport;
  if (viewport === null || typeof viewport !== 'object') {
    return undefined;
  }

  const { width, height } = viewport as Record<string, unknown>;
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isFinite(width) || !Number.isFinite(height)) {
    return undefined;
  }

  return { width, height };
}

/**
 * Snapshot in the renderer instead of through Chromium's full accessibility
 * tree. On macOS, Accessibility.getFullAXTree can enter a native wait that is
 * not interruptible by Promise.race, blocking follow-up MCP traffic even after
 * our JavaScript timeout fires. This bounded DOM read has no DevTools attach /
 * detach lifecycle and keeps its result small before it crosses process IPC.
 */
const SNAPSHOT_RENDERER_SCRIPT = String.raw`(() => {
  const maxTextLength = ${SNAPSHOT_MAX_TEXT_LENGTH};
  const maxInteractiveElements = ${SNAPSHOT_MAX_INTERACTIVE_ELEMENTS};
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const root = document.body || document.documentElement;
  const textParts = [];
  let textLength = 0;
  let textTruncated = false;

  if (root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || /^(SCRIPT|STYLE|NOSCRIPT)$/i.test(parent.tagName)) continue;
      const text = normalize(node.nodeValue);
      if (!text) continue;
      const remaining = maxTextLength - textLength;
      if (remaining <= 0) {
        textTruncated = true;
        break;
      }
      const part = text.slice(0, remaining);
      textParts.push(part);
      textLength += part.length;
      if (part.length < text.length) {
        textTruncated = true;
        break;
      }
    }
  }

  const interactive = [];
  const selector = 'a,button,input,select,textarea,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[contenteditable="true"]';
  const elements = document.querySelectorAll(selector);
  const maxCandidateElements = ${SNAPSHOT_MAX_CANDIDATE_ELEMENTS};
  let candidateCount = 0;
  for (let index = 0; index < elements.length && candidateCount < maxCandidateElements && interactive.length < maxInteractiveElements; index += 1) {
    const element = elements[index];
    candidateCount += 1;
    const rect = element.getBoundingClientRect();
    const intersectsViewport = viewportWidth > 0 && viewportHeight > 0
      && rect.bottom > 0 && rect.right > 0 && rect.top < viewportHeight && rect.left < viewportWidth;
    if (!intersectsViewport) continue;
    const style = window.getComputedStyle(element);
    const visible = rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    if (!visible) continue;
    const x = Math.max(0, Math.min(viewportWidth - 1, Math.round(rect.left + rect.width / 2)));
    const y = Math.max(0, Math.min(viewportHeight - 1, Math.round(rect.top + rect.height / 2)));
    const hit = document.elementFromPoint(x, y);
    if (!hit || (!element.contains(hit) && !hit.contains(element))) continue;
    const tag = element.tagName.toLowerCase();
    const type = tag === 'input' ? String(element.getAttribute('type') || 'text').toLowerCase() : undefined;
    const isPassword = type === 'password';
    interactive.push({
      tag,
      type,
      role: element.getAttribute('role') || undefined,
      name: normalize(element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('name')) || undefined,
      text: isPassword ? '[redacted]' : (normalize(element.textContent) || undefined),
      id: element.id || undefined,
      href: tag === 'a' ? element.getAttribute('href') || undefined : undefined,
      disabled: 'disabled' in element ? Boolean(element.disabled) : undefined,
      x,
      y,
    });
  }

  // Keep the top-level nodes field used by the former CDP result. The
  // compact nodes are intentionally not a complete AX tree, but existing MCP
  // callers can continue to drill into nodes while newer callers can use
  // the clearer text/interactive fields below.
  const rootNode = {
    nodeId: '0',
    ignored: false,
    role: { type: 'role', value: 'RootWebArea' },
    name: { type: 'computedString', value: document.title },
    properties: [
      { name: 'url', value: { type: 'string', value: window.location.href } },
      { name: 'text', value: { type: 'string', value: textParts.join(' ') } },
    ],
    childIds: interactive.map((_, index) => String(index + 1)),
  };
  const nodes = [rootNode, ...interactive.map((control, index) => ({
    nodeId: String(index + 1),
    ignored: false,
    role: { type: 'role', value: control.role || (control.tag === 'a' ? 'link' : control.tag === 'input' ? 'textbox' : 'button') },
    name: { type: 'computedString', value: control.name || control.text || '' },
    properties: [
      { name: 'tag', value: { type: 'string', value: control.tag } },
      ...(control.disabled === undefined ? [] : [{ name: 'disabled', value: { type: 'boolean', value: control.disabled } }]),
    ],
  }))];

  return {
    nodes,
    title: document.title,
    url: window.location.href,
    viewport: { width: viewportWidth, height: viewportHeight },
    text: textParts.join(' '),
    textTruncated,
    interactive,
    interactiveTruncated: elements.length > candidateCount || interactive.length >= maxInteractiveElements,
  };
})()`;

function assertWikiNavigateTarget(workspaceId: string | undefined): void {
  if (!workspaceId) {
    return;
  }
  if (WINDOW_TARGETS.has(workspaceId)) {
    throw new Error(`ui-navigate does not support app window target "${workspaceId}". Use a workspace ID instead.`);
  }
  if (APP_WINDOW_NAMES.includes(workspaceId as WindowNames)) {
    throw new Error(`ui-navigate does not support app window "${workspaceId}". Use a workspace ID instead.`);
  }
}

async function getWebContents(workspaceId: string | undefined, includeBrowserWindow = false) {
  // Special targets: app windows like main or preferences.
  if (workspaceId && WINDOW_TARGETS.has(workspaceId)) {
    const windowService = container.get<IWindowService>(serviceIdentifier.Window);
    const windowName = WINDOW_TARGETS.get(workspaceId)!;
    const win = windowService.get(windowName);
    if (!win) throw new Error(`${workspaceId} not found.`);
    const { webContents } = win;
    if (webContents.isDestroyed()) throw new Error(`${workspaceId} webContents is destroyed.`);
    return { webContents, wsId: workspaceId, browserWindow: win };
  }

  // Wiki webview target
  const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
  const viewService = container.get<IViewService>(serviceIdentifier.View);

  let wsId = workspaceId;
  if (!wsId) {
    const active = await workspaceService.getActiveWorkspace();
    if (!active) throw new Error('No active workspace.');
    wsId = active.id;
  }
  const view = viewService.getView(wsId, WindowNames.main);
  if (!view) throw new Error(`No view found for workspace ${wsId}. It may not be loaded yet.`);
  const { webContents } = view;
  if (webContents.isDestroyed()) throw new Error(`WebContents for workspace ${wsId} is destroyed.`);
  return {
    webContents,
    wsId,
    browserWindow: includeBrowserWindow ? BrowserWindow.fromWebContents(webContents) ?? undefined : undefined,
  };
}

/**
 * Electron's sendInputEvent only reaches a BrowserWindow when that window is
 * focused. MCP requests can arrive while another window owns focus, so every
 * input operation must establish focus itself instead of relying on the last
 * user interaction. Focusing the WebContentsView as well is important for
 * wiki workspaces hosted inside the main window.
 */
function focusInputTarget(target: Awaited<ReturnType<typeof getWebContents>>): void {
  const { browserWindow, webContents } = target;
  if (browserWindow !== undefined && !browserWindow.isDestroyed()) {
    browserWindow.focus();
  }
  webContents.focus();
}

/** Let renderer input handlers and React state updates run before returning. */
function waitForInputDispatch(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

// Electron's sendInputEvent targets only the host renderer. Chromium's input
// router performs hit testing across process boundaries (e.g. a Wiki split).
async function clickAcrossFrames(contents: WebContents, x: number, y: number, button: string, count: number) {
  const client = contents.debugger;
  const owned = !client.isAttached();
  if (owned) client.attach();
  try {
    await client.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    for (let clickCount = 1; clickCount <= count; clickCount++) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await client.sendCommand('Input.dispatchMouseEvent', { type, x, y, button, clickCount });
      }
    }
  } finally {
    if (owned && client.isAttached()) client.detach();
  }
}

const KEY_ALIASES: Record<string, string> = {
  esc: 'Escape',
  escape: 'Escape',
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  space: 'Space',
  spacebar: 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  left: 'Left',
  right: 'Right',
  up: 'Up',
  down: 'Down',
};

/**
 * Electron expects accelerator-style key names. Keep the public MCP spelling
 * forgiving while ensuring printable keys and common aliases are dispatched
 * consistently across platforms.
 */
function normalizeInputKey(key: string): string {
  const trimmed = key.trim();
  const aliasKey = trimmed.toLowerCase();
  const alias = Object.prototype.hasOwnProperty.call(KEY_ALIASES, aliasKey)
    ? KEY_ALIASES[aliasKey]
    : undefined;
  if (alias !== undefined) {
    return alias;
  }
  if (trimmed.length === 1 && /[a-z]/i.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  if (/^f\d{1,2}$/i.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  return trimmed;
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function callTool(name: string, input: ToolInput): Promise<unknown> {
  switch (name) {
    // ── UI interaction ────────────────────────────────────────────────────
    case 'ui-window': {
      const { action, window, meta, multiple, recreate, recreateUnlessWorkspaceID } = input as {
        action: 'list' | 'open' | 'close';
        window?: string;
        meta?: Record<string, unknown>;
        multiple?: boolean;
        recreate?: boolean;
        recreateUnlessWorkspaceID?: string;
      };
      const windowService = container.get<IWindowService>(serviceIdentifier.Window);

      if (action === 'list') {
        return {
          targetAliases: Object.fromEntries(WINDOW_TARGETS),
          windows: APP_WINDOW_NAMES.map(windowName => getWindowState(windowService, windowName)),
        };
      }

      if (!window) {
        throw new Error(`window is required for ui-window action "${action}".`);
      }

      const windowName = resolveWindowName(window);

      if (action === 'open') {
        await windowService.open(windowName, meta, getOpenConfig({ multiple, recreate, recreateUnlessWorkspaceID }));
        return getWindowState(windowService, windowName);
      }

      await windowService.close(windowName);
      return {
        success: true,
        windowName,
        target: TARGET_WINDOW_NAMES.get(windowName) ?? null,
        isOpen: false,
      };
    }

    case 'ui-snapshot': {
      const { workspaceId, path, sliceStart, sliceCount, maxBytes = DEFAULT_SNAPSHOT_MAX_BYTES } = input as {
        workspaceId?: string;
        path?: string;
        sliceStart?: number;
        sliceCount?: number;
        maxBytes?: number;
      };
      const { webContents } = await getWebContents(workspaceId);
      const cachedSnapshot = getCachedSnapshot(webContents);
      let result: unknown;
      if (cachedSnapshot === undefined) {
        result = await runRendererCommand<unknown>(
          webContents,
          'ui-snapshot',
          RENDERER_COMMAND_TIMEOUT_MS,
          async (): Promise<unknown> => webContents.executeJavaScript(SNAPSHOT_RENDERER_SCRIPT, true),
        );
        cacheSnapshot(webContents, result);
      } else {
        result = cachedSnapshot.value;
      }
      const selected = selectSnapshotValue(result, { path, sliceStart, sliceCount });
      if (getSerializedBytes(selected.value) <= maxBytes) {
        return selected.value;
      }

      return summarizeSnapshotValue(selected.value, selected.pathSegments, maxBytes, selected.arraySlice);
    }

    case 'ui-screenshot': {
      const { workspaceId } = input as { workspaceId?: string };
      const { webContents } = await getWebContents(workspaceId);
      const image = await withTimeout(webContents.capturePage(), RENDERER_COMMAND_TIMEOUT_MS, 'ui-screenshot');
      const png = image.isEmpty() ? undefined : image.toPNG();
      if (!png?.length) throw new Error('ui-screenshot returned an empty image. Check that the target is visible and its renderer is responsive.');
      return { type: 'image', mimeType: 'image/png', data: png.toString('base64') };
    }

    case 'ui-click': {
      const { workspaceId, x, y, button = 'left', clickCount = 1 } = input as {
        workspaceId?: string;
        x: number;
        y: number;
        button?: 'left' | 'right' | 'middle';
        clickCount?: number;
      };
      const target = await getWebContents(workspaceId, true);
      const { webContents } = target;
      const cachedViewport = getCachedSnapshotViewport(webContents);
      if (cachedViewport !== undefined && (x < 0 || y < 0 || x >= cachedViewport.width || y >= cachedViewport.height)) {
        throw new Error(
          `ui-click coordinates (${x}, ${y}) are outside the current viewport ` +
            `(${cachedViewport.width} × ${cachedViewport.height}). Take a new ui-snapshot before clicking.`,
        );
      }
      invalidateSnapshotCache(webContents);
      focusInputTarget(target);
      const main = webContents.mainFrame;
      if (main?.framesInSubtree.some(frame => frame.processId !== main.processId)) {
        await runRendererCommand(webContents, 'ui-click', RENDERER_COMMAND_TIMEOUT_MS, () => clickAcrossFrames(webContents, x, y, button, clickCount));
        return { success: true, x, y };
      }
      // Move first so Chromium updates its hit-test/hover target before MUI's
      // ButtonBase receives the press. This also mirrors a real pointer click.
      webContents.sendInputEvent({ type: 'mouseMove', x, y });
      for (let index = 0; index < clickCount; index++) {
        webContents.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount });
        webContents.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount });
      }
      await waitForInputDispatch();
      return { success: true, x, y };
    }

    case 'ui-type': {
      const { workspaceId, text } = input as { workspaceId?: string; text: string };
      const target = await getWebContents(workspaceId, true);
      const { webContents } = target;
      await runRendererCommand(webContents, 'ui-type', RENDERER_COMMAND_TIMEOUT_MS, async () => {
        if (webContents.isCrashed?.()) throw new Error('ui-type: the target renderer has crashed. Reload the window before typing.');
        // Capture the clicked frame before focusing the host can move focus back to the main page.
        const frame = webContents.focusedFrame;
        invalidateSnapshotCache(webContents);
        focusInputTarget(target);
        if (frame && frame !== webContents.mainFrame) {
          // insertText can silently miss a cross-origin iframe. Never replay its input in the host.
          const inserted: unknown = await frame.executeJavaScript(`document.execCommand('insertText', false, ${JSON.stringify(text)})`, true);
          if (inserted !== true) throw new Error('ui-type: the focused iframe rejected text insertion. Click an editable field inside that frame first.');
          return;
        }
        await webContents.insertText(text);
      });
      await waitForInputDispatch();
      return { success: true, length: text.length };
    }

    case 'ui-key': {
      const { workspaceId, key } = input as { workspaceId?: string; key: string };
      const target = await getWebContents(workspaceId, true);
      const { webContents } = target;
      invalidateSnapshotCache(webContents);
      focusInputTarget(target);
      const parts = key.split('+').map(part => part.trim()).filter(Boolean);
      const mainKey = normalizeInputKey(parts.at(-1) ?? key);
      const modifierMap: Record<string, 'shift' | 'control' | 'alt' | 'meta'> = {
        shift: 'shift',
        ctrl: 'control',
        control: 'control',
        alt: 'alt',
        option: 'alt',
        meta: 'meta',
        cmd: 'meta',
        command: 'meta',
      };
      const modifiers = parts
        .slice(0, -1)
        .map(m => modifierMap[m.toLowerCase()])
        .filter((m): m is 'shift' | 'control' | 'alt' | 'meta' => m !== undefined);
      webContents.sendInputEvent({ type: 'keyDown', keyCode: mainKey, modifiers });
      webContents.sendInputEvent({ type: 'keyUp', keyCode: mainKey, modifiers });
      await waitForInputDispatch();
      return { success: true, key };
    }

    case 'ui-navigate': {
      const { workspaceId, url } = input as { workspaceId?: string; url: string };
      assertWikiNavigateTarget(workspaceId);
      const { webContents } = await getWebContents(workspaceId);
      invalidateSnapshotCache(webContents);
      await withTimeout(webContents.loadURL(url), 15_000, 'ui-navigate');
      return { success: true, url };
    }

    case 'ui-evaluate': {
      const { workspaceId, script } = input as { workspaceId?: string; script: string };
      const { webContents } = await getWebContents(workspaceId);
      invalidateSnapshotCache(webContents);
      // Wrap in async IIFE so:
      // 1. SyntaxErrors are caught by the outer try/catch inside the string (they surface as rejects from executeJavaScript)
      // 2. Runtime errors are returned as structured { ok, error } so the AI can read them
      const wrapped = `(async () => {
  try {
    const __r = await (async function __eval() { ${script} })();
    return JSON.stringify({ ok: true, value: __r === undefined ? null : __r });
  } catch (e) {
    return JSON.stringify({ ok: false, error: (e && e.message) ? e.message : String(e), stack: (e && e.stack) ? String(e.stack) : '' });
  }
})()`;
      let raw: { ok: boolean; value?: unknown; error?: string; stack?: string };
      try {
        const json = await runRendererCommand(
          webContents,
          'ui-evaluate',
          UI_EVALUATE_TIMEOUT_MS,
          () => webContents.executeJavaScript(wrapped, true),
        ) as string;
        raw = JSON.parse(json) as typeof raw;
      } catch (execError) {
        // SyntaxError at parse time — extract message from Electron's error object
        const message = execError instanceof Error
          ? execError.message
          : (typeof execError === 'object' && execError !== null && 'message' in execError)
          ? String((execError as Record<string, unknown>).message)
          : String(execError);
        throw new Error(`ui-evaluate syntax/execution error: ${message}`);
      }
      if (!raw.ok) {
        // Redact absolute file paths from the stack before returning to avoid leaking local paths
        const redactedStack = (raw.stack ?? '')
          .replace(/[A-Za-z]:\\[\s\S]*?(?=\n|\s{2,}|$)/gi, '<redacted>')
          .replace(/\/(?:Users|home)\/[\s\S]*?(?=\n|\s{2,}|$)/g, '<redacted>');
        throw new Error(`ui-evaluate script error: ${raw.error ?? '(unknown)'}\n${redactedStack}`);
      }
      return raw.value;
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
