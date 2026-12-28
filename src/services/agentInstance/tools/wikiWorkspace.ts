import { WikiChannel } from '@/constants/channels';
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiService } from '@services/wiki/interface';
import { isWikiWorkspace, type IWorkspaceService } from '@services/workspaces/interface';
import { WorkspaceType } from '@services/workspaces/workspaceType';
import type { ToolInvocationContext } from 'memeloop';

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

/** Never select by display name, sidebar order or whichever tab happens to be active. */
export async function resolveWiki(workspaceId?: string, invocation?: ToolInvocationContext, write = false) {
  const signal = invocation?.signal;
  signal?.throwIfAborted();
  const workspaces = await listWikiWorkspaces();
  let id = workspaceId;
  if (id === undefined) {
    const binding = invocation?.conversationId
      ? await container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance).getConversationWorkspace(invocation.conversationId)
      : undefined;
    // A null binding was explicitly cleared. Only a missing choice can use a sole Wiki.
    id = binding ?? (binding === undefined && workspaces.length === 1 ? workspaces[0].id : undefined);
    if (!id) throw new Error('Specify workspaceId from wiki-list-workspaces or bind a Wiki to this conversation.');
  }
  const workspace = workspaces.find(item => item.id === id);
  if (!workspace) throw new Error('Wiki workspace not found. Use wiki-list-workspaces to choose a workspaceId.');
  const worker = workspace.isSubWiki ? workspaces.find(item => item.id === workspace.mainWikiID && !item.isSubWiki) : workspace;
  if (!worker || worker.hibernated || workspace.hibernated) throw new Error('Wiki workspace is unavailable.');
  if (worker.workspaceType === WorkspaceType.html || workspace.workspaceType === WorkspaceType.html) {
    throw new Error('These tools require a folder Wiki with a server worker.');
  }
  if (write && (workspace.readOnlyMode || workspace.isSubWiki)) {
    throw new Error('Writing requires a writable main Wiki workspace.');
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
  const wiki = container.get<IWikiService>(serviceIdentifier.Wiki);

  async function filter(expression: string) {
    signal?.throwIfAborted();
    const titles = await wiki.wikiOperationInServer(WikiChannel.runFilter, workerId, scope ? [expression, scope] : [expression], signal);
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

  return { workspace, scope, wiki, signal, filter, fieldsFor, read };
}
