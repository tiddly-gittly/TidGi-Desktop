import { findAvailablePort } from '@services/libs/port';
import { format } from 'date-fns';
import { app, dialog, session, shell, type UtilityProcess } from 'electron';
import { createWorkerMethodProxy, terminateWorker } from 'electron-ipc-cat/host';
import { attachUtilityProcess } from 'electron-ipc-cat/server';
import { backOff } from 'exponential-backoff';
import { copy, exists, mkdir, mkdirs, pathExists, readdir, readFile } from 'fs-extra';
import { inject, injectable } from 'inversify';
import { randomUUID } from 'node:crypto';
import path from 'path';
import { Observable } from 'rxjs';
import { AlreadyExistError, CopyWikiTemplateError, HTMLCanNotLoadError, WikiRuntimeError } from './error';
import WikiWorkerFactory from './wikiWorker/index?utilityProcess';

import { container } from '@services/container';

import { WikiChannel } from '@/constants/channels';
import { getTiddlyWikiBootPath, NSFW_BINARY_PATH, TIDDLERS_PATH, TIDDLYWIKI_BUILT_IN_PLUGINS_PATH, TIDDLYWIKI_TEMPLATE_FOLDER_PATH } from '@/constants/paths';
import { WIKI_SAVE_TIMEOUT_MS, WORKER_AVAILABILITY_TIMEOUT_MS } from '@/constants/wiki';
import type { IAuthenticationService } from '@services/auth/interface';
import type { IGitService, IGitUserInfos } from '@services/git/interface';
import type { IHtmlWikiService } from '@services/htmlWiki/interface';
import { i18n } from '@services/libs/i18n';
import { logger } from '@services/libs/log';
import { createUtilityProcessWorkerPeer } from '@services/libs/utilityProcessWorkerPeer';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IViewService } from '@services/view/interface';
import type { IWindowService } from '@services/windows/interface';
import { WindowNames } from '@services/windows/WindowProperties';
import type { IWikiWorkspace, IWorkspace, IWorkspaceService } from '@services/workspaces/interface';
import { isWikiWorkspace } from '@services/workspaces/interface';
import { isHtmlWikiWorkspace } from '@services/workspaces/workspacePaths';
import type { IWorkspaceViewService } from '@services/workspacesView/interface';
import type { IWikiService, IWorkerInfo } from './interface';
import { WikiControlActions } from './interface';
import type { ITiddlerRoutingInfo } from './plugin/watchFileSystemAdaptor/tiddlerRoutingInfo';
import type { IStartNodeJSWikiConfigs, WikiWorker } from './wikiWorker';
import type { IpcServerRouteMethods, IpcServerRouteNames, ITidGiChangedTiddlers, IWikiServerRouteResponse } from './wikiWorker/ipcServerRoutes';
import { createWikiWorkerLifecycleMessage, releaseWorkerServicesAfterSubscriberReady, WikiWorkerLifecycleTracker } from './workerLifecycle';

import { LOG_FOLDER } from '@/constants/appPaths';
import { isDevelopmentOrTest } from '@/constants/environment';
import { isHtmlWiki } from '@/constants/fileNames';
import { defaultServerIP } from '@/constants/urls';
import type { IDatabaseService } from '@services/database/interface';
import type { IPreferenceService } from '@services/preferences/interface';
import { createNetworkProxyEnvironment } from '@services/preferences/networkProxy';
import { applyNetworkProxyToSession } from '@services/preferences/networkProxyElectron';
import type { ISyncService } from '@services/sync/interface';
import type { IThemeService } from '@services/theme/interface';
import { serializeError } from 'serialize-error';
import { wikiWorkerStartedEventName } from './constants';
import { withWikiDeadline } from './requestDeadline';
import type { IWorkerWikiOperations } from './wikiOperations/executor/wikiOperationInServer';
import { getSendWikiOperationsToBrowser } from './wikiOperations/sender/sendWikiOperationsToBrowser';
import type { ISendWikiOperationsToBrowser } from './wikiOperations/sender/sendWikiOperationsToBrowser';

type WikiOperationFunction = (...arguments_: never[]) => unknown;

// The renderer supplies route names at runtime. Never expose the entire worker proxy.
const rendererRoutes = {
  getSaveStatus: true,
  deleteTiddler: true,
  getFavicon: true,
  getIndex: true,
  getStatus: true,
  getTiddler: true,
  getTiddlerHtml: true,
  getTiddlersJSON: true,
  putTiddler: true,
  getFile: true,
} satisfies Record<IpcServerRouteNames, true>;

/**
 * Invoke a dynamically selected wiki operation without weakening the
 * operation map's argument and return types. The generic helper keeps the
 * tuple intact; the runtime handler checks in each caller remain the source
 * of truth for malformed operation names received over IPC.
 */
function invokeWikiOperation<Operation extends WikiOperationFunction>(
  operation: Operation,
  arguments_: Parameters<Operation>,
): ReturnType<Operation> {
  // Reflect.apply is the only runtime operation that can invoke a function
  // selected from a heterogeneous, validated operation map. Its generic
  // return is tied to the same Operation type used for Parameters above.
  return Reflect.apply(operation, undefined, arguments_) as ReturnType<Operation>;
}

/**
 * Utility processes can boot a wiki-local TiddlyWiki installation. Keep the
 * native nsfw dependency explicit so the bundled filesystem plugin never asks
 * that installation to resolve `nsfw/build/Release/nsfw.node`.
 */
function createWikiWorkerEnvironment(proxyPreferences: Parameters<typeof createNetworkProxyEnvironment>[0]): Record<string, string> {
  if (!NSFW_BINARY_PATH || !path.isAbsolute(NSFW_BINARY_PATH)) {
    throw new Error('NSFW_BINARY_PATH must be an absolute path to nsfw.node');
  }
  return {
    ...createNetworkProxyEnvironment(proxyPreferences, 'wikiBackend'),
    TIDGI_NSFW_BINARY_PATH: NSFW_BINARY_PATH,
  };
}

@injectable()
export class Wiki implements IWikiService {
  constructor(
    @inject(serviceIdentifier.Preference) private readonly preferenceService: IPreferenceService,
    @inject(serviceIdentifier.Authentication) private readonly authService: IAuthenticationService,
    @inject(serviceIdentifier.Database) private readonly databaseService: IDatabaseService,
    @inject(serviceIdentifier.ThemeService) private readonly themeService: IThemeService,
  ) {
  }

  // handlers
  public async copyWikiTemplate(newFolderPath: string, folderName: string): Promise<void> {
    logger.info('starting', {
      newFolderPath,
      folderName,
      function: 'copyWikiTemplate',
    });
    try {
      await this.createWiki(newFolderPath, folderName);
      const entries = await readdir(path.join(newFolderPath, folderName));
      logger.debug('completed', {
        newFolderPath,
        folderName,
        function: 'copyWikiTemplate',
        entries,
      });
    } catch (error) {
      logger.error('failed', {
        error,
        newFolderPath,
        folderName,
        function: 'copyWikiTemplate',
      });
      throw new CopyWikiTemplateError(`${(error as Error).message}, (${newFolderPath}, ${folderName})`);
    }
  }

  // key is same to workspace id, so we can get this worker by workspace id
  private wikiWorkers: Partial<
    Record<string, {
      booted: boolean;
      detachWorker: () => void;
      nativeWorker: UtilityProcess;
      proxy: WikiWorker;
      rejectStartWiki?: (error: Error) => void;
    }>
  > = {};
  private readonly routeLifetimes = new WeakMap<WikiWorker, AbortController>();

  private getRouteLifetime(worker: WikiWorker): AbortController {
    let lifetime = this.routeLifetimes.get(worker);
    if (!lifetime) {
      lifetime = new AbortController();
      this.routeLifetimes.set(worker, lifetime);
    }
    return lifetime;
  }

  // Tracks in-flight startWiki promises so restartWiki can wait for an ongoing
  // startWiki to settle before calling stopWiki, avoiding a race where stopWiki
  // terminates a worker that is still booting.
  private startWikiPromises: Partial<Record<string, Promise<void>>> = {};
  private readonly workerShutdown = new AbortController();

  private get stoppingAllWiki(): boolean {
    return this.workerShutdown.signal.aborted;
  }

  public getWorker(id: string): WikiWorker | undefined {
    return this.wikiWorkers[id]?.proxy;
  }

  public async getWorkersInfo(): Promise<IWorkerInfo[]> {
    const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
    const workspaces = await workspaceService.getWorkspacesAsList();
    // Build a PID → CPU% map from Electron's app metrics (covers utility processes)
    const metricsMap = new Map<number, Electron.ProcessMetric>();
    for (const metric of app.getAppMetrics()) {
      metricsMap.set(metric.pid, metric);
    }
    return Promise.all(
      workspaces
        .filter((w): w is IWikiWorkspace => isWikiWorkspace(w) && !w.isSubWiki)
        .map(async (workspace) => {
          const workerEntry = this.wikiWorkers[workspace.id];
          const workerProxy = workerEntry?.proxy;
          let rss_MB: number | null = null;
          let heapUsed_MB: number | null = null;
          let heapTotal_MB: number | null = null;
          const pid = workerEntry?.nativeWorker.pid ?? null;
          if (workerProxy !== undefined) {
            try {
              const mem = await workerProxy.getMemoryUsage();
              rss_MB = mem.rss_MB;
              heapUsed_MB = mem.heapUsed_MB;
              heapTotal_MB = mem.heapTotal_MB;
            } catch (error: unknown) {
              // Worker may be busy or not yet ready while metrics are sampled.
              logger.debug('Unable to read Wiki worker memory usage', { workspaceID: workspace.id, error });
            }
          }
          let cpu_percent: number | null = null;
          if (pid !== null) {
            const metric = metricsMap.get(pid);
            cpu_percent = metric ? Math.round(metric.cpu.percentCPUUsage * 100) / 100 : null;
          }
          return {
            workspaceID: workspace.id,
            workspaceName: workspace.name,
            port: workspace.port,
            isRunning: workerEntry !== undefined,
            pid,
            cpu_percent,
            rss_MB,
            heapUsed_MB,
            heapTotal_MB,
          };
        }),
    );
  }

  private getNativeWorker(id: string): UtilityProcess | undefined {
    return this.wikiWorkers[id]?.nativeWorker;
  }

  private readonly wikiWorkerStartedEventTarget = new EventTarget();

  public async startWiki(workspaceID: string, userName: string): Promise<void> {
    const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);

    if (this.stoppingAllWiki) {
      throw new Error(`Wiki ${workspaceID} startup cancelled because the application is shutting down`);
    }

    if (workspaceID === undefined) {
      logger.error('Try to start wiki, but workspace ID not provided', { workspaceID });
      return;
    }
    const previousWorker = this.getWorker(workspaceID);
    if (previousWorker !== undefined) {
      logger.warn(`Wiki worker for ${workspaceID} already running — skipping duplicate startWiki call`);
      return;
    }

    // use Promise to handle worker callbacks
    const workspace = await workspaceService.get(workspaceID);
    if (workspace === undefined) {
      logger.error('Try to start wiki, but workspace not found', { workspace, workspaceID });
      return;
    }
    if (!isWikiWorkspace(workspace)) {
      logger.error('Try to start wiki, but workspace is not a wiki workspace', { workspace, workspaceID });
      return;
    }
    if (isHtmlWikiWorkspace(workspace)) {
      logger.debug('skip startWiki for HTML wiki workspace', { workspaceID });
      return;
    }
    await workspaceService.ensureWikiFolderAccess(workspace, this.workerShutdown.signal);
    if (this.stoppingAllWiki) {
      throw new Error(`Wiki ${workspaceID} startup cancelled because the application is shutting down`);
    }
    const { rootTiddler, readOnlyMode, tokenAuth, https, excludedPlugins, isSubWiki, wikiFolderLocation, name, enableHTTPAPI, authToken } = workspace;
    let { port } = workspace;
    logger.debug('startWiki: Got workspace from workspaceService', {
      workspaceID,
      name,
      port,
      enableHTTPAPI,
      wikiFolderLocation,
      hasAllRequiredFields: port !== undefined && name !== undefined,
    });
    if (isSubWiki) {
      logger.error('Try to start wiki, but workspace is sub wiki', { workspace, workspaceID });
      return;
    }

    // Check if port is available before starting wiki
    const availablePort = await findAvailablePort(port);
    if (availablePort === null) {
      logger.error('Could not find available port for wiki', { workspaceID, requestedPort: port });
      await workspaceService.updateMetaData(workspaceID, {
        isLoading: false,
        didFailLoadErrorMessage: `Could not find available port starting from ${port}`,
      });
      return;
    }

    // Update workspace settings if port changed
    if (availablePort !== port) {
      logger.info('Port conflict detected, using alternative port', {
        workspaceID,
        originalPort: port,
        newPort: availablePort,
      });

      const portChange = { port: availablePort };

      await workspaceService.update(workspaceID, portChange, true);

      // Update local variables with new port
      port = availablePort;
    }
    // wiki server is about to boot, but our webview is just start loading, wait for `view.webContents.on('did-stop-loading'` to set this to false
    await workspaceService.updateMetaData(workspaceID, { isLoading: true });
    if (tokenAuth && authToken) {
      logger.debug('getOneTimeAdminAuthTokenForWorkspaceSync', {
        tokenAuth,
        authToken,
        function: 'startWiki',
      });
    }
    const shouldUseDarkColors = await this.themeService.shouldUseDarkColors();

    // Get sub-wikis for this main wiki to load their tiddlers
    const configuredSubWikis = await workspaceService.getSubWorkspacesAsList(workspaceID);
    // The worker loads the main folder through its dedicated folder-storage
    // path. Keep this list to actual sub-wikis so the main root is never loaded
    // a second time as its own child.
    const subWikis = configuredSubWikis;

    const lifecycleGeneration = randomUUID();
    const workerData: IStartNodeJSWikiConfigs = {
      authToken,
      constants: { TIDDLY_WIKI_BOOT_PATH: getTiddlyWikiBootPath(wikiFolderLocation), TIDDLYWIKI_BUILT_IN_PLUGINS_PATH },
      enableHTTPAPI,
      excludedPlugins,
      homePath: wikiFolderLocation,
      https,
      isDev: isDevelopmentOrTest,
      lifecycleGeneration,
      openDebugger: process.env.DEBUG_WORKER === 'true',
      readOnlyMode,
      rootTiddler,
      shouldUseDarkColors,
      subWikis,
      tiddlyWikiHost: defaultServerIP,
      tiddlyWikiPort: port,
      tokenAuth,
      userName,
      workspace,
    };
    logger.debug('Worker configuration prepared', {
      workspaceID,
      port,
      userName,
      enableHTTPAPI,
      readOnlyMode,
      tokenAuth,
      wikiFolderLocation,
      workspaceName: workspace.name,
      function: 'Wiki.startWiki',
    });
    logger.debug('initializing wikiWorker for workspace', {
      workspaceID,
      function: 'Wiki.startWiki',
    });

    const proxyPreferences = this.preferenceService.getPreferences();
    const wikiBackendSession = session.fromPartition('persist:wiki-backend');
    await applyNetworkProxyToSession(wikiBackendSession, proxyPreferences, 'wikiBackend');

    if (this.stoppingAllWiki) {
      throw new Error(`Wiki ${workspaceID} startup cancelled because the application is shutting down`);
    }

    // Create utility process using Vite's ?utilityProcess import
    const wikiWorker = WikiWorkerFactory({
      stdio: 'pipe',
      serviceName: `wiki-worker-${workspaceID}`,
      env: createWikiWorkerEnvironment(proxyPreferences),
      session: wikiBackendSession,
      // tiddlywiki/dugite may load native modules; on macOS this needs unsigned library loading
      allowLoadingUnsignedLibraries: process.platform === 'darwin',
    });
    const lifecycleTracker = new WikiWorkerLifecycleTracker(workspaceID, lifecycleGeneration);
    // The boot promise can reject before the main flow reaches it (for example,
    // a worker crash while subscriber ACK is pending). Observe it immediately.
    void lifecycleTracker.booted.then(() => {
      const workerEntry = this.wikiWorkers[workspaceID];
      if (workerEntry?.nativeWorker === wikiWorker) workerEntry.booted = true;
    }).catch(() => undefined);
    wikiWorker.on('message', (message: unknown) => {
      if (lifecycleTracker.accept(message)) {
        logger.debug('Wiki worker lifecycle signal', {
          function: 'Wiki.startWiki',
          generation: lifecycleGeneration,
          workspaceID,
        });
      }
    });

    // Attach utility process to all registered services (from bindServiceAndProxy)
    const detachWorker = attachUtilityProcess(wikiWorker);
    let workerDetached = false;
    const detachWikiWorker = () => {
      if (workerDetached) return;
      workerDetached = true;
      try {
        detachWorker();
      } catch (error) {
        logger.error('Failed to detach wiki worker services', { error, workspaceID, function: 'startWiki' });
      }
    };

    // Publish the in-flight start only after the worker and its IPC attachment
    // exist. It may have no restartWiki consumer, so attach a rejection observer
    // immediately while preserving rejection for awaiters.
    let resolveStartWikiDeferred!: () => void;
    let rejectStartWikiDeferred!: (error: unknown) => void;
    const startWikiDeferred = new Promise<void>((resolve, reject) => {
      resolveStartWikiDeferred = resolve;
      rejectStartWikiDeferred = reject;
    });
    void startWikiDeferred.catch((error: unknown) => {
      logger.error('Wiki startup promise rejected', {
        error,
        function: 'startWiki',
        workspaceID,
      });
    });
    this.startWikiPromises[workspaceID] = startWikiDeferred;

    const worker = createWorkerMethodProxy<WikiWorker>(createUtilityProcessWorkerPeer(wikiWorker));

    logger.debug(`wikiWorker initialized`, { function: 'Wiki.startWiki' });
    this.wikiWorkers[workspaceID] = { booted: false, proxy: worker, nativeWorker: wikiWorker, detachWorker };
    this.wikiWorkerStartedEventTarget.dispatchEvent(new Event(wikiWorkerStartedEventName(workspaceID)));

    const loggerMeta = { worker: 'NodeJSWiki', homePath: wikiFolderLocation, workspaceID };
    const handleWorkerStartFailure = async (error: unknown): Promise<Error> => {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      this.getRouteLifetime(worker).abort(normalizedError);
      rejectStartWikiDeferred(normalizedError);
      if (this.wikiWorkers[workspaceID]?.nativeWorker === wikiWorker) {
        try {
          await this.terminateWikiWorkerBounded(wikiWorker, workspaceID, 3000);
        } catch (terminationError) {
          logger.error('Failed to terminate wiki worker after startup failure', {
            error: terminationError,
            workspaceID,
          });
        }
        delete this.wikiWorkers[workspaceID];
      }
      detachWikiWorker();
      await workspaceService.updateMetaData(workspaceID, {
        isLoading: false,
        didFailLoadErrorMessage: normalizedError.message,
      });
      return normalizedError;
    };

    const bootPromise = new Promise<void>((resolve, reject) => {
      // Add a safety timeout to prevent startWiki from hanging indefinitely.
      // The worker may boot TiddlyWiki successfully but the 'booted' message might
      // not arrive via the RPC Observable due to process communication issues.
      const startWikiTimeout = setTimeout(() => {
        logger.error('startWiki timed out waiting for booted message', {
          ...loggerMeta,
          function: 'startWiki.timeout',
        });
        reject(new Error(`startWiki timed out for workspace ${workspaceID} (worker may have booted but message was lost)`));
      }, 60_000);
      startWikiTimeout.unref();

      const originalResolve = resolve;
      const originalReject = reject;
      resolve = (...arguments_) => {
        clearTimeout(startWikiTimeout);
        originalResolve(...arguments_);
      };
      reject = (...arguments_) => {
        clearTimeout(startWikiTimeout);
        originalReject(...arguments_);
      };

      // Store reject so stopWiki can cancel the pending startWiki promise
      // when the worker is terminated before the 'booted' message arrives.
      if (this.wikiWorkers[workspaceID]) {
        this.wikiWorkers[workspaceID].rejectStartWiki = reject;
      }

      // UtilityProcess emits 'exit' on crash (not 'error' like worker_threads).
      // The exit handler below already rejects on non-zero exit codes.
      // Capture worker stderr to diagnose crashes
      if (wikiWorker.stderr) {
        wikiWorker.stderr.on('data', (data: Buffer | string) => {
          const message = typeof data === 'string' ? data : data.toString();
          logger.error('Worker stderr', { message: message.trim(), ...loggerMeta });
        });
      }
      // Capture worker stdout before intercept is set up
      if (wikiWorker.stdout) {
        wikiWorker.stdout.on('data', (data: Buffer | string) => {
          const message = typeof data === 'string' ? data : data.toString();
          logger.debug('Worker stdout', { message: message.trim(), ...loggerMeta });
        });
      }

      // Handle worker exit
      wikiWorker.on('exit', (code) => {
        this.getRouteLifetime(worker).abort(new Error(`Wiki worker exited for workspace ${workspaceID} (${code})`));
        const workerWasBooted = this.wikiWorkers[workspaceID]?.nativeWorker === wikiWorker && this.wikiWorkers[workspaceID]?.booted;
        if (this.wikiWorkers[workspaceID]?.nativeWorker === wikiWorker) {
          delete this.wikiWorkers[workspaceID];
        }
        detachWikiWorker();
        const warningMessage = `NodeJSWiki ${workspaceID} Worker stopped with code ${code}`;
        logger.info(warningMessage, loggerMeta);
        if (code !== 0 || !workerWasBooted) {
          const error = new Error(
            code === 0
              ? `Worker stopped before wiki boot completed`
              : `Worker stopped with exit code ${code}`,
          );
          lifecycleTracker.fail(error);
          reject(error);
        } else {
          resolve();
        }
      });

      // Handle worker messages (for logging)
      wikiWorker.on('message', (message: unknown) => {
        if (message && typeof message === 'object' && 'log' in message) {
          logger.info('Worker message', { data: message, ...loggerMeta });
        }
      });

      // subscribe to the Observable that startNodeJSWiki returns, handle messages send by our code
      logger.debug('startWiki calling startNodeJSWiki in the main process', { function: 'wikiWorker.startNodeJSWiki' });

      worker.startNodeJSWiki(workerData).subscribe({
        next: (message) => {
          if (message.type === 'control' && message.actions === WikiControlActions.booted) {
            lifecycleTracker.accept(createWikiWorkerLifecycleMessage('booted', lifecycleGeneration, workspaceID));
            const workerEntry = this.wikiWorkers[workspaceID];
            if (workerEntry?.nativeWorker === wikiWorker) workerEntry.booted = true;
            logger.info('resolved with control booted', {
              ...loggerMeta,
              message: message.message,
              workspaceID,
              function: 'startWiki',
            });
            resolve();
            // Resolve readiness before persisting diagnostic arguments.
            void workspaceService.update(workspaceID, { lastNodeJSArgv: message.argv }, true).catch((error: unknown) => {
              logger.warn('Failed to persist lastNodeJSArgv after wiki boot', { error, workspaceID });
            });
            return;
          }
          void (async () => {
            if (message.type === 'control') {
              await workspaceService.update(workspaceID, { lastNodeJSArgv: message.argv }, true);
              switch (message.actions) {
                case WikiControlActions.start: {
                  lifecycleTracker.accept(createWikiWorkerLifecycleMessage('subscriber-ready', lifecycleGeneration, workspaceID));
                  if (message.message !== undefined) {
                    logger.debug('WikiControlActions.start', { 'message.message': message.message, ...loggerMeta, workspaceID });
                  }
                  break;
                }
                case WikiControlActions.listening: {
                  // API server started, but we are using IPC to serve content now, so do nothing here.
                  if (message.message !== undefined) {
                    logger.info('WikiControlActions.listening ' + message.message, { ...loggerMeta, workspaceID });
                  }
                  break;
                }
                case WikiControlActions.error: {
                  const errorMessage = message.message ?? 'get WikiControlActions.error without message';
                  logger.error('rejected with control error', {
                    ...loggerMeta,
                    message,
                    errorMessage,
                    workspaceID,
                    function: 'startWiki',
                  });
                  await workspaceService.updateMetaData(workspaceID, { isLoading: false, didFailLoadErrorMessage: errorMessage });

                  // For plugin errors that occur after wiki boot, realign the view to hide it and show error message
                  const isPluginError = message.source === 'plugin-error';
                  if (isPluginError && workspace.active) {
                    const workspaceViewService = container.get<IWorkspaceViewService>(serviceIdentifier.WorkspaceView);
                    await workspaceViewService.realignActiveWorkspace(workspaceID);
                    logger.info('Realigned view after plugin error', { workspaceID, function: 'startWiki' });
                  }

                  // Port availability check should have prevented EADDRINUSE, but handle as fallback
                  if (errorMessage.includes('EADDRINUSE')) {
                    logger.warn('EADDRINUSE error despite pre-flight port check', {
                      workspaceID,
                      port,
                      errorMessage,
                    });
                    // Try to find another available port as emergency fallback
                    const emergencyPort = await findAvailablePort(port + 1);
                    if (emergencyPort !== null) {
                      const portChange = { port: emergencyPort };
                      await workspaceService.update(workspaceID, portChange, true);
                      reject(new WikiRuntimeError(new Error(message.message), wikiFolderLocation, true, { ...workspace, ...portChange }));
                    } else {
                      reject(new WikiRuntimeError(new Error(message.message), wikiFolderLocation, false, { ...workspace }));
                    }
                    return;
                  }

                  // For plugin errors, don't reject - let user see the error and try to recover
                  if (!isPluginError) {
                    reject(new WikiRuntimeError(new Error(message.message), wikiFolderLocation, false, { ...workspace }));
                  }
                }
              }
            }
          })().catch((error: unknown) => {
            const normalizedError = error instanceof Error ? error : new Error(String(error));
            logger.error('Failed to handle startNodeJSWiki message', { error: normalizedError, workspaceID, function: 'startWiki' });
            reject(new WikiRuntimeError(normalizedError, name, false));
          });
        },
        error: (error: unknown) => {
          const normalizedError = error instanceof Error ? error : new Error(String(error));
          lifecycleTracker.fail(normalizedError);
          logger.error('startNodeJSWiki Observable error', { error: normalizedError, workspaceID, function: 'startWiki' });
          reject(new WikiRuntimeError(normalizedError, name, false));
        },
      });
    });
    try {
      // A host-side RxJS subscribe only queues the utility-process RPC call.
      // Wait for the worker to subscribe before notifying it that services are ready.
      await releaseWorkerServicesAfterSubscriberReady(lifecycleTracker, () => worker.notifyServicesReady());
      await Promise.race([bootPromise, lifecycleTracker.booted]);
      resolveStartWikiDeferred();
    } catch (error) {
      throw await handleWorkerStartFailure(error);
    } finally {
      if (this.startWikiPromises[workspaceID] === startWikiDeferred) {
        delete this.startWikiPromises[workspaceID];
      }
    }
    void this.afterWikiStart(workspaceID).catch((error: unknown) => {
      logger.error('afterWikiStart failed', { error, workspaceID, function: 'afterWikiStart' });
    });
  }

  private async afterWikiStart(workspaceID: string): Promise<void> {
    const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
    const workspace = await workspaceService.get(workspaceID);
    if (workspace === undefined) {
      logger.error('get workspace failed', { workspaceID, function: 'afterWikiStart' });
      return;
    }
    if (!isWikiWorkspace(workspace)) {
      return;
    }
    const { isSubWiki, enableHTTPAPI } = workspace;
    if (!isSubWiki && enableHTTPAPI) {
      // Auto enable server filters if HTTP API is enabled. So this feature immediately available to 3rd party apps, reduce user confusion.
      await this.wikiOperationInServer(WikiChannel.addTiddler, workspaceID, [
        '$:/config/Server/AllowAllExternalFilters',
        'yes',
      ]);
    }
  }

  /**
   * Wait briefly for an in-flight startup, never forever after a failed boot.
   * @param workspaceID
   */
  private async getWorkerEnsure(workspaceID: string, operationSignal?: AbortSignal): Promise<WikiWorker> {
    const shutdown = this.workerShutdown.signal;
    const signal = operationSignal === undefined ? shutdown : AbortSignal.any([shutdown, operationSignal]);
    signal.throwIfAborted();
    let worker = this.getWorker(workspaceID);
    if (worker === undefined) {
      const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
      const workspace = await workspaceService.get(workspaceID);
      if (workspace !== undefined && isWikiWorkspace(workspace) && !isHtmlWikiWorkspace(workspace)) {
        await workspaceService.ensureWikiFolderAccess(workspace, signal);
      }
      signal.throwIfAborted();
      // A worker may have started while the user was granting access.
      worker = this.getWorker(workspaceID);
    }
    if (worker === undefined) {
      await new Promise<void>((resolve, reject) => {
        const eventName = wikiWorkerStartedEventName(workspaceID);
        const cleanup = () => {
          clearTimeout(timer);
          this.wikiWorkerStartedEventTarget.removeEventListener(eventName, onStarted);
          signal.removeEventListener('abort', onAbort);
        };
        const onStarted = () => {
          cleanup();
          resolve();
        };
        const onAbort = () => {
          cleanup();
          reject(signal.reason instanceof Error ? signal.reason : new Error('Wiki worker wait cancelled', { cause: signal.reason }));
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Wiki worker unavailable for workspace ${workspaceID}`));
        }, WORKER_AVAILABILITY_TIMEOUT_MS);
        this.wikiWorkerStartedEventTarget.addEventListener(eventName, onStarted);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    } else {
      return worker;
    }
    worker = this.getWorker(workspaceID);
    if (worker === undefined) {
      const errorMessage =
        `Still no wiki for ${workspaceID} after wikiWorkerStartedEventTarget.addEventListener(wikiWorkerStartedEventName. No running worker, maybe tiddlywiki server in this workspace failed to start`;
      logger.error(
        errorMessage,
        {
          function: 'getWorkerEnsure',
        },
      );
      throw new Error(errorMessage);
    }
    return worker;
  }

  public async callWikiIpcServerRoute<NAME extends IpcServerRouteNames>(workspaceID: string, route: NAME, ...arguments_: Parameters<IpcServerRouteMethods[NAME]>) {
    if (typeof route !== 'string' || !Object.hasOwn(rendererRoutes, route)) throw new TypeError('Unknown Wiki IPC route');
    // don't log full `arguments_` here, it might contains huge text
    logger.debug(`callWikiIpcServerRoute get ${route}`, { workspaceID });
    const worker = await this.getWorkerEnsure(workspaceID);
    logger.debug(`callWikiIpcServerRoute got worker`);
    const { signal } = this.getRouteLifetime(worker);
    signal.throwIfAborted();
    let cancel!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => {
        reject(signal.reason instanceof Error ? signal.reason : new Error('Wiki protocol request cancelled'));
      };
      signal.addEventListener('abort', cancel, { once: true });
    });
    const deadline = Date.now() + WIKI_SAVE_TIMEOUT_MS;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new Error(`Wiki ${route} request timed out; changes have not been confirmed saved`));
      }, WIKI_SAVE_TIMEOUT_MS);
    });
    try {
      let request: Promise<IWikiServerRouteResponse>;
      if (route === 'putTiddler') {
        const [title, fields, rendererDeadline] = arguments_ as Parameters<WikiWorker['putTiddler']>;
        request = worker.putTiddler(title, fields, Math.min(deadline, rendererDeadline ?? deadline));
      } else if (route === 'deleteTiddler') {
        const [title, rendererDeadline] = arguments_ as Parameters<WikiWorker['deleteTiddler']>;
        request = worker.deleteTiddler(title, Math.min(deadline, rendererDeadline ?? deadline));
      } else {
        // @ts-expect-error The route and argument tuple are correlated by the method's generic signature.
        request = worker[route](...arguments_);
      }
      const response = await Promise.race([request, cancelled, timedOut]);
      logger.debug(`callWikiIpcServerRoute returning response`, { route, code: response.statusCode });
      return response;
    } finally {
      clearTimeout(timeoutHandle);
      signal.removeEventListener('abort', cancel);
    }
  }

  public async waitForPendingSaves(workspaceID: string): Promise<void> {
    const deadline = Date.now() + WIKI_SAVE_TIMEOUT_MS;
    for (;;) {
      const checks: Array<Promise<boolean>> = [];
      container.get<IViewService>(serviceIdentifier.View).forEachView((view, id) => {
        if (id !== workspaceID || view.webContents.isDestroyed()) return;
        // Check every live renderer, including mini/secondary windows. Missing
        // or unresponsive syncers are not evidence that edits reached disk.
        checks.push(view.webContents.executeJavaScript(
          'Boolean(window.$tw?.syncer && !$tw.syncer.isDirty() && $tw.syncer.numTasksInProgress === 0)',
        ) as Promise<boolean>);
      });
      // Startup sync can run before a worker or any renderer exists. There is
      // no in-memory state to save then. Once a renderer exists, both its
      // syncer and the worker must confirm that pending changes reached disk.
      if (checks.length === 0 && !this.getWorker(workspaceID)) return;
      checks.push(this.callWikiIpcServerRoute(workspaceID, 'getSaveStatus').then(response => response.data === 'saved'));
      const states = await withWikiDeadline(Promise.all(checks), deadline);
      if (states.every(Boolean)) return;
      if (Date.now() >= deadline) throw new Error('Wiki has unsaved changes; sync or restart was cancelled');
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(100, deadline - Date.now())));
    }
  }

  public async probeNetworkProxyForTest(workspaceID: string, url: string): Promise<string> {
    if (!isDevelopmentOrTest) {
      throw new Error('Network proxy probe is only available in development and tests');
    }
    const worker = await this.getWorkerEnsure(workspaceID);
    return await worker.probeNetworkProxyForTest(url);
  }

  public getWikiChangeObserver$(workspaceID: string): Observable<ITidGiChangedTiddlers> {
    return new Observable((observer) => {
      const getWikiChangeObserverIIFE = async () => {
        const worker = await this.getWorkerEnsure(workspaceID);
        if (!observer.closed) worker.getWikiChangeObserver().subscribe(observer);
      };
      void getWikiChangeObserverIIFE().catch((error: unknown) => {
        observer.error(error);
      });
    });
  }

  public async extractWikiHTML(htmlWikiPath: string, saveWikiFolderPath: string): Promise<string | undefined> {
    const proxyPreferences = this.preferenceService.getPreferences();
    const wikiBackendSession = session.fromPartition('persist:wiki-backend');
    await applyNetworkProxyToSession(wikiBackendSession, proxyPreferences, 'wikiBackend');
    // hope saveWikiFolderPath = ParentFolderPath + wikifolderPath
    // We want the folder where the WIKI is saved to be empty, and we want the input htmlWiki to be an HTML file even if it is a non-wikiHTML file. Otherwise the program will exit abnormally.
    const nativeWorker = WikiWorkerFactory({
      stdio: 'pipe',
      serviceName: 'wiki-worker-extract-html',
      env: createWikiWorkerEnvironment(proxyPreferences),
      session: wikiBackendSession,
      allowLoadingUnsignedLibraries: process.platform === 'darwin',
    });
    const worker = createWorkerMethodProxy<WikiWorker>(createUtilityProcessWorkerPeer(nativeWorker));

    try {
      if (!isHtmlWiki(htmlWikiPath)) {
        throw new HTMLCanNotLoadError(htmlWikiPath);
      }
      if (await exists(saveWikiFolderPath)) {
        throw new AlreadyExistError(saveWikiFolderPath);
      }
      await worker.extractWikiHTML(htmlWikiPath, saveWikiFolderPath, { TIDDLY_WIKI_BOOT_PATH: getTiddlyWikiBootPath(saveWikiFolderPath) });
    } catch (error) {
      const result = `${(error as Error).name} ${(error as Error).message}`;
      logger.error(result, { worker: 'NodeJSWiki', method: 'extractWikiHTML', htmlWikiPath, saveWikiFolderPath });
      return result;
    } finally {
      // this worker is only for one time use. we will spawn a new one for starting wiki later.
      await terminateWorker(nativeWorker);
    }
  }

  public async packetHTMLFromWikiFolder(wikiFolderLocation: string, pathOfNewHTML: string): Promise<void> {
    const proxyPreferences = this.preferenceService.getPreferences();
    const wikiBackendSession = session.fromPartition('persist:wiki-backend');
    await applyNetworkProxyToSession(wikiBackendSession, proxyPreferences, 'wikiBackend');
    const nativeWorker = WikiWorkerFactory({
      stdio: 'pipe',
      serviceName: 'wiki-worker-packet-html',
      env: createWikiWorkerEnvironment(proxyPreferences),
      session: wikiBackendSession,
      allowLoadingUnsignedLibraries: process.platform === 'darwin',
    });
    const worker = createWorkerMethodProxy<WikiWorker>(createUtilityProcessWorkerPeer(nativeWorker));

    try {
      await worker.packetHTMLFromWikiFolder(wikiFolderLocation, pathOfNewHTML, { TIDDLY_WIKI_BOOT_PATH: getTiddlyWikiBootPath(wikiFolderLocation) });
    } finally {
      // this worker is only for one time use. we will spawn a new one for starting wiki later.
      await terminateWorker(nativeWorker);
    }
  }

  public async stopWiki(id: string): Promise<void> {
    const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
    const workspace = await workspaceService.get(id);
    if (workspace && isHtmlWikiWorkspace(workspace)) {
      const htmlWikiService = container.get<import('@services/htmlWiki/interface').IHtmlWikiService>(serviceIdentifier.HtmlWiki);
      await htmlWikiService.stopWorkspace(id);
      return;
    }
    const workerData = this.wikiWorkers[id];
    const worker = workerData?.proxy;
    const nativeWorker = workerData?.nativeWorker;
    const detachWorker = workerData?.detachWorker;

    if (workerData === undefined || worker === undefined || nativeWorker === undefined) {
      logger.warn(`No wiki for ${id}. No running worker, means maybe tiddlywiki server in this workspace failed to start`, {
        function: 'stopWiki',
        stack: new Error('stack').stack?.replace('Error:', '') ?? 'no stack',
      });
      return;
    }

    const syncService = container.get<ISyncService>(serviceIdentifier.Sync);
    syncService.stopIntervalSync(id);
    // Settle protocol requests before kill/removeAllListeners. The IPC transport
    // may not reject calls on a clean exit, which would strand queued navigation.
    this.getRouteLifetime(worker).abort(new Error(`Wiki ${id} stopped during workspace restart`));

    // Reject boot waiters before any graceful cleanup. A not-yet-booted worker
    // cannot perform meaningful beforeExit work, and shutdown must not wait for
    // its 60-second startup timer.
    if (workerData.rejectStartWiki) {
      const rejectPendingStart = workerData.rejectStartWiki;
      workerData.rejectStartWiki = undefined;
      rejectPendingStart(
        new Error(
          this.stoppingAllWiki
            ? `Wiki ${id} startup cancelled because the application is shutting down`
            : `Wiki ${id} stopped during workspace restart`,
        ),
      );
    }

    // beforeExit cleanup (V8 cache + file watchers) — nsfw.stop() may deadlock
    // on rare occasions, so we guard with a timeout. On timeout we proceed to
    // terminate anyway; the OS will reclaim watcher handles on process exit.
    if (workerData.booted) {
      try {
        logger.info(`worker.beforeExit for ${id}`);
        await Promise.race([
          worker.beforeExit(),
          new Promise((_, reject) => {
            const timeout = setTimeout(() => {
              reject(new Error('beforeExit timeout'));
            }, 5000);
            timeout.unref();
          }),
        ]);
      } catch (error) {
        logger.error('wiki worker beforeExit failed or timed out', { function: 'stopWiki', error });
      }
    }
    try {
      logger.info(`terminateWorker for ${id}`);
      await this.terminateWikiWorkerBounded(nativeWorker, id, 3000);
    } catch (error) {
      logger.error('terminateWorker failed or timed out', { function: 'stopWiki', error });
    }
    if (detachWorker !== undefined) {
      try {
        logger.info(`detachWorker for ${id}`);
        detachWorker();
      } catch (error: unknown) {
        // A worker may detach itself during termination. Keep shutdown
        // idempotent while retaining a lifecycle diagnostic.
        logger.debug('Wiki worker detach skipped during stop', { workspaceID: id, error });
      }
    }
    // Clean up event listeners registered in startWiki to prevent them from firing on a terminated worker.
    // Must be done after terminateWorker/detachWorker so the RPC proxy listeners remain intact during beforeExit/terminate.
    if (nativeWorker !== undefined) {
      try {
        nativeWorker.removeAllListeners();
      } catch (error) {
        logger.error('nativeWorker.removeAllListeners failed', { function: 'stopWiki', error });
      }
    }

    delete this.wikiWorkers[id];
    logger.info(`Wiki-worker for ${id} stopped`, { function: 'stopWiki' });
  }

  /**
   * Stop all wiki utility processes, use and await this before app.quit()
   */
  public async stopAllWiki(): Promise<void> {
    logger.debug('stopAllWiki', {
      function: 'stopAllWiki',
    });
    this.workerShutdown.abort(new Error('Wiki service is shutting down'));
    const wikiIds = Object.keys(this.wikiWorkers);
    logger.info(`Stopping ${wikiIds.length} wiki workers`, { wikiIds });

    // Cancel all boot waits as one atomic phase before awaiting any worker.
    // This releases bounded-concurrency startup queues immediately.
    for (const id of wikiIds) {
      const workerData = this.wikiWorkers[id];
      if (!workerData?.rejectStartWiki) continue;
      const rejectPendingStart = workerData.rejectStartWiki;
      workerData.rejectStartWiki = undefined;
      rejectPendingStart(new Error(`Wiki ${id} startup cancelled because the application is shutting down`));
    }

    const tasks = wikiIds.map(async (id) => {
      try {
        await this.stopWiki(id);
        logger.info(`Wiki worker ${id} stopped successfully`);
      } catch (error) {
        logger.error(`Failed to stop wiki worker ${id}`, { error });
      }
    });

    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise<void>((resolve) => {
        timeout = setTimeout(() => {
          logger.error('stopAllWiki exceeded its global 10-second deadline; force-killing remaining workers');
          for (const id of Object.keys(this.wikiWorkers)) {
            try {
              this.wikiWorkers[id]?.nativeWorker.kill();
              this.wikiWorkers[id]?.detachWorker();
            } catch (error) {
              logger.error('Force-killing wiki worker failed', { error, workspaceID: id });
            }
            delete this.wikiWorkers[id];
          }
          resolve();
        }, 10_000);
        timeout.unref();
      }),
    ]).finally(() => {
      if (timeout) clearTimeout(timeout);
    });
    logger.info('All wiki workers stop attempted', { function: 'stopAllWiki' });
  }

  private async terminateWikiWorkerBounded(nativeWorker: UtilityProcess, workspaceID: string, timeoutMs: number): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      terminateWorker(nativeWorker),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          nativeWorker.kill();
          reject(new Error(`terminateWorker timeout for ${workspaceID}`));
        }, timeoutMs);
        timeout.unref();
      }),
    ]).finally(() => {
      if (timeout) clearTimeout(timeout);
    });
  }

  /**
   * Send message to UI via WikiChannel.createProgress
   * @param message will show in the UI
   */
  private readonly logProgress = (message: string): void => {
    logger.info(message, { handler: WikiChannel.createProgress });
  };

  private async createWiki(newFolderPath: string, folderName: string): Promise<void> {
    this.logProgress(i18n.t('AddWorkspace.StartUsingTemplateToCreateWiki'));
    const newWikiPath = path.join(newFolderPath, folderName);
    if (!(await pathExists(newFolderPath))) {
      throw new Error(i18n.t('AddWorkspace.PathNotExist', { path: newFolderPath }));
    }
    if (!(await pathExists(TIDDLYWIKI_TEMPLATE_FOLDER_PATH))) {
      throw new Error(i18n.t('AddWorkspace.WikiTemplateMissing', { TIDDLYWIKI_TEMPLATE_FOLDER_PATH }));
    }
    if (await pathExists(newWikiPath)) {
      throw new Error(i18n.t('AddWorkspace.WikiExisted', { newWikiPath }));
    }
    try {
      await copy(TIDDLYWIKI_TEMPLATE_FOLDER_PATH, newWikiPath, {
        filter: (source: string, _destination: string) => {
          // keep xxx/template/wiki/.gitignore
          // keep xxx/template/wiki/.github
          // ignore xxx/template/wiki/.git
          // prevent copy wiki repo's .git folder
          if (source.endsWith('.git')) {
            return false;
          }
          // Skip template's tidgi.config.json so new wikis start with a clean config
          // (the template file contains the template repo's name, not the user's wiki name)
          if (path.basename(source) === 'tidgi.config.json') {
            return false;
          }
          // it will be copied if return true
          return true;
        },
      });
    } catch {
      throw new Error(i18n.t('AddWorkspace.CantCreateFolderHere', { newWikiPath }));
    }
    this.logProgress(i18n.t('AddWorkspace.WikiTemplateCopyCompleted') + newWikiPath);
  }

  public async createSubWiki(parentFolderLocation: string, folderName: string, onlyLink = false): Promise<void> {
    this.logProgress(i18n.t('AddWorkspace.StartCreatingSubWiki'));
    const newWikiPath = path.join(parentFolderLocation, folderName);
    if (!(await pathExists(parentFolderLocation))) {
      throw new Error(i18n.t('AddWorkspace.PathNotExist', { path: parentFolderLocation }));
    }
    if (!onlyLink) {
      if (await pathExists(newWikiPath)) {
        throw new Error(i18n.t('AddWorkspace.WikiExisted', { newWikiPath }));
      }
      try {
        await mkdirs(newWikiPath);
      } catch {
        throw new Error(i18n.t('AddWorkspace.CantCreateFolderHere', { newWikiPath }));
      }
    }
    // Sub-wiki configuration is now handled by FileSystemAdaptor in watch-filesystem plugin
    // No need to update $:/config/FileSystemPaths manually or create symlinks
    this.logProgress(i18n.t('AddWorkspace.SubWikiCreationCompleted'));
  }

  public async removeWiki(wikiPath: string): Promise<void> {
    // Sub-wiki configuration is now handled by FileSystemAdaptor - no symlinks to manage
    // Just remove the wiki folder itself
    await shell.trashItem(wikiPath);
  }

  public async ensureWikiExist(wikiPath: string, shouldBeMainWiki: boolean): Promise<void> {
    logger.debug('checking wiki folder', {
      wikiPath,
      shouldBeMainWiki,
    });
    if (!(await pathExists(wikiPath))) {
      const error = i18n.t('AddWorkspace.PathNotExist', { path: wikiPath });
      logger.error('path does not exist', {
        wikiPath,
        function: 'ensureWikiExist',
      });
      throw new Error(error);
    }
    const wikiInfoPath = path.resolve(wikiPath, 'tiddlywiki.info');
    const wikiInfoExists = await pathExists(wikiInfoPath);
    logger.debug('checked tiddlywiki.info', {
      wikiInfoPath,
      exists: wikiInfoExists,
    });
    // Main workspace without tiddlywiki.info is treated as a simplified wiki folder.
    // In this mode, tiddlers are read and written directly under the workspace root.
    if (shouldBeMainWiki && !wikiInfoExists) {
      logger.info('tiddlywiki.info missing, treating as simplified wiki folder', {
        wikiPath,
        wikiInfoPath,
        function: 'ensureWikiExist',
      });
      return;
    }
    const tiddlersPath = path.join(wikiPath, TIDDLERS_PATH);
    const tiddlersExists = await pathExists(tiddlersPath);
    logger.debug('checked tiddlers folder', {
      tiddlersPath,
      exists: tiddlersExists,
    });
    if (shouldBeMainWiki && !tiddlersExists) {
      logger.error('tiddlers folder missing', {
        wikiPath,
        tiddlersPath,
        function: 'ensureWikiExist',
      });
      throw new Error(i18n.t('AddWorkspace.ThisPathIsNotAWikiFolder', { wikiPath }));
    }
    logger.debug('validation passed', {
      wikiPath,
      function: 'ensureWikiExist',
    });
  }

  public async checkWikiExist(workspace: IWorkspace, options: { shouldBeMainWiki?: boolean; showDialog?: boolean } = {}): Promise<string | true> {
    if (!isWikiWorkspace(workspace)) {
      return true; // dedicated workspaces always "exist"
    }
    const { wikiFolderLocation, id: workspaceID, name } = workspace;
    const { shouldBeMainWiki, showDialog } = options;
    try {
      if (typeof wikiFolderLocation !== 'string' || wikiFolderLocation.length === 0 || !path.isAbsolute(wikiFolderLocation)) {
        const errorMessage = i18n.t('Dialog.NeedCorrectTiddlywikiFolderPath', { name, wikiFolderLocation });
        logger.error(errorMessage);
        const windowService = container.get<IWindowService>(serviceIdentifier.Window);
        const mainWindow = windowService.get(WindowNames.main);
        if (mainWindow !== undefined && showDialog === true) {
          await dialog.showMessageBox(mainWindow, {
            title: i18n.t('Dialog.PathPassInCantUse'),
            message: errorMessage,
            buttons: ['OK'],
            cancelId: 0,
            defaultId: 0,
          });
        }
        return errorMessage;
      }
      await this.ensureWikiExist(wikiFolderLocation, shouldBeMainWiki ?? false);
      return true;
    } catch (error) {
      const checkResult = (error as Error).message;

      const errorMessage = `${i18n.t('Dialog.CantFindWorkspaceFolderRemoveWorkspace')} ${wikiFolderLocation} ${checkResult}`;
      logger.error(errorMessage);
      const windowService = container.get<IWindowService>(serviceIdentifier.Window);
      const mainWindow = windowService.get(WindowNames.main);
      if (mainWindow !== undefined && showDialog === true) {
        const { response } = await dialog.showMessageBox(mainWindow, {
          title: i18n.t('Dialog.WorkspaceFolderRemoved'),
          message: errorMessage,
          buttons: [i18n.t('Dialog.RemoveWorkspace'), i18n.t('Dialog.DoNotCare')],
          cancelId: 1,
          defaultId: 0,
        });
        if (response === 0) {
          const workspaceViewService = container.get<IWorkspaceViewService>(serviceIdentifier.WorkspaceView);
          const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
          await workspaceViewService.removeWorkspaceView(workspaceID);
          await workspaceService.remove(workspaceID);
        }
      }
      return errorMessage;
    }
  }

  public async cloneWiki(parentFolderLocation: string, wikiFolderName: string, gitRepoUrl: string, gitUserInfo: IGitUserInfos): Promise<void> {
    this.logProgress(i18n.t('AddWorkspace.StartCloningWiki'));
    const newWikiPath = path.join(parentFolderLocation, wikiFolderName);
    if (!(await pathExists(parentFolderLocation))) {
      throw new Error(i18n.t('AddWorkspace.PathNotExist', { path: parentFolderLocation }));
    }
    if (await pathExists(newWikiPath)) {
      throw new Error(i18n.t('AddWorkspace.WikiExisted', { newWikiPath }));
    }
    try {
      await mkdir(newWikiPath);
    } catch {
      throw new Error(i18n.t('AddWorkspace.CantCreateFolderHere', { newWikiPath }));
    }
    const gitService = container.get<IGitService>(serviceIdentifier.Git);
    await gitService.clone(gitRepoUrl, path.join(parentFolderLocation, wikiFolderName), gitUserInfo);
  }

  public async cloneSubWiki(parentFolderLocation: string, wikiFolderName: string, gitRepoUrl: string, gitUserInfo: IGitUserInfos): Promise<void> {
    this.logProgress(i18n.t('AddWorkspace.StartCloningSubWiki'));
    const newWikiPath = path.join(parentFolderLocation, wikiFolderName);
    if (!(await pathExists(parentFolderLocation))) {
      throw new Error(i18n.t('AddWorkspace.PathNotExist', { path: parentFolderLocation }));
    }
    if (await pathExists(newWikiPath)) {
      throw new Error(i18n.t('AddWorkspace.WikiExisted', { newWikiPath }));
    }
    try {
      await mkdir(newWikiPath);
    } catch {
      throw new Error(i18n.t('AddWorkspace.CantCreateFolderHere', { newWikiPath }));
    }
    const gitService = container.get<IGitService>(serviceIdentifier.Git);
    await gitService.clone(gitRepoUrl, path.join(parentFolderLocation, wikiFolderName), gitUserInfo);
    // Sub-wiki configuration is now handled by FileSystemAdaptor in watch-filesystem plugin
    // No need to update $:/config/FileSystemPaths manually or create symlinks
  }

  // wiki-startup.ts

  private justStartedWiki: Record<string, boolean> = {};
  public setWikiStartLockOn(id: string): void {
    this.justStartedWiki[id] = true;
  }

  public setAllWikiStartLockOff(): void {
    this.justStartedWiki = {};
  }

  public checkWikiStartLock(id: string): boolean {
    return this.justStartedWiki[id] ?? false;
  }

  public async wikiStartup(workspace: IWorkspace): Promise<void> {
    if (!isWikiWorkspace(workspace)) {
      return;
    }
    if (isHtmlWikiWorkspace(workspace)) {
      return;
    }
    const { id, isSubWiki } = workspace;

    if (isSubWiki) {
      return;
    }

    const userName = await this.authService.getUserName(workspace);

    if (this.getWorker(id) !== undefined) {
      logger.debug('skip duplicate startWiki because worker already exists', {
        function: 'wikiStartup',
        workspaceId: id,
      });
    } else {
      try {
        logger.debug('calling startWiki', {
          function: 'startWiki',
        });
        await this.startWiki(id, userName);
        logger.info('[test-id-WIKI_WORKER_STARTED] Wiki worker started successfully', {
          function: 'startWiki',
          workspaceId: id,
        });
      } catch (error) {
        logger.warn('startWiki failed', { function: 'startWiki', error });
        if (error instanceof WikiRuntimeError && error.retry) {
          logger.warn('startWiki retry', { function: 'startWiki', error });
          // don't want it to throw here again, so no await here.

          const workspaceViewService = container.get<IWorkspaceViewService>(serviceIdentifier.WorkspaceView);
          return workspaceViewService.restartWorkspaceViewService(id);
        } else if ((error as Error).message.includes('Did not receive an init message from worker after')) {
          // https://github.com/andywer/threads.js/issues/426
          // wait some time and restart the wiki will solve this
          logger.warn('startWiki handle error, restarting', { function: 'startWiki', error });
          await this.restartWiki(workspace);
        } else if ((error as Error).message.includes('stopped during workspace restart')) {
          // startWiki was cancelled by stopWiki (e.g. from restartWorkspaceViewService).
          // The restart flow already handles re-initialization, so swallow the error
          // here to prevent an unhandled rejection from the original initializeWorkspaceView call.
          logger.info('startWiki cancelled by stopWiki, restart flow will handle re-init', { function: 'startWiki', workspaceId: id });
        } else {
          logger.warn('unexpected error, throw it', { function: 'startWiki' });
          throw error;
        }
      }
    }
    const syncService = container.get<ISyncService>(serviceIdentifier.Sync);
    await syncService.startIntervalSyncIfNeeded(workspace);
  }

  public async restartWiki(workspace: IWorkspace): Promise<void> {
    if (!isWikiWorkspace(workspace)) {
      return;
    }
    const { id, isSubWiki } = workspace;
    // use workspace specific userName first, and fall back to preferences' userName, pass empty editor username if undefined

    const syncService = container.get<ISyncService>(serviceIdentifier.Sync);
    syncService.stopIntervalSync(id);

    // HTML wiki workspaces are managed by HtmlWikiService, not the NodeJS wiki worker.
    if (isHtmlWikiWorkspace(workspace)) {
      const htmlWikiService = container.get<IHtmlWikiService>(serviceIdentifier.HtmlWiki);
      await htmlWikiService.restartWorkspace(workspace);
      await syncService.startIntervalSyncIfNeeded(workspace);
      return;
    }

    const userName = await this.authService.getUserName(workspace);
    if (!isSubWiki) {
      // Wait for any in-flight startWiki to settle before stopping.
      // This prevents a race where stopWiki terminates a worker that is still
      // booting (e.g. during app startup), which causes ERR_ABORTED (-3) in the
      // webview and leaves the view blank after reload.
      const pendingStart = this.startWikiPromises[id];
      if (pendingStart) {
        logger.info(`restartWiki: waiting for in-flight startWiki for ${id}`, { function: 'restartWiki' });
        await pendingStart.catch((error: unknown) => {
          logger.warn('restartWiki is recovering after an in-flight wiki startup failure', {
            error,
            function: 'restartWiki',
            workspaceID: id,
          });
        });
      }
      await this.stopWiki(id);
      await this.startWiki(id, userName);
    }
    await syncService.startIntervalSyncIfNeeded(workspace);
  }

  public async wikiOperationInBrowser<OP extends keyof ISendWikiOperationsToBrowser>(
    operationType: OP,
    workspaceID: string,
    arguments_: Parameters<ISendWikiOperationsToBrowser[OP]>,
  ): Promise<Awaited<ReturnType<ISendWikiOperationsToBrowser[OP]>>> {
    const toolAction = operationType === WikiChannel.executeWikiToolAction;
    const owner = toolAction ? this.getWorker(workspaceID) : undefined;
    const workspace = await container.get<IWorkspaceService>(serviceIdentifier.Workspace).get(workspaceID);
    if (toolAction) {
      // Never queue an approved action for a replacement worker or a future view.
      if (!workspace || !isWikiWorkspace(workspace) || workspace.readOnlyMode || workspace.isSubWiki || workspace.hibernated) throw new Error('rpc_permission_denied');
      if (!owner || owner !== this.getWorker(workspaceID)) throw new Error('rpc_resource_not_found');
    } else {
      // Folder wikis need their backend ready; HTML wikis run only in the renderer.
      if (workspace === undefined || !isHtmlWikiWorkspace(workspace)) await this.getWorkerEnsure(workspaceID);
      await container.get<IViewService>(serviceIdentifier.View).getLoadedViewEnsure(workspaceID, WindowNames.main);
    }
    const sendWikiOperationsToBrowser = getSendWikiOperationsToBrowser(workspaceID);
    if (typeof sendWikiOperationsToBrowser[operationType] !== 'function') {
      throw new TypeError(`${operationType} gets no useful handler`);
    }
    if (!Array.isArray(arguments_)) {
      throw new TypeError(`${JSON.stringify((arguments_ as unknown) ?? '')} (${typeof arguments_}) is not a good argument array for ${operationType}`);
    }
    const operation = sendWikiOperationsToBrowser[operationType];
    return await invokeWikiOperation(operation, arguments_);
  }

  public async wikiOperationInServer<OP extends keyof IWorkerWikiOperations>(
    operationType: OP,
    workspaceID: string,
    arguments_: Parameters<IWorkerWikiOperations[OP]>,
    signal?: AbortSignal,
  ) {
    logger.debug(`Get ${operationType}`, { workspaceID, method: 'wikiOperationInServer' });
    const worker = await this.getWorkerEnsure(workspaceID, signal);
    signal?.throwIfAborted();
    this.workerShutdown.signal.throwIfAborted();

    logger.debug(`Get worker ${operationType}`, { workspaceID, hasWorker: worker !== undefined, method: 'wikiOperationInServer', arguments_ });
    const result = await worker.wikiOperation(operationType, ...arguments_);
    logger.debug(`Get result ${operationType}`, { workspaceID, method: 'wikiOperationInServer' });
    return result;
  }

  public async setWikiLanguage(workspaceID: string, tiddlywikiLanguageName: string): Promise<void> {
    const twLanguageUpdateTimeout = 15_000;
    // no need to wait setting wiki language, this sometimes cause slow PC to fail on this step
    void backOff(async () => {
      await (this.wikiOperationInBrowser(
        WikiChannel.setTiddlerText,
        workspaceID,
        ['$:/language', tiddlywikiLanguageName, { timeout: twLanguageUpdateTimeout }],
      ));
    }, {
      startingDelay: 2000,
    });
  }

  public async getTiddlerFilePath(title: string, workspaceID?: string): Promise<string | undefined> {
    const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
    const wikiWorker = this.getWorker(workspaceID ?? (await workspaceService.getActiveWorkspace())?.id ?? '');
    if (wikiWorker !== undefined) {
      const tiddlerFileMetadata = await wikiWorker.getTiddlerFileMetadata(title);
      if (tiddlerFileMetadata?.filepath !== undefined) {
        return tiddlerFileMetadata.filepath;
      }
    }
  }

  public async getTiddlerRoutingInfo(title: string, workspaceID?: string): Promise<ITiddlerRoutingInfo> {
    const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
    const wikiWorker = this.getWorker(workspaceID ?? (await workspaceService.getActiveWorkspace())?.id ?? '');
    if (wikiWorker !== undefined) {
      return await wikiWorker.getTiddlerRoutingInfo(title);
    }
    return { featureAvailable: false };
  }

  public async getWikiErrorLogs(workspaceID: string, _wikiName: string): Promise<{ content: string; filePath: string }> {
    const today = format(new Date(), 'yyyy-MM-dd');
    const filePath = path.join(LOG_FOLDER, today, 'workspaces', workspaceID, 'wiki-worker.log');

    try {
      const content = await readFile(filePath, 'utf8');
      return {
        content,
        filePath,
      };
    } catch (error) {
      // Log file doesn't exist yet or can't be read
      return {
        content: 'Unexpected error:' + JSON.stringify(serializeError(error)),
        filePath,
      };
    }
  }
}
