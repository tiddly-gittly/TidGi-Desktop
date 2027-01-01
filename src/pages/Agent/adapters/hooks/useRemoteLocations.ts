import type { ConversationLocations } from '@services/agentInstance/interface';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface WikiPicker {
  workspaces: readonly { id: string; name: string }[];
  pickerWorkspaceId?: string | null;
  loading: boolean;
  unavailable?: boolean;
  select: (id: string | null) => Promise<void>;
}

type LocationChange = { folder: string | null } | { wiki: string | null };

/** Browsing a different device must not replace the execution device's catalog. */
export function useRemoteWikiCatalog(conversationId: string, peerId: string | undefined, values?: ConversationLocations) {
  const [attempt, setAttempt] = useState(0);
  const scope = useMemo(() => ({ conversationId, peerId, attempt }), [conversationId, peerId, attempt]);
  const [catalog, setCatalog] = useState<{ scope: typeof scope; wikis?: WikiPicker['workspaces'] }>();
  useEffect(() => {
    if (!peerId) return;
    let current = true;
    void window.service.agentInstance.listConversationWikis(conversationId, peerId).then(items => {
      if (current) setCatalog({ scope, wikis: items.map(({ workspaceId, title }) => ({ id: workspaceId, name: title.trim() || workspaceId })) });
    }).catch(() => {
      if (current) setCatalog({ scope });
    });
    return () => {
      current = false;
    };
  }, [conversationId, peerId, scope]);
  const wikis = catalog?.scope === scope ? catalog.wikis : undefined;
  const loading = !!peerId && catalog?.scope !== scope;
  const selectedId = peerId && values?.wiki?.nodeId === peerId ? values.wiki.workspaceId : null;
  // A project Wiki bound after discovery may be missing from the catalog.
  const workspaces = useMemo(() => {
    if (!wikis || !selectedId || wikis.some(item => item.id === selectedId)) return wikis ?? [];
    return [...wikis, { id: selectedId, name: selectedId.split(/[/\\]/u).filter(Boolean).at(-1) ?? selectedId }];
  }, [selectedId, wikis]);
  return {
    workspaces,
    pickerWorkspaceId: selectedId,
    loading,
    unavailable: !loading && !wikis,
    retry: () => {
      setAttempt(previous => previous + 1);
    },
  };
}

/** Keep remote IDs out of the local Wiki renderer, even for identical workspace IDs. */
export function useRemoteLocations(conversationId: string, peerId: string | undefined, offline: boolean, attachmentPeerId?: string) {
  const [attempt, setAttempt] = useState(0);
  const scope = useMemo(() => ({ conversationId, peerId, offline, attempt }), [conversationId, peerId, offline, attempt]);
  const [snapshot, setSnapshot] = useState<{ scope: typeof scope; values?: ConversationLocations }>();
  const [pending, setPending] = useState<{ scope: typeof scope; wiki: string | null }>();
  const [saveError, setSaveError] = useState<typeof scope>();
  const queue = useRef(Promise.resolve());
  const latest = useRef<Promise<void> | undefined>(undefined);
  const readRevision = useRef(0);
  const currentScope = useRef(scope);

  const refresh = useCallback(async () => {
    const revision = ++readRevision.current;
    try {
      const values = await window.service.agentInstance.getConversationLocations(conversationId);
      if (revision === readRevision.current) setSnapshot({ scope, values });
    } catch {
      if (revision === readRevision.current) setSnapshot({ scope });
    }
  }, [conversationId, scope]);

  useEffect(() => {
    currentScope.current = scope;
    const subscription = window.observables.agentInstance.conversationLocationsChanged$.subscribe(id => {
      if (id === conversationId) void refresh();
    });
    void refresh();
    return () => {
      readRevision.current++;
      subscription.unsubscribe();
    };
  }, [conversationId, refresh, scope]);

  const save = async (change: LocationChange, owner = peerId) => {
    const clearing = ('wiki' in change ? change.wiki : change.folder) === null;
    const available = owner === peerId ? !offline : owner === attachmentPeerId;
    if (!owner || currentScope.current !== scope || (!clearing && !available)) throw new Error('remote_location_unavailable');
    setSaveError(undefined);
    if ('wiki' in change && owner === peerId) setPending({ scope, wiki: change.wiki });
    // Keep the wheel responsive, but serialize IPC and never send a message
    // ahead of a pending location change. An older receipt cannot move the picker.
    const write = queue.current.then(async () => {
      await window.service.agentInstance.setConversationLocation(conversationId, owner, change);
      if (scope === currentScope.current) await refresh();
    });
    latest.current = write;
    queue.current = write.catch(() => undefined);
    try {
      await write;
    } catch (error) {
      if (latest.current === write && owner === peerId) setSaveError(scope);
      throw error;
    } finally {
      if (latest.current === write) {
        latest.current = undefined;
        setPending(undefined);
      }
    }
  };
  const waitForSave = useCallback(async () => {
    while (latest.current) {
      const write = latest.current;
      try {
        await write;
      } catch (error) {
        if (latest.current === undefined || latest.current === write) throw error;
      }
    }
  }, []);

  const values = snapshot?.scope === scope ? snapshot.values : undefined;
  const catalog = useRemoteWikiCatalog(conversationId, offline ? undefined : peerId, values);
  const loading = !offline && (catalog.loading || snapshot?.scope !== scope);
  const failed = !loading && (catalog.unavailable || !values);
  const picker: WikiPicker = {
    workspaces: catalog.workspaces,
    pickerWorkspaceId: pending?.scope === scope ? pending.wiki : catalog.pickerWorkspaceId,
    loading,
    unavailable: offline || failed,
    select: wiki => save({ wiki }),
  };
  return {
    picker,
    values,
    save,
    waitForSave,
    failed: !!peerId && (failed || saveError === scope),
    retry: () => {
      catalog.retry();
      setAttempt(previous => previous + 1);
    },
  };
}
