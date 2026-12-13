import { getPreloadPath } from '@services/windows/viteEntry';
import { BrowserWindow, WebContentsView, WebPreferences } from 'electron';
import { inject, injectable } from 'inversify';

import { container } from '@services/container';
import type { IMenuService } from '@services/menu/interface';
import type { IPreferenceService } from '@services/preferences/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IThemeService } from '@services/theme/interface';
import type { IWikiService } from '@services/wiki/interface';
import type { IWindowService } from '@services/windows/interface';
import type { IWorkspaceService } from '@services/workspaces/interface';
import { isHtmlWikiWorkspace } from '@services/workspaces/workspacePaths';

import { MetaDataChannel, WindowChannel } from '@/constants/channels';
import { getDefaultTidGiUrl } from '@/constants/urls';
import getViewBounds from '@services/libs/getViewBounds';
import { logger } from '@services/libs/log';
import { type IBrowserViewMetaData, windowDimension, WindowNames } from '@services/windows/WindowProperties';
import { isWikiWorkspace, type IWorkspace } from '@services/workspaces/interface';
import debounce from 'lodash/debounce';
import { setViewEventName } from './constants';
import { ViewLoadUrlError } from './error';
import type { IViewService } from './interface';
import { registerViewMenu } from './registerMenu';
import { setupIpcServerRoutesHandlers } from './setupIpcServerRoutesHandlers';
import setupViewEventHandlers from './setupViewEventHandlers';
import { setupViewSession } from './setupViewSession';

@injectable()
export class View implements IViewService {
  constructor(
    @inject(serviceIdentifier.Preference) private readonly preferenceService: IPreferenceService,
    @inject(serviceIdentifier.MenuService) private readonly menuService: IMenuService,
    @inject(serviceIdentifier.Window) private readonly windowService: IWindowService,
    @inject(serviceIdentifier.Workspace) private readonly workspaceService: IWorkspaceService,
    @inject(serviceIdentifier.ThemeService) private readonly themeService: IThemeService,
  ) {}

  public async initialize(): Promise<void> {
    await registerViewMenu();
  }

  // ── Registry ──────────────────────────────────────────────

  /**
   * workspaceID → (windowName → WebContentsView)
   * Views stay in this map even when hidden (offscreen). Only `destroyAllViewsOfWorkspace` removes them.
   */
  private readonly views = new Map<string, Map<WindowNames, WebContentsView>>();
  private readonly viewLoads = new WeakMap<WebContentsView, Promise<void>>();

  /**
   * Track resize-listener cleanup functions so we can unbind them on destroy.
   * Key: `${workspaceID}-${windowName}`
   */
  private readonly resizeCleanups = new Map<string, () => void>();

  /**
   * Track custom bounds overrides (e.g. Agent split-view embed).
   * When set, the debounced window-resize handler skips auto-resizing this view.
   */
  private readonly customBoundsMap = new Map<string, { x: number; y: number; width: number; height: number }>();

  private readonly setViewEventTarget = new EventTarget();
  private readonly pendingViews = new WeakMap<BrowserWindow, Map<string, Promise<void>>>();

  public async getViewCount(): Promise<number> {
    return this.views.size;
  }

  public getView(workspaceID: string, windowName: WindowNames): WebContentsView | undefined {
    const view = this.views.get(workspaceID)?.get(windowName);
    if (view) {
      // Stale entry from a window that was destroyed (e.g. close-handler race in older builds).
      // Remove it so callers know to recreate the view rather than reusing a dead one.
      if (view.webContents.isDestroyed()) {
        this.views.get(workspaceID)?.delete(windowName);
        return undefined;
      }
      return view;
    }

    return undefined;
  }

  private setView(workspaceID: string, windowName: WindowNames, newView: WebContentsView): void {
    let windowViews = this.views.get(workspaceID);
    if (windowViews === undefined) {
      windowViews = new Map();
      this.views.set(workspaceID, windowViews);
    }
    windowViews.set(windowName, newView);
    this.setViewEventTarget.dispatchEvent(new Event(setViewEventName(workspaceID, windowName)));
  }

  public forEachView(function_: (view: WebContentsView, workspaceID: string, windowName: WindowNames) => void): void {
    for (const [workspaceID, windowViews] of this.views.entries()) {
      for (const [windowName, view] of windowViews.entries()) {
        function_(view, workspaceID, windowName);
      }
    }
  }

  public async getLoadedViewEnsure(workspaceID: string, windowName: WindowNames): Promise<WebContentsView> {
    let view = this.getView(workspaceID, windowName);
    if (view !== undefined) return view;
    // Wait for view to appear
    await new Promise<void>((resolve) => {
      this.setViewEventTarget.addEventListener(setViewEventName(workspaceID, windowName), () => {
        resolve();
      }, { once: true });
    });
    view = this.getView(workspaceID, windowName);
    if (view === undefined) {
      const message = `Still no view for ${workspaceID} in window ${windowName} after waiting.`;
      logger.error(message, { function: 'getLoadedViewEnsure' });
      throw new Error(message);
    }
    return view;
  }

  // ── Lifecycle ─────────────────────────────────────────────

  private shouldMuteAudio = false;
  private shouldPauseNotifications = false;

  public async alreadyHaveView(workspace: IWorkspace): Promise<boolean> {
    const hasMain = this.getView(workspace.id, WindowNames.main) !== undefined;
    const needsMini = await this.preferenceService.get('tidgiMiniWindow');
    if (!needsMini) return hasMain;
    const hasMini = this.getView(workspace.id, WindowNames.tidgiMiniWindow) !== undefined;
    return hasMain && hasMini;
  }

  public async addView(workspace: IWorkspace, windowName: WindowNames): Promise<void> {
    const browserWindow = this.windowService.get(windowName);
    if (browserWindow === undefined) {
      // A tray session can keep the wiki running with its main window closed.
      // Each window attaches the active wiki when it opens.
      if (windowName === WindowNames.main || windowName === WindowNames.tidgiMiniWindow) {
        return;
      }
      throw new Error(`Browser window ${windowName} is not ready for workspace ${workspace.id}`);
    }
    // A native 'show' event and workspace activation can request the same view
    // while its session is loading. A replacement window owns its own requests.
    const pending = this.pendingViews.get(browserWindow) ?? new Map<string, Promise<void>>();
    const creating = pending.get(workspace.id);
    if (creating) return creating;
    if (this.getView(workspace.id, windowName)) return;
    const creation = this.addViewToWindow(workspace, windowName, browserWindow);
    pending.set(workspace.id, creation);
    this.pendingViews.set(browserWindow, pending);
    try {
      await creation;
    } finally {
      pending.delete(workspace.id);
    }
  }

  private async addViewToWindow(workspace: IWorkspace, windowName: WindowNames, browserWindow: BrowserWindow): Promise<void> {
    const sharedWebPreferences = await this.getSharedWebPreferences(workspace);
    if (browserWindow.isDestroyed()) return;
    const view = await this.createViewAndAttach(workspace, browserWindow, sharedWebPreferences, windowName);
    this.setView(workspace.id, windowName, view);
    await this.initializeViewHandlersAndLoad(browserWindow, view, { workspace, sharedWebPreferences, windowName });
  }

  public async getSharedWebPreferences(workspace: IWorkspace): Promise<WebPreferences> {
    const { spellcheck } = this.preferenceService.getPreferences();
    const sessionOfView = await setupViewSession(workspace, this.preferenceService.getPreferences(), () => this.preferenceService.getPreferences());
    const browserViewMetaData: IBrowserViewMetaData = { workspace };
    return {
      devTools: true,
      spellcheck,
      nodeIntegration: false,
      contextIsolation: true,
      // Wiki plugins may call local or third-party services without CORS headers.
      // Keep this exception scoped to wiki views until those requests use an explicit proxy or opt-in permission.
      webSecurity: false,
      allowRunningInsecureContent: true,
      // Intentional: this service only creates wiki WebContentsView instances.
      // Keeping callbacks active while a view is offscreen avoids delayed sync events
      // when users switch between workspaces/sub-wikis.
      backgroundThrottling: false,
      session: sessionOfView,
      preload: getPreloadPath(),
      additionalArguments: [
        `${MetaDataChannel.browserViewMetaData}${WindowNames.view}`,
        `${MetaDataChannel.browserViewMetaData}${encodeURIComponent(JSON.stringify(browserViewMetaData))}`,
        '--unsafely-disable-devtools-self-xss-warnings',
      ],
    } satisfies WebPreferences;
  }

  public async createViewAndAttach(
    workspace: IWorkspace,
    browserWindow: BrowserWindow,
    sharedWebPreferences: WebPreferences,
    windowName: WindowNames,
  ): Promise<WebContentsView> {
    const view = new WebContentsView({ webPreferences: sharedWebPreferences });

    const shouldUseDarkColors = await this.themeService.shouldUseDarkColors();
    view.setBackgroundColor(shouldUseDarkColors ? '#212121' : '#ffffff');

    if (this.shouldMuteAudio) {
      view.webContents.audioMuted = true;
    }

    // Always add as child — visibility is controlled purely by bounds
    browserWindow.contentView.addChildView(view);

    // Set initial bounds: active or secondary/mini → visible; inactive main → offscreen
    if (workspace.active || windowName !== WindowNames.main) {
      let contentSize = browserWindow.getContentSize();
      // On Windows Server CI getContentSize() can return [0,0] for a window that was
      // just created off-screen. Use the configured default dimensions so the view
      // does not get zero-sized bounds (which prevents the compositor from painting it).
      if (contentSize[0] === 0 && contentSize[1] === 0) {
        const defaults = windowDimension[windowName];
        contentSize = [defaults?.width ?? 800, defaults?.height ?? 600];
        logger.warn('createViewAndAttach: getContentSize returned [0,0], using fallback dimensions', {
          function: 'createViewAndAttach',
          windowName,
          fallback: { width: contentSize[0], height: contentSize[1] },
        });
      }
      view.setBounds(await getViewBounds(contentSize as [number, number], { windowName }));
    } else {
      this.moveOffscreen(view, browserWindow);
    }

    this.bindResizeHandler(workspace.id, windowName, browserWindow, view);

    return view;
  }

  private bindResizeHandler(
    workspaceID: string,
    windowName: WindowNames,
    browserWindow: BrowserWindow,
    view: WebContentsView,
  ): void {
    const key = `${workspaceID}-${windowName}`;
    this.resizeCleanups.get(key)?.();

    const debouncedResize = debounce(async () => {
      if (browserWindow.isDestroyed()) return;
      const ws = await this.workspaceService.get(workspaceID);
      if (ws === undefined) return;
      // Skip resize for hidden (non-active) main-window views
      if (windowName === WindowNames.main && !ws.active) return;
      // Skip resize for views with custom bounds (Agent split-view)
      if (this.customBoundsMap.has(key)) return;

      const contentSize = browserWindow.getContentSize();
      // Window is minimized on Windows — getContentSize() returns [0,0]. Skip to avoid wiping view bounds.
      if (contentSize[0] === 0 && contentSize[1] === 0) return;
      view.setBounds(await getViewBounds(contentSize as [number, number], { windowName }));
    }, 200);

    browserWindow.on('resize', debouncedResize);
    this.resizeCleanups.set(key, () => {
      browserWindow.removeListener('resize', debouncedResize);
    });
  }

  public async initializeViewHandlersAndLoad(
    browserWindow: BrowserWindow,
    view: WebContentsView,
    configs: { sharedWebPreferences: WebPreferences; uri?: string; windowName: WindowNames; workspace: IWorkspace },
  ): Promise<void> {
    const { sharedWebPreferences, uri, workspace, windowName } = configs;
    setupViewEventHandlers(view, browserWindow, {
      shouldPauseNotifications: this.shouldPauseNotifications,
      workspace,
      sharedWebPreferences,
      loadInitialUrlWithCatch: async isCurrent => {
        await this.loadUrlForView(workspace, view, uri, isCurrent);
      },
      windowName,
    });
    setupIpcServerRoutesHandlers(view, workspace.id);
    await this.loadUrlForView(workspace, view, uri);
  }

  public async loadUrlForView(workspace: IWorkspace, view: WebContentsView, uri?: string, isCurrent?: () => boolean): Promise<void> {
    if (isCurrent && !isCurrent()) return;
    const { rememberLastPageVisited } = this.preferenceService.getPreferences();
    const lastUrl = isWikiWorkspace(workspace) ? workspace.lastUrl : null;
    const homeUrl = isWikiWorkspace(workspace) ? workspace.homeUrl : null;
    const urlToLoad = uri || (rememberLastPageVisited ? lastUrl : homeUrl) || homeUrl || getDefaultTidGiUrl(workspace.id);
    try {
      // Reset the error flag BEFORE loading so that transient failures (e.g. worker
      // not yet ready during parallel init) don't permanently block URL loading.
      // The did-fail-load handler will re-set didFailLoadErrorMessage if the load
      // genuinely fails — but we must give loadURL a chance to fire did-start-loading
      // (which also clears the flag) before checking workspaceDidFailLoad.
      await this.workspaceService.updateMetaData(workspace.id, { didFailLoadErrorMessage: null, isLoading: true });
      if (await this.workspaceService.workspaceDidFailLoad(workspace.id)) {
        // Still marked as failed — the updateMetaData above may have been overridden
        // by a concurrent error.  Don't retry: the view will show an error.
        return;
      }
      if (view.webContents.isDestroyed() || (isCurrent && !isCurrent())) return;
      await this.navigateView(view, urlToLoad, isCurrent);
      const unregisterContextMenu = await this.menuService.initContextMenuForWindowWebContents(view.webContents, workspace.id);
      view.webContents.on('destroyed', () => {
        unregisterContextMenu();
      });
    } catch (error) {
      logger.warn(new ViewLoadUrlError(urlToLoad, `${(error as Error).message} ${(error as Error).stack ?? ''}`));
    }
  }

  private navigateView(view: WebContentsView, url: string, isCurrent?: () => boolean, forceReload = false): Promise<void> {
    const navigate = async () => {
      if (view.webContents.isDestroyed() || (isCurrent && !isCurrent())) return;
      const currentUrl = view.webContents.getURL();
      if (forceReload && currentUrl.split('#')[0] === url.split('#')[0]) {
        // Restore a saved fragment synchronously without starting a second
        // Chromium navigation. loadURL(fragment) can still have pending events
        // after its promise settles, which would abort a following reload.
        if (currentUrl !== url) {
          await view.webContents.executeJavaScript(`history.replaceState(history.state, "", ${JSON.stringify(url)})`);
        }
        if (view.webContents.isDestroyed()) return;
        await this.reloadViewDocument(view);
        return;
      }
      await view.webContents.loadURL(url);
    };
    // Restart can arrive while the view's first document/preload is still
    // initializing. Serialize loads instead of aborting that first navigation.
    const navigation = (this.viewLoads.get(view) ?? Promise.resolve()).then(navigate, navigate);
    this.viewLoads.set(view, navigation);
    const settled = () => {
      if (this.viewLoads.get(view) === navigation) this.viewLoads.delete(view);
    };
    void navigation.then(settled, settled);
    return navigation;
  }

  private reloadViewDocument(view: WebContentsView): Promise<void> {
    const contents = view.webContents;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        contents.removeListener('did-finish-load', finished);
        contents.removeListener('did-fail-load', failed);
        contents.removeListener('did-stop-loading', stopped);
        contents.removeListener('destroyed', destroyed);
        contents.removeListener('will-prevent-unload', prevented);
      };
      const finished = () => {
        cleanup();
        resolve();
      };
      const fail = (error: Error) => {
        cleanup();
        reject(error);
      };
      const failed = (_event: Electron.Event, code: number, description: string, _url: string, isMainFrame: boolean) => {
        if (isMainFrame) fail(new Error(`Wiki reload failed: ${description} (${code})`));
      };
      const stopped = () => {
        fail(new Error('Wiki reload stopped before document completion'));
      };
      const destroyed = () => {
        fail(new Error('Wiki view destroyed during reload'));
      };
      const prevented = () => {
        fail(new Error('Wiki reload cancelled by page unload handler'));
      };
      contents.on('did-finish-load', finished);
      contents.on('did-fail-load', failed);
      contents.on('did-stop-loading', stopped);
      contents.on('destroyed', destroyed);
      contents.on('will-prevent-unload', prevented);
      try {
        contents.reload();
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  public async reloadViewsWebContents(workspaceID?: string): Promise<void> {
    const workspaceIds = new Set<string>();
    this.forEachView((view, id) => {
      if ((workspaceID === undefined || id === workspaceID) && !view.webContents.isDestroyed()) workspaceIds.add(id);
    });
    await Promise.all([...workspaceIds].map(async id => {
      const workspace = await this.workspaceService.get(id);
      if (workspace && isWikiWorkspace(workspace) && !isHtmlWikiWorkspace(workspace)) {
        await container.get<IWikiService>(serviceIdentifier.Wiki).waitForPendingSaves(id);
      }
    }));
    const rememberLastPageVisited = await this.preferenceService.get('rememberLastPageVisited');
    const navigations: Array<Promise<void>> = [];
    this.forEachView((view, id) => {
      if (workspaceID !== undefined && id !== workspaceID) return;
      if (!view.webContents || view.webContents.isDestroyed()) return;
      navigations.push((async () => {
        let url = view.webContents.getURL();
        if (workspaceID !== undefined && rememberLastPageVisited) {
          const workspace = await this.workspaceService.get(workspaceID);
          if (workspace && isWikiWorkspace(workspace) && workspace.lastUrl) {
            url = workspace.lastUrl;
          }
        }
        if (view.webContents.isDestroyed()) return;
        if (!url || url === 'about:blank') url = getDefaultTidGiUrl(id);
        await this.navigateView(view, url, undefined, true);
      })());
    });
    await Promise.all(navigations);
  }

  public async reloadViewsWebContentsIfDidFailLoad(): Promise<void> {
    this.forEachView(async (view, id) => {
      if (await this.workspaceService.workspaceDidFailLoad(id)) {
        view.webContents?.reload();
      }
    });
  }

  // ── Visibility (offscreen-bounds only) ────────────────────

  private moveOffscreen(view: WebContentsView, browserWindow: BrowserWindow): void {
    // When the window is minimized on Windows, getContentSize returns [0,0].
    // Fall back to a non-zero size so the view is placed safely offscreen and not at origin with 0 size.
    const [w, h] = browserWindow.getContentSize();
    const safeW = w > 0 ? w : 1200;
    const safeH = h > 0 ? h : 800;
    view.setBounds({ x: -safeW, y: -safeH, width: safeW, height: safeH });
  }

  /**
   * Views that are currently "shown" via showView().
   * setViewBounds(undefined) will NOT move these offscreen, because showView
   * may have already placed them at full-window bounds and a late-arriving
   * cleanup call from WikiEmbedTabContent would hide them.
   */
  private readonly activelyShownViews = new Set<string>();

  public async showView(workspaceID: string, windowName: WindowNames): Promise<void> {
    const view = this.getView(workspaceID, windowName);
    const browserWindow = this.windowService.get(windowName);
    if (view === undefined || browserWindow === undefined) {
      logger.warn('showView: view or window not found', { workspaceID, windowName });
      return;
    }
    // Clear any stale custom bounds (e.g. left over from WikiEmbed split-view)
    // so that realignView / window-resize handlers use normal full-window bounds.
    const key = `${workspaceID}-${windowName}`;
    this.customBoundsMap.delete(key);
    this.activelyShownViews.add(key);
    // Ensure the view is attached as a child. The remove-add sequence forces
    // Electron to repaint, preventing blank screen bugs when restoring a window
    // from minimized/hidden state. If the view is not yet attached, addChildView
    // alone is enough; if it is attached, removing first ensures re-adding
    // properly triggers the compositor.
    let attached = false;
    try {
      browserWindow.contentView.removeChildView(view);
      attached = true;
    } catch (error: unknown) {
      // View was not attached — normal for window-recreation or first-show.
      // Keep the lifecycle probe observable without failing the show path.
      logger.debug('showView: removeChildView skipped', { workspaceID, windowName, error });
    }
    try {
      browserWindow.contentView.addChildView(view);
      attached = true;
    } catch (addError) {
      // If removeChildView succeeded but addChildView fails, the view is
      // orphaned (removed but not re-added). Log the error and attempt
      // a second add in case the failure was transient.
      if (attached) {
        logger.error('showView: addChildView failed after successful remove, view may be orphaned', {
          workspaceID,
          windowName,
          error: addError,
        });
        try {
          browserWindow.contentView.addChildView(view);
        } catch {
          logger.error('showView: second addChildView attempt also failed', { workspaceID, windowName });
        }
      }
    }
    // If the BrowserWindow was recreated, the resize listener is still bound to the
    // old BrowserWindow instance. Rebind it here so dragging/resizing the restored
    // window keeps the view filling the window.
    this.bindResizeHandler(workspaceID, windowName, browserWindow, view);
    const contentSize = browserWindow.getContentSize();
    view.setBounds(await getViewBounds(contentSize as [number, number], { windowName }));
    view.webContents.focus();
    browserWindow.setTitle(view.webContents.getTitle());
    logger.info('[test-id-VIEW_SHOWN]', { workspaceID, windowName });
  }

  public async hideView(workspaceID: string, windowName: WindowNames): Promise<void> {
    const view = this.getView(workspaceID, windowName);
    const browserWindow = this.windowService.get(windowName);
    if (view === undefined || browserWindow === undefined) return;
    const key = `${workspaceID}-${windowName}`;
    this.activelyShownViews.delete(key);
    view.webContents.stopFindInPage('clearSelection');
    view.webContents.send(WindowChannel.closeFindInPage);
    this.moveOffscreen(view, browserWindow);
  }

  public async setViewBounds(
    workspaceID: string,
    windowName: WindowNames,
    bounds?: { x: number; y: number; width: number; height: number },
  ): Promise<void> {
    const key = `${workspaceID}-${windowName}`;
    const view = this.getView(workspaceID, windowName);
    const browserWindow = this.windowService.get(windowName);
    if (view === undefined || browserWindow === undefined) {
      logger.warn('setViewBounds: view or window not found', { workspaceID, windowName });
      return;
    }
    if (bounds) {
      this.customBoundsMap.set(key, bounds);
      try {
        browserWindow.contentView.addChildView(view);
      } catch (error: unknown) {
        // addChildView is idempotent from the caller's perspective; Electron
        // throws when the view is already attached, so retain the diagnostic.
        logger.debug('setViewBounds: view already attached', { workspaceID, windowName, error });
      }
      view.setBounds(bounds);
    } else {
      const previousCustomBounds = this.customBoundsMap.get(key);
      this.customBoundsMap.delete(key);
      // Only move offscreen if the view is still at the previous custom bounds.
      // This prevents a late-arriving WikiEmbedTabContent cleanup from hiding
      // a view that showView() has already placed at full-window bounds.
      if (previousCustomBounds !== undefined) {
        const currentBounds = view.getBounds();
        if (
          currentBounds.x === previousCustomBounds.x &&
          currentBounds.y === previousCustomBounds.y &&
          currentBounds.width === previousCustomBounds.width &&
          currentBounds.height === previousCustomBounds.height
        ) {
          this.moveOffscreen(view, browserWindow);
        }
      } else if (!this.activelyShownViews.has(key)) {
        this.moveOffscreen(view, browserWindow);
      }
    }
  }

  /**
   * Adjust the bounds of a view that is already visible (e.g. after resize, fullscreen toggle
   * or sidebar toggle).  This is bounds-only: it does NOT remove/re-add the view to the
   * compositor.  The force-repaint / re-attach path lives exclusively in `showView()`, which
   * is called whenever a view transitions from offscreen → onscreen.
   */
  public async realignView(workspaceID: string, windowName: WindowNames): Promise<void> {
    const view = this.getView(workspaceID, windowName);
    const browserWindow = this.windowService.get(windowName);
    if (view?.webContents === undefined || browserWindow === undefined) return;
    const key = `${workspaceID}-${windowName}`;
    if (this.customBoundsMap.has(key)) {
      // Custom bounds set — don't override
      view.setBounds(this.customBoundsMap.get(key)!);
      return;
    }
    let contentSize = browserWindow.getContentSize();
    // Window is minimized on Windows — getContentSize() returns [0,0]. Use fallback
    // dimensions so the view doesn't keep stale or zero-sized bounds.
    if (contentSize[0] === 0 && contentSize[1] === 0) {
      const defaults = windowDimension[windowName];
      contentSize = [defaults?.width ?? 800, defaults?.height ?? 600];
    }
    view.setBounds(await getViewBounds(contentSize as [number, number], { windowName }));
  }

  // ── Destruction ───────────────────────────────────────────

  public hideAllViewsOfWorkspace(workspaceID: string): void {
    const windowViews = this.views.get(workspaceID);
    if (windowViews === undefined) return;
    for (const [windowName] of windowViews) {
      // Fire-and-forget hide (offscreen bounds)
      void this.hideView(workspaceID, windowName);
    }
  }

  public destroyAllViewsOfWorkspace(workspaceID: string): void {
    const windowViews = this.views.get(workspaceID);
    if (windowViews === undefined) return;
    for (const [windowName, view] of windowViews) {
      const key = `${workspaceID}-${windowName}`;
      // Unbind resize listener
      this.resizeCleanups.get(key)?.();
      this.resizeCleanups.delete(key);
      this.customBoundsMap.delete(key);
      this.activelyShownViews.delete(key);
      // Remove from window tree
      const browserWindow = this.windowService.get(windowName);
      if (browserWindow && !browserWindow.isDestroyed()) {
        try {
          browserWindow.contentView.removeChildView(view);
        } catch (error: unknown) {
          // The view may already have been detached by Electron during window
          // teardown. Destruction remains best-effort, with a trace for races.
          logger.debug('destroyAllViewsOfWorkspace: removeChildView skipped', { workspaceID, windowName, error });
        }
      }
      // Destroy webContents
      try {
        if (!view.webContents.isDestroyed()) view.webContents.close();
      } catch (error) {
        logger.warn('Failed to close webContents during destroy', { workspaceID, windowName, error });
      }
    }
    this.views.delete(workspaceID);
  }

  // ── Convenience / Query ───────────────────────────────────

  public async getViewCurrentUrl(workspaceID: string, windowName: WindowNames): Promise<string | undefined> {
    return this.getView(workspaceID, windowName)?.webContents.getURL();
  }

  public async canGoBackInView(workspaceID: string, windowName: WindowNames): Promise<boolean> {
    return this.getView(workspaceID, windowName)?.webContents.navigationHistory.canGoBack() ?? false;
  }

  public async canGoForwardInView(workspaceID: string, windowName: WindowNames): Promise<boolean> {
    return this.getView(workspaceID, windowName)?.webContents.navigationHistory.canGoForward() ?? false;
  }

  public async goBackInView(workspaceID: string, windowName: WindowNames): Promise<void> {
    this.getView(workspaceID, windowName)?.webContents.navigationHistory.goBack();
  }

  public async goForwardInView(workspaceID: string, windowName: WindowNames): Promise<void> {
    this.getView(workspaceID, windowName)?.webContents.navigationHistory.goForward();
  }

  public async getViewsInfo(): Promise<import('./interface').IViewInfo[]> {
    const results = [];
    for (const [workspaceID, windowViews] of this.views.entries()) {
      const workspace = await this.workspaceService.get(workspaceID);
      const workspaceName = workspace?.name ?? workspaceID;
      for (const [windowName, view] of windowViews.entries()) {
        const destroyed = view.webContents.isDestroyed();
        const bounds = view.getBounds();
        const url = destroyed ? '' : view.webContents.getURL();
        const pid = destroyed ? -1 : view.webContents.getOSProcessId();
        results.push({ workspaceID, workspaceName, windowName, bounds, url, isDestroyed: destroyed, pid });
      }
    }
    return results;
  }

  public openDevToolsForView(workspaceID: string, windowName: WindowNames): void {
    const view = this.getView(workspaceID, windowName);
    if (view !== undefined && !view.webContents.isDestroyed()) {
      view.webContents.openDevTools();
    }
  }

  public setViewsAudioPref = (shouldMuteAudio?: boolean): void => {
    if (shouldMuteAudio !== undefined) this.shouldMuteAudio = shouldMuteAudio;
    this.forEachView(async (view, id) => {
      const workspace = await this.workspaceService.get(id);
      if (view && workspace) {
        view.webContents.audioMuted = (isWikiWorkspace(workspace) ? workspace.disableAudio : false) || this.shouldMuteAudio;
      }
    });
  };

  public setViewsNotificationsPref = (shouldPauseNotifications?: boolean): void => {
    if (shouldPauseNotifications !== undefined) this.shouldPauseNotifications = shouldPauseNotifications;
  };
}
