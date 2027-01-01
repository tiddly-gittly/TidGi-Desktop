import { flushCompileCache } from './helpers/installV8Cache';
import 'source-map-support/register';
import 'reflect-metadata';
import './helpers/singleInstance';
import './services/database/configSetting';
import { app, ipcMain, powerMonitor, protocol } from 'electron';
import inspector from 'node:inspector';
import { initJsonRepairLogger, initTidgiConfigLogger } from './services/database/configSetting';

import { MainChannel } from '@/constants/channels';
import { isDevelopmentOrTest, isTest } from '@/constants/environment';
import { TIDGI_PROTOCOL_SCHEME, WIKI_RPC_SCHEME } from '@/constants/protocol';
import { initializeAgentServicesSafely } from '@services/bootstrap/agentRuntime';
import { initializePreferenceReactions, initializeThemeReactions } from '@services/bootstrap/preferenceReactions';
import { initializeWorkspaceStartupServices } from '@services/bootstrap/workspaceStartup';
import { container } from '@services/container';
import { setupUnhandled } from '@services/libs/electronUnhandledBridge';
import { initRendererI18NHandler } from '@services/libs/i18n';
import { destroyLogger, logger } from '@services/libs/log';
import { stopMacFolderAccessChecks } from '@services/libs/macFolderAccess';
import { stopMcpServer } from '@services/mcpServer';
import { buildLanguageMenu } from '@services/menu/buildLanguageMenu';
import { createApplicationActivationHandler } from './applicationActivation';
import { finishQuitTasks, installApplicationQuitLifecycle } from './applicationQuitLifecycle';

// Initialize loggers for modules that can't directly import logger (to avoid electron in worker bundles)
initJsonRepairLogger(logger);
initTidgiConfigLogger(logger);

import { bindServiceAndProxy } from '@services/libs/bindServiceAndProxy';
import serviceIdentifier from '@services/serviceIdentifier';
import { WindowNames } from '@services/windows/WindowProperties';

import type { IAgentInstanceLifecycle, IAgentInstanceService } from '@services/agentInstance/interface';
import type { IAnalyticsService } from '@services/analytics/interface';
import type { IAuthenticationService } from '@services/auth/interface';
import type { IContextService } from '@services/context/interface';
import type { IDatabaseService } from '@services/database/interface';
import type { IDeepLinkService } from '@services/deepLink/interface';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import type { IGitService } from '@services/git/interface';
import { initializeObservables } from '@services/libs/initializeObservables';
import type { IMainMenuService } from '@services/menu/interface';

import type { INativeService } from '@services/native/interface';
import { reportErrorToGithubWithTemplates } from '@services/native/reportError';
import type { IThemeService } from '@services/theme/interface';
import type { IUpdaterService } from '@services/updater/interface';
import type { IViewService } from '@services/view/interface';
import type { IWikiService } from '@services/wiki/interface';
import type { IWikiEmbeddingService } from '@services/wikiEmbedding/interface';
import type { IWikiGitWorkspaceService } from '@services/wikiGitWorkspace/interface';
import EventEmitter from 'events';
import { initDevelopmentExtension } from './debug';
import { isLinux } from './helpers/system';
import type { IPreferenceService } from './services/preferences/interface';
import type { IWindowService } from './services/windows/interface';
import type { IWorkspaceService } from './services/workspaces/interface';
import type { IWorkspaceViewService } from './services/workspacesView/interface';

logger.info('App booting', { pid: process.pid });
// Label the Node.js main process so it stands out in the OS process list
// On macOS, changing the native application process title can prevent bundle-ID
// AppleEvents (including a normal Quit command) from reaching Electron.
if (process.platform !== 'darwin') process.title = 'TidGi [Node-Main]';
if (process.env.DEBUG_MAIN === 'true') {
  inspector.open();
  inspector.waitForDebugger();
  // eslint-disable-next-line no-debugger
  debugger;
}

// fix (node:9024) MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 destroyed listeners added to [WebContents]. Use emitter.setMaxListeners() to increase limit (node:9024) MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 devtools-reload-page listeners added to [WebContents]. Use emitter.setMaxListeners() to increase limit
EventEmitter.defaultMaxListeners = 150;
app.commandLine.appendSwitch('unsafely-disable-devtools-self-xss-warnings');
// Development and test renderers use HTTP. Keep their CSP bypass out of production.
protocol.registerSchemesAsPrivileged([
  { scheme: WIKI_RPC_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  ...(isDevelopmentOrTest
    ? [
      { scheme: 'http', privileges: { standard: true, bypassCSP: true, allowServiceWorkers: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
      { scheme: 'https', privileges: { standard: true, bypassCSP: true, allowServiceWorkers: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
    ]
    : []),
  { scheme: TIDGI_PROTOCOL_SCHEME, privileges: { standard: true, bypassCSP: true, allowServiceWorkers: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  { scheme: 'open', privileges: { bypassCSP: true, allowServiceWorkers: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  { scheme: 'file', privileges: { bypassCSP: true, allowServiceWorkers: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  { scheme: 'mailto', privileges: { standard: true } },
]);
bindServiceAndProxy();

// Get services - DO NOT use them until commonInit() is called
const analyticsService = container.get<IAnalyticsService>(serviceIdentifier.Analytics);
const agentInstanceService = container.get<IAgentInstanceService & IAgentInstanceLifecycle>(serviceIdentifier.AgentInstance);
const contextService = container.get<IContextService>(serviceIdentifier.Context);
const databaseService = container.get<IDatabaseService>(serviceIdentifier.Database);
const preferenceService = container.get<IPreferenceService>(serviceIdentifier.Preference);
const updaterService = container.get<IUpdaterService>(serviceIdentifier.Updater);
const wikiGitWorkspaceService = container.get<IWikiGitWorkspaceService>(serviceIdentifier.WikiGitWorkspace);
const wikiService = container.get<IWikiService>(serviceIdentifier.Wiki);
const wikiEmbeddingService = container.get<IWikiEmbeddingService>(serviceIdentifier.WikiEmbedding);
const windowService = container.get<IWindowService>(serviceIdentifier.Window);
const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
const workspaceViewService = container.get<IWorkspaceViewService>(serviceIdentifier.WorkspaceView);
const deepLinkService = container.get<IDeepLinkService>(serviceIdentifier.DeepLink);
const deviceNetworkService = container.get<IDeviceNetworkService>(serviceIdentifier.DeviceNetwork);
const authService = container.get<IAuthenticationService>(serviceIdentifier.Authentication);
const externalAPIService = container.get<IExternalAPIService>(serviceIdentifier.ExternalAPI);
const gitService = container.get<IGitService>(serviceIdentifier.Git);
const menuService = container.get<IMainMenuService>(serviceIdentifier.MenuService);
const themeService = container.get<IThemeService>(serviceIdentifier.ThemeService);
const viewService = container.get<IViewService>(serviceIdentifier.View);
const nativeService = container.get<INativeService>(serviceIdentifier.NativeService);
const applicationStartupAbortController = new AbortController();

class ApplicationStartupCancelledError extends Error {}

const assertApplicationStartupActive = (): void => {
  if (applicationStartupAbortController.signal.aborted) throw new ApplicationStartupCancelledError('Application startup cancelled because the app is quitting');
};

const runBeforeQuitCleanup = async (): Promise<void> => {
  logger.info('App before-quit - starting cleanup');
  try {
    // MCP server may not be loaded if MCP is not configured
    try {
      await stopMcpServer();
    } catch (error: unknown) {
      // MCP is optional during shutdown, but a rejected close still needs to
      // remain observable before the logger is destroyed below.
      logger.warn('MCP server cleanup failed during before-quit', { error });
    }
    // Stop all wiki workers FIRST - must be sequential
    // Wiki workers might be using SQLite databases
    await wikiService.stopAllWiki();
    logger.info('App before-quit - all wiki workers stopped');
    await gitService.stopAllWorkers();
    logger.info('App before-quit - all git workers stopped');
    try {
      await agentInstanceService.dispose();
      logger.info('App before-quit - agent runtime registries disposed');
    } catch (error) {
      logger.error('Agent runtime cleanup failed during before-quit', { error });
    }
    await finishQuitTasks({
      closeDatabases: () => databaseService.closeAllDatabases(),
      saveSettings: () => databaseService.immediatelyStoreSettingsToFile(),
      destroyMiniWindowAndTray: () => windowService.closeTidgiMiniWindow(true),
      clearWindowReferences: () => windowService.clearWindowsReference(),
    }, logger);
    logger.info('App before-quit - cleanup settled, flushing logs');
  } catch (error) {
    logger.error('Error during before-quit cleanup', { error });
  } finally {
    // Always destroy logger and flush at the end
    await destroyLogger();
    flushCompileCache();
  }
};

// Install the lifecycle interception before app readiness starts any asynchronous
// initialization. This is also the path used by a macOS bundle-ID Quit AppleEvent.
installApplicationQuitLifecycle({
  abortStartup: () => {
    applicationStartupAbortController.abort(new ApplicationStartupCancelledError('Application startup cancelled because the app is quitting'));
    workspaceService.cancelPortableConfigHydration();
    workspaceViewService.cancelWorkspaceStartup();
    stopMacFolderAccessChecks();
    logger.info('App before-quit - pending workspace startup cancelled');
  },
  app,
  stopNetwork: async () => {
    await deviceNetworkService.stop();
    logger.info('App before-quit - device network stopped');
  },
  cleanup: runBeforeQuitCleanup,
  logger,
});

const applicationActivation = createApplicationActivationHandler({
  logger,
  openMainWindow: async () => {
    if (applicationStartupAbortController.signal.aborted) return;
    await windowService.open(WindowNames.main);
  },
});

app.on('second-instance', () => {
  // see also src/helpers/singleInstance.ts
  // Someone tried to run a second instance, for example, when `runOnBackground` is true, we should focus our window.
  void applicationActivation.requestMainWindow();
});
app.on('activate', () => {
  void applicationActivation.requestMainWindow();
});

const commonInit = async (): Promise<void> => {
  await app.whenReady();
  assertApplicationStartupActive();
  await initDevelopmentExtension();
  assertApplicationStartupActive();

  // Initialize context service - loads language maps after app is ready. This ensures LOCALIZATION_FOLDER path is correct (process.resourcesPath is stable)
  await contextService.initialize();
  assertApplicationStartupActive();
  // Initialize database - all other services depend on it
  await databaseService.initializeForApp();
  assertApplicationStartupActive();
  // Initialize i18n early so error messages can be translated
  await initRendererI18NHandler();
  assertApplicationStartupActive();

  // Service instances are constructed while this module is imported, before
  // Electron is necessarily ready. Register every menu contribution explicitly
  // here so no constructor timer can touch Electron APIs or database-backed
  // menu state during a slow launch.
  await Promise.all([
    workspaceService.initializeMenu(),
    workspaceViewService.initializeMenu(),
    windowService.initializeMenu(),
  ]);
  assertApplicationStartupActive();
  // Build the menu only after all startup contributions are registered, so
  // deferred checked/enabled/visible callbacks cannot read settings or
  // workspaces during startup initialization.
  try {
    await menuService.initializeForApp();
  } catch (error) {
    // A broken application-menu item must not prevent the main window from
    // opening. MenuService isolates deferred providers, while this boundary
    // also protects startup from Electron template construction failures.
    logger.error('Application menu initialization failed; continuing startup', { error });
  }

  initializePreferenceReactions();
  initializeThemeReactions();
  authService.setOAuthWindowContextMenuInitializer((webContents) => menuService.initContextMenuForWindowWebContents(webContents));

  // Apply preferences that need to be set early
  const useHardwareAcceleration = await preferenceService.get('useHardwareAcceleration');
  if (!useHardwareAcceleration) {
    app.disableHardwareAcceleration();
  }

  const ignoreCertificateErrors = await preferenceService.get('ignoreCertificateErrors');
  if (ignoreCertificateErrors) {
    // https://www.electronjs.org/docs/api/command-line-switches
    app.commandLine.appendSwitch('ignore-certificate-errors');
  }

  // Initialize agent-related services after database is ready
  await initializeAgentServicesSafely();
  await Promise.all([
    wikiEmbeddingService.initialize(),
    externalAPIService.initialize(),
  ]);
  assertApplicationStartupActive();

  // if user want a tidgi mini window, we create a new window for that
  // handle workspace name + tiddler name in uri https://www.electronjs.org/docs/latest/tutorial/launch-app-from-url-in-another-app
  // Use different protocol for test mode to avoid conflicts with production
  deepLinkService.initializeDeepLink(TIDGI_PROTOCOL_SCHEME);

  await windowService.open(WindowNames.main);
  assertApplicationStartupActive();

  // Initialize services that depend on windows being created
  await Promise.all([
    gitService.initialize(),
    themeService.initialize(),
    viewService.initialize(),
    nativeService.initialize(),
  ]);
  assertApplicationStartupActive();

  initializeObservables();
  await initializeWorkspaceStartupServices({
    assertStartupActive: assertApplicationStartupActive,
    deviceNetworkService,
    preferenceService,
  });
  assertApplicationStartupActive();

  // Auto-create default wiki workspace if none exists. Create wiki workspace first, so it is on first one
  await wikiGitWorkspaceService.initialize();
  // Create default page workspaces before initializing all workspace views
  await workspaceService.initializeDefaultPageWorkspaces();
  assertApplicationStartupActive();

  // Sparse settings entries need their portable names and sub-wiki links before
  // workers snapshot the hierarchy. The main window, MCP and device network are
  // already usable; config reads are asynchronous, serial and timeout-bounded.
  await workspaceService.startPortableConfigHydration();
  assertApplicationStartupActive();

  // Initialize tidgi mini window if enabled (must be done BEFORE initializeAllWorkspaceView)
  // This only creates the window, views will be created by initializeAllWorkspaceView
  await windowService.initializeTidgiMiniWindow();
  assertApplicationStartupActive();

  // The availability services are already started, so this isolated batch can
  // take time on an offline wiki without delaying MCP or device networking.
  // It also creates views for the TidGi mini window via addViewForAllBrowserViews.
  await workspaceViewService.initializeAllWorkspaceView();
  assertApplicationStartupActive();
  logger.info('[test-id-ALL_WORKSPACE_VIEW_INITIALIZED] All workspace views initialized');

  // Process any pending deep link after workspaces are initialized
  await deepLinkService.processPendingDeepLink();

  ipcMain.emit('request-update-pause-notifications-info');
  // Fix webview is not resized automatically
  // when window is maximized on Linux
  // https://github.com/atomery/webcatalog/issues/561
  // run it here not in mainWindow.createAsync()
  // because if the `mainWindow` is maximized or minimized
  // before the workspaces's WebContentsView fully loaded
  // error will occur
  // see https://github.com/atomery/webcatalog/issues/637
  if (isLinux) {
    const mainWindow = windowService.get(WindowNames.main);
    if (mainWindow !== undefined) {
      const handleMaximize = (): void => {
        // getContentSize is not updated immediately
        // try once after 0.2s (for fast computer), another one after 1s (to be sure)
        setTimeout(() => {
          void workspaceViewService.realignActiveWorkspace();
        }, 200);
        setTimeout(() => {
          void workspaceViewService.realignActiveWorkspace();
        }, 1000);
      };
      mainWindow.on('maximize', handleMaximize);
      mainWindow.on('unmaximize', handleMaximize);
    }
  }
  // trigger whenTrulyReady
  ipcMain.emit(MainChannel.commonInitFinished);

  // Track app launch event
  void analyticsService.trackAppLaunch();
};

/**
 * When loading wiki with https, we need to allow insecure https
 * // TODO: ask user upload certificate to be used by browser view
 * @url https://stackoverflow.com/questions/44658269/electron-how-to-allow-insecure-https
 */
app.on('certificate-error', (event, _webContents, _url, _error, _certificate, callback) => {
  // Prevent having error
  event.preventDefault();
  // and continue
  callback(true);
});
app.on('ready', async () => {
  powerMonitor.on('shutdown', () => {
    app.quit();
  });
  try {
    await commonInit();
    applicationActivation.markInitializationReady();
    assertApplicationStartupActive();
    // buildLanguageMenu needs menuService which is initialized in commonInit
    await buildLanguageMenu();
    if (await preferenceService.get('syncBeforeShutdown')) {
      wikiGitWorkspaceService.registerSyncBeforeShutdown();
    }
    await updaterService.checkForUpdates();
  } catch (error) {
    applicationActivation.markInitializationFailed();
    if (error instanceof ApplicationStartupCancelledError || applicationStartupAbortController.signal.aborted) {
      logger.info('Application startup stopped because quit was requested');
      return;
    }
    const error_ = error as Error;
    logger.error('Error during app ready handler', { function: "app.on('ready')", error: error_ });
    analyticsService.trackError(error_, 'app_ready');
  }
});
app.on(MainChannel.windowAllClosed, async () => {
  // prevent quit on MacOS. But also quit if we are in test.
  if (isTest || !(await preferenceService.get('runOnBackground'))) {
    app.quit();
  }
});
void (async () => {
  const unhandledLogger = (error: Error) => {
    logger.error('unhandled', { error });
    analyticsService.trackError(error, 'unhandled');
  };
  await setupUnhandled({
    showDialog: !isDevelopmentOrTest,
    logger: unhandledLogger,
    reportButton: (error: Error) => {
      reportErrorToGithubWithTemplates(error);
    },
  });
})().catch((error: unknown) => {
  logger.error('Failed to initialize global error handler', { error });
});
