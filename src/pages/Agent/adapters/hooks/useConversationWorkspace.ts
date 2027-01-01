import { CHAT_WIKI_REFRESH_INTERVAL_MS } from '@/constants/agent';
import { WikiChannel } from '@/constants/channels';
import { isWikiWorkspace, type IWikiWorkspace } from '@/services/workspaces/interface';
import { isFolderWikiWorkspace } from '@/services/workspaces/workspacePaths';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { auditTime } from 'rxjs';

export function wikiRenderer(peerId: string | null, workspaceId: string) {
  return async (text: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const html = await window.service.agentInstance.renderConversationWiki(peerId, workspaceId, text);
    signal.throwIfAborted();
    return html;
  };
}

export function useConversationWorkspace(conversationId: string, sourceWikiId?: string) {
  const [selection, setSelection] = useState<{ conversationId: string; workspaceId?: string | null; pending?: string | null }>();
  const [workspaces, setWorkspaces] = useState<IWikiWorkspace[]>([]);
  const [wikiRevision, setWikiRevision] = useState(0);
  const generation = useRef(0);
  const selectionQueue = useRef(Promise.resolve());
  const saves = useRef<{ revision: number; write?: Promise<void>; saved?: string | null }>({ revision: 0 });
  useEffect(() => {
    const current = ++generation.current;
    const state: typeof saves.current = { revision: 0 };
    saves.current = state;
    const canInitialize = () => generation.current === current && state.revision === 0;
    function confirm(workspaceId: string | null | undefined) {
      state.saved = workspaceId;
      setSelection({ conversationId, workspaceId });
    }
    let refreshRevision = 0;
    async function refreshWorkspaces() {
      const revision = ++refreshRevision;
      const available = await window.service.workspace.getWorkspacesAsList();
      const wikis = available.filter(isWikiWorkspace);
      if (generation.current === current && revision === refreshRevision) setWorkspaces(wikis.filter(workspace => !workspace.isSubWiki));
      return wikis;
    }
    const load = async () => {
      const [saved, wikis] = await Promise.all([
        window.service.agentInstance.getConversationWorkspace(conversationId),
        refreshWorkspaces(),
      ]);
      if (!canInitialize()) return;
      let workspaceId = saved;
      // Only "Ask AI" carries an explicit Wiki. A recently active Wiki is not
      // the source of a new chat, and a cleared choice must stay cleared.
      if (saved === undefined && sourceWikiId) {
        const source = wikis.find(wiki => wiki.id === sourceWikiId);
        const initial = source?.isSubWiki ? source.mainWikiID : source?.id;
        if (initial) workspaceId = await window.service.agentInstance.setConversationWorkspace(conversationId, initial, 'initial');
      }
      if (canInitialize()) confirm(workspaceId);
    };
    void load().catch((error: unknown) => {
      if (canInitialize()) confirm(undefined);
      void window.service.native.log('error', 'Failed to load conversation workspace', { error });
    });
    const subscription = window.observables.workspace.workspaces$.subscribe(value => {
      if (value && generation.current === current) {
        void refreshWorkspaces().catch((error: unknown) => {
          void window.service.native.log('warn', 'Failed to refresh conversation workspaces', { error });
        });
      }
    });
    subscription.add(window.observables.agentInstance.conversationWorkspaceChanged$.subscribe(change => {
      if (change.conversationId !== conversationId || generation.current !== current || state.write) return;
      const revision = ++state.revision;
      if (state.saved === undefined) {
        confirm(change.workspaceId);
        return;
      }
      if (change.workspaceId === state.saved) return;
      // Notifications carry no revision. A delayed echo and a change in another tab
      // look identical, so check the stored choice before replacing a settled one.
      void window.service.agentInstance.getConversationWorkspace(conversationId).then(saved => {
        if (generation.current === current && state.revision === revision) confirm(saved);
      }).catch((error: unknown) => {
        void window.service.native.log('warn', 'Failed to refresh conversation workspace', { error });
      });
    }));
    return () => {
      generation.current += 1;
      subscription.unsubscribe();
    };
  }, [conversationId, sourceWikiId]);

  const select = useCallback(async (next: string | null) => {
    const current = generation.current;
    const state = saves.current;
    const revision = ++state.revision;
    // Move the picker immediately, but don't rebind links, workflows or message
    // renderers to an intermediate Wiki while older IPC writes are draining.
    setSelection(previous => ({ conversationId, workspaceId: previous?.conversationId === conversationId ? previous.workspaceId : undefined, pending: next }));
    const write = selectionQueue.current.then(async () => {
      if (revision !== state.revision) return;
      try {
        state.saved = await window.service.agentInstance.setConversationWorkspace(conversationId, next);
      } finally {
        if (generation.current === current && state.revision === revision) {
          state.write = undefined;
          setSelection({ conversationId, workspaceId: state.saved });
        }
      }
    });
    state.write = write;
    selectionQueue.current = write.catch((error: unknown) => {
      void window.service.native.log('warn', 'Conversation workspace selection was not saved', { error });
    });
    await write;
  }, [conversationId]);
  const waitForSave = useCallback(async () => {
    const current = generation.current;
    const state = saves.current;
    // Use the actual write, not the rejection-swallowing serialization queue.
    // Keep following the newest choice if it changes while the send waits.
    while (state.write !== undefined) {
      const write = state.write;
      try {
        await write;
      } catch (error) {
        if (state.write === undefined || state.write === write) throw error;
      }
      if (generation.current !== current) throw new Error('conversation_changed');
    }
  }, []);
  const loading = selection?.conversationId !== conversationId;
  const workspaceId = loading ? undefined : selection.workspaceId;
  const pickerWorkspaceId = !loading && selection.pending !== undefined ? selection.pending : workspaceId;
  const selectedWorkspace = loading ? undefined : workspaces.find(workspace => workspace.id === workspaceId);
  const folderWorkspace = selectedWorkspace && isFolderWikiWorkspace(selectedWorkspace) ? selectedWorkspace : undefined;
  const folderWorkspaceId = folderWorkspace?.id;
  const hibernated = folderWorkspace?.hibernated;
  const renderWorkspaceId = hibernated ? undefined : folderWorkspaceId;
  useEffect(() => {
    if (folderWorkspaceId && hibernated) {
      void window.service.workspaceView.wakeUpWorkspaceView(folderWorkspaceId).catch((error: unknown) => {
        void window.service.native.log('warn', 'Could not start chat wiki', { error, workspaceId: folderWorkspaceId });
      });
    }
  }, [folderWorkspaceId, hibernated]);
  useEffect(() => {
    if (!renderWorkspaceId) return;
    const subscription = window.observables.wiki.getWikiChangeObserver$(renderWorkspaceId).pipe(auditTime(CHAT_WIKI_REFRESH_INTERVAL_MS)).subscribe({
      next: () => {
        setWikiRevision(revision => revision + 1);
      },
      error: (error: unknown) => {
        void window.service.native.log('warn', 'Chat wiki change subscription ended', { error });
      },
    });
    return () => {
      subscription.unsubscribe();
    };
  }, [renderWorkspaceId]);

  const renderHtml = useMemo(() => {
    if (!renderWorkspaceId) return wikiRenderer(null, folderWorkspaceId ?? 'default');
    return async (text: string, signal: AbortSignal) => {
      signal.throwIfAborted();
      const rendered = await window.service.wiki.wikiOperationInServer(WikiChannel.renderWikiText, renderWorkspaceId, [text]);
      signal.throwIfAborted();
      return rendered;
    };
  }, [renderWorkspaceId, folderWorkspaceId]);
  return { selectedWorkspace, pickerWorkspaceId, workspaces, loading, select, waitForSave, renderHtml, wikiRevision };
}
