import type { FileSystemAdaptor } from '@services/wiki/plugin/watchFileSystemAdaptor/FileSystemAdaptor';
import { wikiOperationRpc, wikiOperationsInWikiWorker } from '@services/wiki/wikiOperations/executor/wikiOperationInServer';
import { handleUtilityProcessMessages } from 'electron-ipc-cat/host';
import { createRequire } from 'node:module';
import type { ITiddlyWiki } from 'tiddlywiki';

// Use the production IPC handler, adapting only Electron's MessageEvent envelope.
Object.defineProperty(process, 'parentPort', {
  value: {
    postMessage: (message: object) => process.send!(message),
    on: (_event: string, handler: (event: { data: unknown }) => void) =>
      process.on('message', data => {
        handler({ data });
      }),
  },
});
const { TiddlyWiki } = createRequire(__filename)('tiddlywiki') as { TiddlyWiki: () => ITiddlyWiki };
const tw = TiddlyWiki();
tw.boot.argv = [process.argv[2]];
const written = Promise.withResolvers<boolean>();
const release = Promise.withResolvers<boolean>();
handleUtilityProcessMessages({
  ...wikiOperationRpc,
  written: () => written.promise,
  release: () => {
    release.resolve(true);
  },
});
tw.boot.boot(() => {
  const adaptor = tw.syncadaptor as { saveTiddler(...parameters: Parameters<FileSystemAdaptor['saveTiddler']>): void };
  const save = adaptor.saveTiddler.bind(adaptor);
  adaptor.saveTiddler = (tiddler, callback, options) => {
    save(tiddler, (...result) => {
      if (tiddler.fields.title !== 'Output') {
        callback(...result);
        return;
      }
      written.resolve(true);
      void release.promise.then(() => {
        callback(...result);
      });
    }, options);
  };
  wikiOperationsInWikiWorker.setWikiInstance(tw, 'notes', 'persistent');
});
