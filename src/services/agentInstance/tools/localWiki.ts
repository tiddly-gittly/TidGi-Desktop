import { WikiCreationMethod } from '@/constants/wikiCreation';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import { SupportedStorageServices } from '@services/types';
import type { IWikiService } from '@services/wiki/interface';
import { isWikiWorkspace, type IWorkspaceService, WorkspaceType } from '@services/workspaces/interface';
import type { IWorkspaceViewService } from '@services/workspacesView/interface';
import { lstat, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defaultWikiFolder } from './defaultWiki';

const creating = new Set<string>();

function checkProjectPath(folder: string) {
  const relative = path.relative(defaultWikiFolder, folder);
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) {
    throw new Error('Reserved default Wiki location.');
  }
}

async function entryAt(location: string) {
  return lstat(location).catch((error: unknown) => {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
  });
}

/** Import a clone in place. Only an empty existing directory may be initialized. */
async function prepareFolder(folder: string, signal?: AbortSignal) {
  const existing = await entryAt(folder);
  signal?.throwIfAborted();
  if (!existing) {
    await container.get<IWikiService>(serviceIdentifier.Wiki).copyWikiTemplate(path.dirname(folder), path.basename(folder));
    return WikiCreationMethod.Create;
  }
  if (!existing.isDirectory()) throw new Error('Wiki folder must be a real directory.');
  const info = path.join(folder, 'tiddlywiki.info');
  if ((await entryAt(info))?.isFile()) return WikiCreationMethod.LoadExisting;
  if ((await readdir(folder)).length) throw new Error('Wiki folder already exists and is not empty.');
  signal?.throwIfAborted();
  // The Desktop template copier requires a nonexistent destination. Never remove an existing folder to satisfy it.
  await mkdir(path.join(folder, 'tiddlers'));
  await writeFile(info, JSON.stringify({ description: path.basename(folder) }), { flag: 'wx' });
  return WikiCreationMethod.Create;
}

export async function createLocalWiki(destination: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const name = path.basename(destination);
  if (!name.trim() || (process.platform === 'win32' && /[:. ]$/u.test(name))) throw new Error('Invalid Wiki folder name.');
  checkProjectPath(destination);
  const workspaces = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
  const entries = await workspaces.getWorkspacesAsList();
  signal?.throwIfAborted();
  const folders = entries.filter(isWikiWorkspace).filter(item => item.workspaceType !== WorkspaceType.html);
  const registered = folders.find(item => path.relative(item.wikiFolderLocation, destination) === '');
  if (registered) return registered;
  const parentPath = path.dirname(destination);
  const parent = await realpath(parentPath).catch(async (error: unknown) => {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
    signal?.throwIfAborted();
    await mkdir(parentPath, { recursive: true });
    return realpath(parentPath);
  });
  const wikiFolderLocation = path.join(parent, name);
  checkProjectPath(wikiFolderLocation);
  const canonical = folders.find(item => path.relative(item.wikiFolderLocation, wikiFolderLocation) === '');
  if (canonical) return canonical;
  const key = process.platform === 'win32' ? wikiFolderLocation.toLowerCase() : wikiFolderLocation;
  if (creating.has(key)) throw new Error('Wiki creation is already in progress.');
  creating.add(key);
  try {
    signal?.throwIfAborted();
    const from = await prepareFolder(wikiFolderLocation, signal);
    const isNew = from === WikiCreationMethod.Create;
    signal?.throwIfAborted();
    const workspace = await workspaces.create({
      name,
      wikiFolderLocation,
      workspaceType: WorkspaceType.folder,
      storageService: SupportedStorageServices.local,
      port: 5212 + entries.length,
      isSubWiki: false,
      mainWikiID: null,
      tagNames: [],
      backupOnInterval: false,
      enableFileSystemWatch: false,
      readOnlyMode: false,
      tokenAuth: false,
      lastNodeJSArgv: [],
      gitUrl: null,
      // A clone may contain another machine's ID, sync policy and Git settings.
      // Keep discovery local and let the first actual read/write start its worker.
      ...(!isNew && { useTidgiConfig: false, hibernateWhenUnused: true }),
    });
    if (!isWikiWorkspace(workspace) || workspace.isSubWiki || path.relative(workspace.wikiFolderLocation, wikiFolderLocation) !== '') {
      throw new Error('Unexpected workspace registration.');
    }
    await container.get<IWorkspaceViewService>(serviceIdentifier.WorkspaceView).initializeWorkspaceView(workspace, {
      isNew,
      from,
      syncImmediately: false,
    });
    return workspace;
  } finally {
    creating.delete(key);
  }
}
