import { WikiChannel } from '@/constants/channels';
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiService } from '@services/wiki/interface';
import { isWikiWorkspace, type IWorkspaceService } from '@services/workspaces/interface';
import { WorkspaceType } from '@services/workspaces/workspaceType';
import type { IWorkspaceViewService } from '@services/workspacesView/interface';
import type { ToolInvocationContext } from 'memeloop';
import path from 'node:path';
import { defaultWikiFolder, defaultWikiId, resolveDefaultWiki } from './defaultWiki';

/** One literal value, even when it contains brackets, quotes, spaces or filter operators. */
export function wikiLiteral(value: string) {
  return `[[${encodeURIComponent(value)}]decodeuricomponent[]]`;
}

/** Parse the supplied filter separately so a trailing limit cannot close a broken expression. */
export function wikiSubfilter(expression: string) {
  return `${wikiLiteral(expression)} :map:flat[all[tiddlers]subfilter<currentTiddler>] +[!is[blank]]`;
}

export function isWikiFilterErrorTitle(title: string): boolean {
  return /^(?:Filter error|筛选器错误)\s*:/iu.test(title.trim());
}

export async function listWikiWorkspaces() {
  return (await container.get<IWorkspaceService>(serviceIdentifier.Workspace).getWorkspacesAsList() ?? []).filter(isWikiWorkspace);
}

type Wikis = Awaited<ReturnType<typeof listWikiWorkspaces>>;

function target(workspaces: Wikis, id: string, write: boolean) {
  const workspace = workspaces.find(item => item.id === id);
  if (!workspace) throw new Error('Wiki workspace not found. Use wiki-list to choose a workspaceId.');
  const worker = workspace.isSubWiki ? workspaces.find(item => item.id === workspace.mainWikiID && !item.isSubWiki) : workspace;
  if (!worker) throw new Error('Wiki workspace is unavailable.');
  if (worker.workspaceType === WorkspaceType.html || workspace.workspaceType === WorkspaceType.html) {
    throw new Error('These tools require a folder Wiki with a server worker.');
  }
  if (write && (workspace.readOnlyMode || workspace.isSubWiki)) {
    throw new Error('Writing requires a writable main Wiki workspace.');
  }
  return { workspace, worker };
}

// Multiple sub-Wikis share one server. A list request must never start it.
const waking = new Map<string, Promise<void>>();

async function resolveDesktopWorkspace(id: string, write: boolean, getBinding: () => Promise<string>, signal?: AbortSignal) {
  let workspaces = await listWikiWorkspaces();
  let { workspace, worker } = target(workspaces, id, write);
  const pending = waking.get(worker.id);
  if (pending || worker.hibernated || workspace.hibernated) {
    signal?.throwIfAborted();
    const workerId = worker.id;
    if (!pending) {
      const views = container.get<IWorkspaceViewService>(serviceIdentifier.WorkspaceView);
      waking.set(workerId, views.wakeUpWorkspaceView(workerId).finally(() => waking.delete(workerId)));
    }
    await waking.get(workerId);
    signal?.throwIfAborted();
    // Starting a server is asynchronous. Recheck the owner, scope and write permission before dispatch.
    if (await getBinding() !== id) throw new Error('Conversation Wiki changed while waking.');
    workspaces = await listWikiWorkspaces();
    const current = target(workspaces, id, write);
    if (
      current.worker.id !== workerId || current.worker.hibernated || current.workspace.hibernated ||
      current.worker.wikiFolderLocation !== worker.wikiFolderLocation || current.workspace.wikiFolderLocation !== workspace.wikiFolderLocation
    ) throw new Error('Wiki workspace is unavailable.');
    ({ workspace, worker } = current);
  }
  const workerId = worker.id;
  const scope = workspace.isSubWiki
    ? {
      wikiFolderLocation: workspace.wikiFolderLocation,
      excludedWikiFolderLocations: workspaces.filter(item => item.isSubWiki && item.mainWikiID === worker.id && item.id !== workspace.id)
        .map(item => item.wikiFolderLocation),
    }
    : undefined;
  signal?.throwIfAborted();
  return { workspace, workerId, scope, wiki: container.get<IWikiService>(serviceIdentifier.Wiki), privateWiki: undefined };
}

/** Never select by display name, sidebar order or whichever tab happens to be active. */
export async function resolveWiki(workspaceId?: string, invocation?: ToolInvocationContext, access: 'read' | 'write' | 'put' = 'read') {
  const signal = invocation?.signal;
  signal?.throwIfAborted();
  const conversationId = invocation?.conversationId;
  async function getBinding() {
    if (workspaceId !== undefined) return workspaceId;
    if (!conversationId) return defaultWikiId;
    return await container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance).getConversationWorkspace(conversationId) ?? defaultWikiId;
  }
  const id = await getBinding();
  signal?.throwIfAborted();
  if (id === defaultWikiId && (await listWikiWorkspaces()).some(item => path.relative(defaultWikiFolder, item.wikiFolderLocation) === '')) {
    throw new Error('The default Wiki directory is already registered as a Desktop workspace.');
  }
  const backend = id === defaultWikiId
    ? { workspace: { id, name: 'MemeLoop' }, privateWiki: await resolveDefaultWiki(access === 'put'), scope: undefined, wiki: undefined, workerId: undefined }
    : await resolveDesktopWorkspace(id, access !== 'read', getBinding, signal);
  if (backend.privateWiki && await getBinding() !== id) throw new Error('Conversation Wiki changed while starting.');
  signal?.throwIfAborted();
  const { privateWiki, wiki, workerId, scope } = backend;

  async function filter(expression: string) {
    signal?.throwIfAborted();
    const titles = privateWiki
      ? Array.from(privateWiki.wiki.filterTiddlers(expression))
      : await wiki.wikiOperationInServer(WikiChannel.runFilter, workerId, scope ? [expression, scope] : [expression], signal);
    signal?.throwIfAborted();
    const error = titles.find(isWikiFilterErrorTitle);
    if (error) throw new Error(`Invalid TiddlyWiki filter: ${error}. Use [title[Exact Title]] or [tag[Tag]].`);
    return titles;
  }

  // The worker's field API has no sub-Wiki scope. Only pass exact titles already
  // selected by the scoped filter, never the caller's original filter expression.
  async function fieldsFor(titles: string[]) {
    if (!titles.length) return [];
    signal?.throwIfAborted();
    if (privateWiki) {
      return titles.flatMap(title => {
        const note = privateWiki.wiki.getTiddler(title);
        return note ? [note.fields] : [];
      });
    }
    const rows = await wiki.wikiOperationInServer(WikiChannel.getTiddlersAsJson, workerId, [titles.map(wikiLiteral).join(' ')], signal);
    signal?.throwIfAborted();
    const selected = new Set(titles);
    return rows.filter(row => selected.has(row.title));
  }

  async function read(title: string) {
    const titles = scope ? await filter(wikiLiteral(title)) : [title];
    const [note] = await fieldsFor(titles);
    if (!note || note.title !== title) throw new Error('Tiddler not found in this Wiki.');
    return note;
  }

  return { ...backend, signal, filter, fieldsFor, read };
}
