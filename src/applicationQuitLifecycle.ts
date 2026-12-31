import { APPLICATION_QUIT_TIMEOUT_MS } from '@/constants/parameters';

export interface QuitEventLike {
  preventDefault(): void;
}

export interface QuitApplicationLike {
  exit(code?: number): void;
  on(event: 'before-quit' | 'will-quit', listener: (event: QuitEventLike) => void): void;
}

export interface QuitLifecycleLogger {
  error(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
}

/** Keep the logger and application alive until every independent operation settles. */
export async function finishQuitTasks(
  tasks: Record<string, () => Promise<void>>,
  logger: Pick<QuitLifecycleLogger, 'error'> & { info(message: string): void },
): Promise<void> {
  await Promise.all(
    Object.entries(tasks).map(async ([name, run]) => {
      const started = Date.now();
      logger.info(`App before-quit - starting ${name}`);
      try {
        await run();
        logger.info(`App before-quit - finished ${name} (${Date.now() - started} ms)`);
      } catch (error) {
        logger.error(`App before-quit - failed ${name}`, { error });
      }
    }),
  );
}

export interface ApplicationQuitLifecycleOptions {
  abortStartup(): void;
  app: QuitApplicationLike;
  stopNetwork(): Promise<void>;
  cleanup(): Promise<void>;
  forceExitAfterMs?: number;
  logger: QuitLifecycleLogger;
}

/**
 * Install before startup begins. Both macOS Quit AppleEvents and programmatic
 * app.quit() enter the same exactly-once cleanup path.
 */
export function installApplicationQuitLifecycle(options: ApplicationQuitLifecycleOptions): void {
  const {
    app,
    forceExitAfterMs = APPLICATION_QUIT_TIMEOUT_MS,
    logger,
  } = options;
  let cleanupPromise: Promise<void> | undefined;
  let exitRequested = false;

  const exitOnce = (): void => {
    if (exitRequested) return;
    exitRequested = true;
    app.exit(0);
  };

  const requestQuit = (event: QuitEventLike): void => {
    if (exitRequested) return;
    event.preventDefault();
    if (cleanupPromise !== undefined) return;

    // Abort queued/in-flight startup before beginning any asynchronous cleanup.
    options.abortStartup();
    const forceExitTimer = setTimeout(() => {
      logger.warn(`before-quit cleanup timed out after ${forceExitAfterMs} ms, forcing exit`);
      exitOnce();
    }, forceExitAfterMs);
    forceExitTimer.unref();

    // Stop incoming RPC/sync and their sockets while runtime/storage are still
    // available, before cleanup disposes the services those requests use.
    cleanupPromise = options.stopNetwork()
      .catch((error: unknown) => {
        logger.error('before-quit device network stop failed', { error });
      })
      .then(() => options.cleanup())
      .catch((error: unknown) => {
        logger.error('before-quit cleanup failed unexpectedly', { error });
      })
      .finally(() => {
        clearTimeout(forceExitTimer);
        exitOnce();
      });
  };

  app.on('before-quit', requestQuit);
  app.on('will-quit', requestQuit);
}
