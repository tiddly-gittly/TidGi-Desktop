/**
 * Worker environment is not part of electron environment, so don't import "@/constants/paths" here, as its process.resourcesPath will become undefined and throw Errors.
 *
 * Don't use i18n and logger in worker thread. For example, 12b93020, will throw error "Electron failed to install correctly, please delete node_modules/electron and try installing again ...worker.js..."
 */
import './preload';
import 'source-map-support/register';
import { flushCompileCache } from '@/helpers/installV8Cache';

import { net } from 'electron';
import { handleUtilityProcessMessages } from 'electron-ipc-cat/host';
import { mkdtemp, remove } from 'fs-extra';
import { tmpdir } from 'os';
import path from 'path';
import { Observable } from 'rxjs';

// Log any uncaught errors to stderr before the utility process exits,
// so the main process can capture them via child.stderr.
process.on('uncaughtException', (error: Error) => {
  process.stderr.write(`[wikiWorker] Uncaught exception: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
process.on('unhandledRejection', (reason: unknown) => {
  process.stderr.write(`[wikiWorker] Unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}\n`);
  process.exit(1);
});

// Keep the utility process alive until the wiki HTTP server starts.
// Without this, the process exits when the event loop is empty (after IPC
// handlers are set up but before startNodeJSWiki creates the HTTP server).
// In worker_threads the MessagePort keeps the thread alive, but utilityProcess
// has no such guarantee — we must hold an explicit handle.
// process.stdin.resume() may not work in utilityProcess, so we use a
// keep-alive interval that runs for the lifetime of the worker.
process.stdin?.resume();
setInterval(() => {}, 60000);

// Use the Electron network context assigned when this utility process is
// forked. Its session carries the Wiki-backend proxy configuration.
globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const electronInput = input instanceof URL ? input.toString() : input;
  return net.fetch(electronInput, init);
};

import type { IWikiWorkspace } from '@services/workspaces/interface';
import { IZxWorkerMessage, ZxWorkerControlActions } from '../interface';
import type { ITiddlerRoutingInfo } from '../plugin/watchFileSystemAdaptor/tiddlerRoutingInfo';
import { executeScriptInTWContext, executeScriptInZxScriptContext, extractTWContextScripts, type IVariableContextList } from '../plugin/zxPlugin';
import { wikiOperationRpc } from '../wikiOperations/executor/wikiOperationInServer';
import { getWikiInstance } from './globals';
import { extractWikiHTML, packetHTMLFromWikiFolder } from './htmlWiki';
import { ipcServerRoutesMethods } from './ipcServerRoutes';
import { notifyServicesReady } from './servicesReady';
import { startNodeJSWiki } from './startNodeJSWiki';

export interface IStartNodeJSWikiConfigs {
  authToken?: string;
  constants: { TIDDLY_WIKI_BOOT_PATH: string; TIDDLYWIKI_BUILT_IN_PLUGINS_PATH: string };
  enableHTTPAPI: boolean;
  excludedPlugins: string[];
  homePath: string;
  https?: {
    enabled: boolean;
    tlsCert?: string | undefined;
    tlsKey?: string | undefined;
  };
  isDev: boolean;
  lifecycleGeneration: string;
  openDebugger?: boolean;
  readOnlyMode?: boolean;
  rootTiddler?: string;
  shouldUseDarkColors: boolean;
  /**
   * Sub-wikis to load their tiddlers into the main wiki.
   * Sorted by order (lower = higher priority).
   * Note: Tag-based routing is handled separately by FileSystemAdaptor.
   */
  subWikis?: IWikiWorkspace[];
  tiddlyWikiHost: string;
  tiddlyWikiPort: number;
  tokenAuth?: boolean;
  userName: string;
  workspace: IWikiWorkspace;
}

export type IZxFileInput = { fileContent: string; fileName: string } | { filePath: string };
const activeScripts = new Map<string, AbortController>();
async function cancelZxScript(executionId: string): Promise<void> {
  activeScripts.get(executionId)?.abort();
}

function executeZxScript(file: IZxFileInput, zxPath: string, executionId?: string, deadlineAt?: number): Observable<IZxWorkerMessage> {
  /** this will be observed in src/services/native/index.ts */
  return new Observable<IZxWorkerMessage>((observer) => {
    observer.next({ type: 'control', actions: ZxWorkerControlActions.start });

    let filePathToExecute: string;
    let temporaryDirectory: string | undefined;
    const controller = new AbortController();
    if (executionId) activeScripts.set(executionId, controller);
    void (async function executeZxScriptIIFE() {
      try {
        if ('fileName' in file) {
          // codeblock mode, eval a string that might have different contexts separated by TW_SCRIPT_SEPARATOR
          temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'tidgi-zx-'));
          filePathToExecute = path.join(temporaryDirectory, file.fileName);
          const scriptsInDifferentContext = extractTWContextScripts(file.fileContent);
          /**
           * Store each script's variable context in an array, so that we can restore them later in next context.
           * Key is the variable name, value is the variable value.
           */
          const variableContextList: IVariableContextList = [];
          for (const [index, scriptInContext] of scriptsInDifferentContext.entries()) {
            controller.signal.throwIfAborted();
            if (deadlineAt !== undefined && Date.now() >= deadlineAt) throw new Error('Script execution timed out');
            switch (scriptInContext.context) {
              case 'zx': {
                await executeScriptInZxScriptContext({ zxPath, filePathToExecute, signal: controller.signal }, observer, scriptInContext.content, variableContextList, index);
                break;
              }
              case 'tw-server': {
                const wikiInstance = getWikiInstance();
                if (wikiInstance === undefined) {
                  throw new Error('Error in executeZxScript(): $tw is undefined');
                }
                executeScriptInTWContext(scriptInContext.content, observer, wikiInstance, variableContextList, index, deadlineAt);
                break;
              }
            }
          }
        } else if ('filePath' in file) {
          // simple mode, only execute a designated file
          filePathToExecute = file.filePath;
          await executeScriptInZxScriptContext({ zxPath, filePathToExecute, signal: controller.signal }, observer);
        }
      } catch (error) {
        const message = `zx script's executeZxScriptIIFE() failed with error ${(error as Error).message} ${(error as Error).stack ?? ''}`;
        observer.next({ type: 'control', actions: ZxWorkerControlActions.error, message });
      } finally {
        if (executionId) activeScripts.delete(executionId);
        if (temporaryDirectory) {
          await remove(temporaryDirectory).catch((error: unknown) => {
            console.warn('Failed to clean up temporary zx script', error);
          });
        }
        // A single script can contain multiple zx subprocesses and synchronous wiki blocks.
        observer.complete();
      }
    })();
  });
}

async function beforeExit(): Promise<void> {
  flushCompileCache();
  // Cleanup watch-filesystem adaptor
  const wikiInstance = getWikiInstance();
  // Call our custom cleanup method if it exists `src/services/wiki/plugin/watchFileSystemAdaptor/watch-filesystem-adaptor.ts`
  const syncAdaptor = wikiInstance?.syncadaptor as { cleanup?: () => Promise<void> } | undefined;
  if (syncAdaptor?.cleanup) {
    await syncAdaptor.cleanup();
  }
}

async function getTiddlerRoutingInfo(tiddlerTitle: string): Promise<ITiddlerRoutingInfo> {
  const wikiInstance = getWikiInstance();
  const syncAdaptor = wikiInstance?.syncadaptor as { getTiddlerRoutingInfo?: (title: string) => Promise<ITiddlerRoutingInfo> } | undefined;
  if (syncAdaptor?.getTiddlerRoutingInfo) {
    return await syncAdaptor.getTiddlerRoutingInfo(tiddlerTitle);
  }
  return { featureAvailable: false };
}

// All exposed methods should be async.
const wikiWorker = {
  servePairedWiki: async (input: import('@memeloop/tiddlywiki/node').WikiWebRequest, readOnly: boolean) => {
    const instance = getWikiInstance();
    if (!instance) throw new Error('wiki_not_started');
    if (readOnly && (input.method === 'PUT' || input.method === 'DELETE')) throw new Error('wiki_read_only');
    const { serveWikiRequest } = await import('@memeloop/tiddlywiki/node');
    return serveWikiRequest(instance as unknown as import('@memeloop/tiddlywiki').WikiInstance, input);
  },
  startNodeJSWiki,
  getTiddlerFileMetadata: async (tiddlerTitle: string) => getWikiInstance()?.boot.files[tiddlerTitle],
  getTiddlerRoutingInfo,
  executeZxScript,
  cancelZxScript,
  extractWikiHTML,
  packetHTMLFromWikiFolder,
  beforeExit,
  notifyServicesReady,
  probeNetworkProxyForTest: async (url: string) => {
    const response = await fetch(url);
    return await response.text();
  },
  ...wikiOperationRpc,
  getMemoryUsage: async () => {
    const mem = process.memoryUsage();
    const toMB = (bytes: number): number => Math.round(bytes / 1024 / 1024);
    return { rss_MB: toMB(mem.rss), heapUsed_MB: toMB(mem.heapUsed), heapTotal_MB: toMB(mem.heapTotal) };
  },
  ...ipcServerRoutesMethods,
};
export type WikiWorker = typeof wikiWorker;

// Initialize utility process message handling
handleUtilityProcessMessages(wikiWorker);
