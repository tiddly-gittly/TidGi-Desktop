import { USER_DATA_FOLDER } from '@/constants/appPaths';
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const defaultWikiId = 'default';
export const defaultWikiFolder = path.join(USER_DATA_FOLDER, 'meme-loop-default-wiki');
const infoPath = path.join(defaultWikiFolder, 'tiddlywiki.info');
const notesPath = path.join(defaultWikiFolder, 'tiddlers');

export class EmptyDefaultWiki extends Error {}

async function verifyFolder() {
  if (
    !(await lstat(defaultWikiFolder)).isDirectory() || !(await lstat(notesPath)).isDirectory() ||
    !(await lstat(infoPath)).isFile()
  ) throw new Error('Expected a local default Wiki folder.');
}

/** Private data Wiki: never register a Desktop workspace, start a server or attach a browser view. */
async function openDefaultWiki(create: boolean) {
  const folder = await lstat(defaultWikiFolder).catch((error: unknown) => {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
  });
  if (!folder) {
    if (!create) return undefined;
    // Exclusive creation, not import: never turn an existing directory into the default Wiki.
    await mkdir(defaultWikiFolder);
    await mkdir(notesPath);
    await writeFile(infoPath, JSON.stringify({ description: 'TidGi MemeLoop agent Wiki' }), { flag: 'wx' });
  }
  await verifyFolder();
  const { bootWiki, openWikiFileSystem } = await import('@memeloop/tiddlywiki/node');
  const instance = await bootWiki({ path: defaultWikiFolder, filesystem: true });
  const files = openWikiFileSystem(instance, { watch: true });
  let writes = Promise.resolve();
  function mutate<T>(title: string, signal: AbortSignal | undefined, operation: () => Promise<T>) {
    const next = writes.then(async () => {
      if (title.startsWith('$:/')) throw new Error('The default Wiki only accepts ordinary notes.');
      await verifyFolder();
      signal?.throwIfAborted();
      return operation();
    });
    writes = next.then(() => {}, () => {});
    return next;
  }
  return {
    instance,
    refresh: () => files.refresh(),
    wiki: instance.wiki,
    save(title: string, text: string, fields: Record<string, unknown>, signal?: AbortSignal, previousText?: string) {
      return mutate(title, signal, async () => {
        const original = instance.wiki.getTiddler(title);
        if (previousText !== undefined && original?.fields.text !== previousText) throw new Error('Tiddler changed during patch.');
        const now = new Date();
        await files.save(
          new instance.Tiddler({
            type: 'text/vnd.tiddlywiki',
            created: original?.fields.created ?? now,
            ...(previousText === undefined ? fields : original?.fields),
            title,
            text,
            modified: now,
          }),
        );
      });
    },
    remove: (title: string, signal?: AbortSignal) => mutate(title, signal, () => files.remove(title)),
  };
}

let pending: ReturnType<typeof openDefaultWiki> | undefined;

/** Concurrent first writes share a boot. A missing read or a failed boot must not poison the cache. */
export async function resolveDefaultWiki(create: boolean) {
  for (;;) {
    const current = pending ??= openDefaultWiki(create);
    try {
      const result = await current;
      if (result) {
        await result.refresh();
        return result;
      }
    } catch (error) {
      if (current === pending) pending = undefined;
      throw error;
    }
    if (current === pending) pending = undefined;
    if (!create) throw new EmptyDefaultWiki('Tiddler not found in the empty default Wiki.');
  }
}
