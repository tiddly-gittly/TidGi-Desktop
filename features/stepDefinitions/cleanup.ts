import { After, Before, formatterHelpers } from '@cucumber/cucumber';
import fs from 'fs-extra';
import { randomBytes } from 'node:crypto';
import path from 'path';
import { killProcessTree } from '../supports/killProcessTree';
import type { MockAnalyticsServer } from '../supports/mockAnalytics';
import type { MockProxyServer } from '../supports/mockProxy';
import { setupNetworkProxyFixture, verifyNetworkProxyFixtureRequests } from '../supports/networkProxyFixture';
import { makeRunScopedScenarioSlug } from '../supports/paths';
import { clearAISettings } from './agent';
import { ApplicationWorld } from './application';
import { clearTidgiMiniWindowSettings } from './tidgiMiniWindow';
import { clearHibernationTestData, clearSubWikiRoutingTestData } from './wiki';

const testRunIdentifier = process.env.TIDGI_E2E_RUN_ID ??
  `${process.pid.toString(36)}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;

Before(async function(this: ApplicationWorld, { pickle, gherkinDocument }) {
  this.scenarioName = pickle.name;
  // An outline's examples can all have the same name. Put the row before the truncated title.
  const artifactName = pickle.astNodeIds.length > 1
    ? `L${formatterHelpers.PickleParser.getPickleLocation({ pickle, gherkinDocument }).line}-${path.basename(pickle.uri, '.feature')}-${pickle.name}`
    : pickle.name;
  this.scenarioSlug = makeRunScopedScenarioSlug(artifactName, testRunIdentifier);
  this.scenarioTags = pickle.tags.map((tag) => tag.name);

  const scenarioRoot = path.resolve(process.cwd(), 'test-artifacts', this.scenarioSlug);
  const logsDirectory = path.resolve(scenarioRoot, 'userData-test', 'logs');
  const screenshotsDirectory = path.resolve(logsDirectory, 'screenshots');
  const wikiTestRoot = path.resolve(scenarioRoot, 'wiki-test');

  // Clean previous runs with the same slug so that calibration/preflight
  // artifacts (userData, wiki-test, logs) never leak into the actual shard run.
  // On Windows, a recently-killed process may still hold file locks for a few
  // hundred milliseconds, so we retry removal a few times before falling back
  // to quarantine. If both removal and quarantine fail, fail fast — never
  // proceed with a dirty scenario root that could contaminate the shard.
  if (await fs.pathExists(scenarioRoot)) {
    const maxRemoveAttempts = process.platform === 'win32' ? 5 : 2;
    const removeRetryDelayMs = 200;
    let removed = false;
    let lastRemoveError: unknown;

    for (let attempt = 0; attempt < maxRemoveAttempts; attempt++) {
      try {
        await fs.remove(scenarioRoot);
        removed = true;
        break;
      } catch (error) {
        lastRemoveError = error;
        if (attempt < maxRemoveAttempts - 1) {
          await new Promise((resolve) => setTimeout(resolve, removeRetryDelayMs));
        }
      }
    }

    if (!removed) {
      // Removal failed — try to quarantine (rename) the dirty root so we can
      // proceed with a clean root while preserving the old artifacts on disk
      // for post-mortem debugging.
      const quarantineSlug = `${this.scenarioSlug}-quarantine-${Date.now()}`;
      const quarantinePath = path.resolve(process.cwd(), 'test-artifacts', quarantineSlug);
      try {
        await fs.move(scenarioRoot, quarantinePath, { overwrite: false });
        console.warn(
          `[cleanup] Could not remove ${scenarioRoot} — moved to quarantine at ${quarantinePath}`,
        );
        // Ensure quarantine dirs exist so subsequent ensureDir calls work for the clean root.
      } catch (quarantineError) {
        throw new Error(
          `[cleanup] Failed to remove dirty scenario root ${scenarioRoot} and quarantine also failed. ` +
            `Remove error: ${String(lastRemoveError)}. Quarantine error: ${String(quarantineError)}. ` +
            `Please manually clean up ${scenarioRoot}.`,
        );
      }
    }
  }

  // Create necessary directories for this scenario
  await fs.ensureDir(logsDirectory);
  await fs.ensureDir(screenshotsDirectory);
  await fs.ensureDir(wikiTestRoot); // Ensure wiki-test root exists for default wiki creation

  if (pickle.tags.some((tag) => tag.name === '@ai-setting')) {
    await clearAISettings(scenarioRoot);
  }
  if (pickle.tags.some((tag) => tag.name === '@tidgi-mini-window')) {
    await clearTidgiMiniWindowSettings(scenarioRoot);
  }
  if (pickle.tags.some((tag) => tag.name === '@network-proxy')) {
    await setupNetworkProxyFixture(this);
  }
});

After(async function(this: ApplicationWorld, { pickle }) {
  // IMPORTANT: Close app FIRST before cleaning up files
  // This releases file locks so wiki folders can be deleted
  if (this.app) {
    if (process.platform === 'win32') {
      // Windows: hard-kill the process tree FIRST, before any graceful close.
      // window.close() -> windowAllClosed -> app.quit() enters before-quit,
      // which prevents default and runs async cleanup. Our 1s/0.5s test timeouts
      // inevitably interrupt that cleanup, leaving zombie child processes that
      // contaminate subsequent scenarios. taskkill /T /F while the parent is still
      // alive reliably terminates the whole tree.
      killProcessTree(this.appPid);
      this.appPid = undefined;
      // Give Windows a moment to fully terminate processes and release file locks
      // before the next scenario's Before hook tries to remove scenarioRoot.
      await new Promise((resolve) => setTimeout(resolve, 500));
      // After taskkill, the Electron process is dead. Do NOT call
      // this.app.context().close() — Playwright's context() method communicates
      // with the browser via CDP pipe synchronously and hangs indefinitely when
      // the process is already killed. Promise.race timeout cannot rescue this
      // because .context() is evaluated before entering the race.
      // The process tree is already terminated; there is nothing left to close.
    } else {
      // Non-Windows: graceful close, then force close, then SIGKILL fallback.
      try {
        // Close all windows including tidgi mini window before closing the app, otherwise it might hang, and refused to exit until ctrl+C
        const allWindows = this.app.windows();

        await Promise.allSettled(
          allWindows.map(async (window) => {
            if (window.isClosed()) return;

            try {
              await Promise.race([
                window.close(),
                new Promise((_, reject) =>
                  setTimeout(() => {
                    reject(new Error('Window close timeout'));
                  }, 1000)
                ),
              ]);
            } catch {
              // Window close failed or timed out, ignore and continue
            }
          }),
        );

        await Promise.race([
          this.app.close(),
          new Promise((_, reject) =>
            setTimeout(() => {
              reject(new Error('App close timeout'));
            }, 1000)
          ),
        ]);
      } catch {
        // App close failed or timed out, force close immediately
      } finally {
        try {
          await Promise.race([
            this.app.context().close({ reason: 'Force cleanup after test' }),
            new Promise((resolve) => setTimeout(resolve, 500)),
          ]);
        } catch {
          // Even force close can fail, but we don't care - move on
        }

        killProcessTree(this.appPid);
        this.appPid = undefined;
      }
    }

    // Clear references immediately
    this.app = undefined;
    this.mainWindow = undefined;
    this.currentWindow = undefined;
  }

  // Stop mock analytics server if it was started for this scenario
  const mockAnalyticsServer = (this as unknown as Record<string, unknown>).mockAnalyticsServer as MockAnalyticsServer | undefined;
  if (mockAnalyticsServer) {
    try {
      await mockAnalyticsServer.stop();
    } catch {
      // Server may already be stopped — ignore
    }
    (this as unknown as Record<string, unknown>).mockAnalyticsServer = undefined;
  }

  const mockProxyServer: MockProxyServer | undefined = this.mockProxyServer;
  if (mockProxyServer) {
    try {
      if (this.scenarioTags.includes('@network-proxy')) {
        verifyNetworkProxyFixtureRequests(this);
      }
    } finally {
      try {
        await mockProxyServer.stop();
      } finally {
        this.mockProxyServer = undefined;
      }
    }
  }

  const scenarioRoot = path.resolve(process.cwd(), 'test-artifacts', this.scenarioSlug);

  // Clean up settings and test data AFTER app is closed
  if (pickle.tags.some((tag) => tag.name === '@tidgi-mini-window')) {
    await clearTidgiMiniWindowSettings(scenarioRoot);
  }
  if (pickle.tags.some((tag) => tag.name === '@ai-setting')) {
    await clearAISettings(scenarioRoot);
  }
  if (pickle.tags.some((tag) => tag.name === '@subwiki')) {
    await clearSubWikiRoutingTestData(scenarioRoot);
  }
  // Clean up hibernation test data - remove wiki2 folder created during tests
  if (pickle.tags.some((tag) => tag.name === '@hibernation')) {
    await clearHibernationTestData(scenarioRoot);
  }
  // Clean up move workspace test data - remove wiki-test-moved folder
  if (pickle.tags.some((tag) => tag.name === '@move-workspace')) {
    const wikiTestMovedPath = path.resolve(scenarioRoot, 'wiki-test-moved');
    if (await fs.pathExists(wikiTestMovedPath)) {
      await fs.remove(wikiTestMovedPath);
    }
  }

  // Scenario-specific logs are already in the right place, no need to move them
});
