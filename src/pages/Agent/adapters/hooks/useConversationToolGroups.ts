import { CHAT_WIKI_REFRESH_INTERVAL_MS } from '@/constants/agent';
import { isEqual } from 'lodash';
import { useEffect, useState } from 'react';
import { auditTime, catchError, defer, distinctUntilChanged, EMPTY, filter, fromEvent, map, merge, of, startWith, switchMap } from 'rxjs';

/** Runtime discovery is separate from prompt persistence. Never reload the draft on a catalog change. */
export function useConversationToolGroups(agentId: string | undefined, definitionId: string) {
  const [catalog, setCatalog] = useState<{ agentId: string; definitionId: string; ids: string[] }>();
  useEffect(() => {
    setCatalog(undefined);
    const instances = window.service.agentInstance;
    if (!agentId || !instances?.getConversationToolGroups) return;

    const changes = window.observables?.agentInstance?.conversationWorkspaceChanged$;
    const wiki = window.observables?.wiki;
    // A workspace change invalidates both the group list and the previous Wiki subscription.
    const workspace = changes && wiki
      ? changes.pipe(
        filter(change => change.conversationId === agentId),
        startWith(undefined),
        switchMap(change => change ? of(change.workspaceId) : defer(() => instances.getConversationWorkspace(agentId)).pipe(catchError(() => of(null)))),
        distinctUntilChanged(),
        switchMap(workspaceId =>
          workspaceId
            ? defer(() => wiki.getWikiChangeObserver$(workspaceId)).pipe(auditTime(CHAT_WIKI_REFRESH_INTERVAL_MS), catchError(() => EMPTY), startWith(undefined))
            : of(undefined)
        ),
      )
      : of(undefined);
    const workflows = window.observables?.agentDefinition?.workflowChanged$?.pipe(filter(id => id === definitionId)) ?? EMPTY;
    const subscription = merge(workspace, workflows, fromEvent(window, 'focus')).pipe(
      switchMap(() =>
        defer(() => instances.getConversationToolGroups(agentId)).pipe(
          catchError((error: unknown) => {
            void window.service.native.log('warn', 'Could not load conversation tool groups', { agentId, error });
            return of<string[]>([]);
          }),
        )
      ),
      distinctUntilChanged<string[]>(isEqual),
      map(ids => ({ agentId, definitionId, ids })),
    ).subscribe(setCatalog);
    return () => {
      subscription.unsubscribe();
    };
  }, [agentId, definitionId]);
  return catalog && catalog.agentId === agentId && catalog.definitionId === definitionId ? catalog.ids : [];
}
