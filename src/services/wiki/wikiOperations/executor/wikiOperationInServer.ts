/* eslint-disable @typescript-eslint/no-implied-eval */
/**
 * Run some wiki operations on server side, so it works even when the wiki browser view is not visible.
 */

import { WikiChannel } from '@/constants/channels';
import { WIKI_SAVE_TIMEOUT_MS } from '@/constants/wiki';
import type { WikiOperation } from '@memeloop/tiddlywiki';
import { type GuideScope, wikiGuide } from '@services/agentInstance/wikiExtensions/guide';
import type { WikiHookDescriptor, WikiToolDescriptor } from '@services/agentInstance/wikiExtensions/tools';
import { WikiToolHost, type WikiToolMode, type WikiToolResponse } from '@services/agentInstance/wikiExtensions/toolsWorker';
import path from 'node:path';
import type { ITiddlerFields, ITiddlyWiki, Tiddler } from 'tiddlywiki';
import { resolveFolderTiddlerStoragePath } from '../../wikiWorker/folderTiddlerLoader';
import { serializeTiddlerMutation, waitForTiddlerPersistence } from '../../wikiWorker/tiddlerPersistence';
import { type ChatBoundNote, type RelatedChatChange, wikiOperationScripts } from './scripts/common';

export type IWorkerWikiOperations = typeof wikiOperationsInWikiWorker.wikiOperationsInServer;

type WikiOperationFunction = (...arguments_: never[]) => unknown;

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
 * Similar to src/preload/wikiOperation.ts , but runs on the server side.
 */
export class WikiOperationsInWikiWorker {
  private wikiInstance!: ITiddlyWiki;
  private wikiTools?: WikiToolHost;
  private guides?: ReturnType<typeof wikiGuide>;
  private readonly pendingWikiOperationsInWikiWorkerRequests: Array<(value: void | PromiseLike<void>) => void> = [];

  setWikiInstance(wikiInstance: ITiddlyWiki, workspaceId?: string, mode?: WikiToolMode) {
    this.wikiInstance = wikiInstance;
    this.wikiTools = workspaceId ? new WikiToolHost(wikiInstance, workspaceId, mode) : undefined;
    this.guides = workspaceId ? wikiGuide(wikiInstance, workspaceId, mode) : undefined;
    this.pendingWikiOperationsInWikiWorkerRequests.forEach((resolve) => {
      resolve();
    });
  }

  private async waitForWikiOperationsInWikiWorkerAvailable() {
    if (this.wikiInstance !== undefined) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.pendingWikiOperationsInWikiWorkerRequests.push(resolve);
    });
  }

  private async executeTWJavaScriptWhenIdle(script: string): Promise<unknown> {
    await this.waitForWikiOperationsInWikiWorkerAvailable();
    return await new Promise((resolve, reject) => {
      setTimeout(() => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-call
          const result = new Function('$tw', script)(this.wikiInstance) as unknown;
          resolve(result);
        } catch (error_: unknown) {
          const error = error_ as Error;
          reject(error);
        }
      }, 1);
    });
  }

  // Main-process RPC only. The generic operation map is also accessible to renderers.
  public readonly listWikiGuides = async (scope: GuideScope) => this.guides?.list(scope);

  public readonly runWikiGuide = async (scope: GuideScope, operation: WikiOperation, input: Record<string, unknown>, revision: string) => {
    if (!this.guides) throw new Error('Wiki workspace is unavailable');
    return this.guides.run(scope, operation, input, revision);
  };

  public readonly wikiProviderPin = async (title: string, source: string) => this.wikiTools?.providerPin(title, source);

  public readonly transformWikiProvider = async (callId: string, pin: Parameters<WikiToolHost['transformProvider']>[1], input: unknown) => {
    const host = this.wikiTools;
    if (!host) throw new Error('wiki_provider_unavailable');
    const result = await host.transformProvider(callId, pin, input);
    if (host !== this.wikiTools) throw new Error('wiki_provider_changed');
    return result;
  };

  public readonly listWikiHooks = async (): Promise<WikiHookDescriptor[]> => this.wikiTools?.listHooks() ?? [];

  public readonly runWikiHook = async (callId: string, descriptor: WikiHookDescriptor, input: unknown): Promise<unknown> => {
    if (!this.wikiTools) throw new Error('Wiki hook workspace is unavailable');
    return await this.wikiTools.executeHook(callId, descriptor, input);
  };

  public readonly listWikiTools = async (): Promise<WikiToolDescriptor[]> => {
    await this.waitForWikiOperationsInWikiWorkerAvailable();
    return this.wikiTools?.list() ?? [];
  };

  public readonly runWikiTool = async (callId: string, descriptor: WikiToolDescriptor, input: Record<string, unknown>): Promise<WikiToolResponse> => {
    if (!this.wikiTools) throw new Error('Wiki tool workspace is unavailable');
    return await this.wikiTools.execute(callId, descriptor, input);
  };

  public readonly cancelWikiTool = async (callId: string) => {
    this.wikiTools?.cancel(callId);
  };

  public readonly wikiOperationsInServer = {
    [WikiChannel.setState]: async (stateKey: string, content: string) => {
      await this.executeTWJavaScriptWhenIdle(
        wikiOperationScripts[WikiChannel.setState](stateKey, content),
      );
    },
    [WikiChannel.addTiddler]: async (title: string, text: string, extraMeta = '{}', optionsString = '{}') => {
      await this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.addTiddler](title, text, extraMeta, optionsString));
    },
    [WikiChannel.getTiddlerText]: async (title: string) => {
      const tiddlerText: string = await (this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.getTiddlerText](title)) as Promise<string>);
      return tiddlerText;
    },
    [WikiChannel.getTiddler]: async (title: string) => {
      const tiddler: Tiddler = await (this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.getTiddler](title)) as Promise<Tiddler>);
      return tiddler;
    },
    [WikiChannel.runFilter]: async (filter: string, scope?: { wikiFolderLocation: string; excludedWikiFolderLocations: string[] }) => {
      if (scope) {
        await this.waitForWikiOperationsInWikiWorkerAvailable();
        const storagePath = resolveFolderTiddlerStoragePath(scope.wikiFolderLocation);
        const excludedPaths = scope.excludedWikiFolderLocations.map(resolveFolderTiddlerStoragePath);
        const isInside = (folder: string, file: string): boolean => {
          const relative = path.relative(folder, file);
          return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
        };
        const titles: string[] = [];
        const scopedWiki = new this.wikiInstance.Wiki({ enableIndexers: [] });
        for (const [title, info] of Object.entries(this.wikiInstance.boot.files)) {
          const filePath = info.filepath;
          if (!isInside(storagePath, filePath) || excludedPaths.some(folder => isInside(storagePath, folder) && isInside(folder, filePath))) continue;
          const tiddler = this.wikiInstance.wiki.getTiddler(title);
          if (tiddler) {
            titles.push(title);
            scopedWiki.addTiddler(tiddler);
          }
        }
        // Limit and sort operate on the mounted child's source. A scoped Wiki also
        // keeps source-resetting operators such as all[tiddlers] within that child.
        const results = scopedWiki.filterTiddlers(filter, undefined, scopedWiki.makeTiddlerIterator(titles));
        const allowed = new Set(titles);
        const filterErrorPrefix = `${this.wikiInstance.language.getString('Error/Filter', { variables: { title: '' } })}:`;
        return results.filter(title => allowed.has(title) || title.startsWith(filterErrorPrefix));
      }
      const filterResult: string[] = await (this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.runFilter](filter)) as Promise<string[]>);
      return filterResult;
    },
    [WikiChannel.searchNoteTitles]: (query: string, limit: number) =>
      this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.searchNoteTitles](query, limit)) as Promise<string[]>,
    [WikiChannel.chatBoundNotes]: (conversationId: string) =>
      this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.chatBoundNotes](conversationId)) as Promise<ChatBoundNote[]>,
    [WikiChannel.relatedChats]: async (title: string, change: RelatedChatChange) => {
      await this.waitForWikiOperationsInWikiWorkerAvailable();
      const instance = this.wikiInstance;
      return serializeTiddlerMutation(instance, title, async () => {
        const chats = await this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.relatedChats](title, change)) as string[];
        const revision = instance.wiki.getChangeCount(title);
        const persistence = await waitForTiddlerPersistence(instance, title, revision, Date.now() + WIKI_SAVE_TIMEOUT_MS);
        if (persistence === 'excluded') throw new Error('note_excluded_from_sync');
        return chats;
      });
    },
    [WikiChannel.getTiddlersAsJson]: async (filter: string) => {
      const filterResult: ITiddlerFields[] = await (this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.getTiddlersAsJson](filter)) as Promise<ITiddlerFields[]>);
      return filterResult;
    },
    [WikiChannel.setTiddlerText]: async (title: string, value: string) => {
      await this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.setTiddlerText](title, value));
    },
    [WikiChannel.renderWikiText]: async (content: string) => {
      const renderResult = await (this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.renderWikiText](content)) as Promise<string>);
      return renderResult;
    },
    [WikiChannel.dispatchEvent]: async (actionMessage: string) => {
      await this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.dispatchEvent](actionMessage));
    },
    [WikiChannel.invokeActionsByTag]: async (tag: string, data: Record<string, unknown>) => {
      await this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.invokeActionsByTag](tag, JSON.stringify(data)));
    },
    invokeActionString: async (title: string, data: Record<string, unknown>) => {
      await this.executeTWJavaScriptWhenIdle(wikiOperationScripts.invokeActionString(title, JSON.stringify(data)));
    },
    [WikiChannel.deleteTiddler]: async (title: string) => {
      await this.executeTWJavaScriptWhenIdle(wikiOperationScripts[WikiChannel.deleteTiddler](title));
    },
    // web only methods from src/services/wiki/wikiOperations/web.ts
    // are not included here. Only in `src/preload/wikiOperation.ts` which runs in browser side.
  };

  //  ██████  ██████  ███████ ██████   █████  ████████ ██  ██████  ███    ██ ███████
  // ██    ██ ██   ██ ██      ██   ██ ██   ██    ██    ██ ██    ██ ████   ██ ██
  // ██    ██ ██████  █████   ██████  ███████    ██    ██ ██    ██ ██ ██  ██ ███████
  // ██    ██ ██      ██      ██   ██ ██   ██    ██    ██ ██    ██ ██  ██ ██      ██
  //  ██████  ██      ███████ ██   ██ ██   ██    ██    ██  ██████  ██   ████ ███████
  public wikiOperation<OP extends keyof typeof this.wikiOperationsInServer>(
    operationType: OP,
    ...arguments_: Parameters<IWorkerWikiOperations[OP]>
  ): ReturnType<IWorkerWikiOperations[OP]> {
    if (typeof operationType !== 'string' || !Object.hasOwn(this.wikiOperationsInServer, operationType) || typeof this.wikiOperationsInServer[operationType] !== 'function') {
      throw new TypeError(`${operationType} gets no useful handler`);
    }
    if (!Array.isArray(arguments_)) {
      throw new TypeError(`${JSON.stringify((arguments_ as unknown) ?? '')} (${typeof arguments_}) is not a good argument array for ${operationType}`);
    }
    const operation = this.wikiOperationsInServer[operationType];
    return invokeWikiOperation(operation, arguments_);
  }
}

export const wikiOperationsInWikiWorker = new WikiOperationsInWikiWorker();

// electron-ipc-cat treats names containing "execute" as Observable streams.
export const wikiOperationRpc = {
  listWikiGuides: wikiOperationsInWikiWorker.listWikiGuides,
  runWikiGuide: wikiOperationsInWikiWorker.runWikiGuide,
  wikiOperation: wikiOperationsInWikiWorker.wikiOperation.bind(wikiOperationsInWikiWorker),
  wikiProviderPin: wikiOperationsInWikiWorker.wikiProviderPin,
  transformWikiProvider: wikiOperationsInWikiWorker.transformWikiProvider,
  listWikiHooks: wikiOperationsInWikiWorker.listWikiHooks,
  runWikiHook: wikiOperationsInWikiWorker.runWikiHook,
  listWikiTools: wikiOperationsInWikiWorker.listWikiTools,
  runWikiTool: wikiOperationsInWikiWorker.runWikiTool,
  cancelWikiTool: wikiOperationsInWikiWorker.cancelWikiTool,
};
