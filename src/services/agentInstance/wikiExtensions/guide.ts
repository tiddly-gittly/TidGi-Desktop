import { createWikiDirectory, createWikiModules, type WikiModuleTool, type WikiOperation } from '@memeloop/tiddlywiki';
import type { ITiddlyWiki } from 'tiddlywiki';
import { persistAction, type WikiToolMode } from './toolsWorker';

/** Disclosed modules are restricted to the session's already authorized tool catalog. */
export interface GuideScope {
  readOnly: boolean;
  modules: Array<Pick<WikiModuleTool, 'title' | 'name' | 'revision'>>;
  /** Set only by the bound desktop adapter, never by the caller's arguments. */
  promptName?: string;
}

export function wikiGuide(instance: ITiddlyWiki, workspaceId: string, mode: WikiToolMode = instance.syncer ? 'persistent' : 'memory') {
  const modules = createWikiModules(instance, workspaceId);
  const directory = (scope: GuideScope) => {
    const access = scope.readOnly || mode === 'readonly' ? 'read' : 'trusted';
    const allowed = new Map(scope.modules.map(tool => [tool.title, tool]));
    return createWikiDirectory({ instance, workspaceId, access }, {
      ...modules,
      listTools() {
        if (access === 'read' || !allowed.size) return [];
        return modules.listTools().filter(tool => {
          const entry = allowed.get(tool.title);
          return entry?.name === tool.name && entry.revision === tool.revision;
        });
      },
    });
  };
  return {
    list: (scope: GuideScope) => directory(scope).snapshot(),
    async run(scope: GuideScope, operation: WikiOperation, input: Record<string, unknown>, revision: string) {
      const invoke = () => directory(scope).execute(operation, input, revision, scope.promptName);
      if (operation !== 'wiki-run-action' || mode !== 'persistent') return invoke();
      if (!instance.syncer) throw new Error('Wiki filesystem syncer is unavailable');
      return persistAction(instance, invoke);
    },
  };
}
