import type { DesktopConversationListOptions } from '@services/agentInstance/interface';
import type { ConversationListPage, ConversationListPageSuccess } from 'memeloop';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface DesktopConversationDirectoryClient {
  list(options: DesktopConversationListOptions): Promise<ConversationListPage>;
  observe(listener: () => void): { unsubscribe(): void };
}

const desktopClient: DesktopConversationDirectoryClient = {
  async list(options) {
    const identity = await window.service.deviceNetwork.getLocalIdentity();
    return window.service.agentInstance.getAgentConversationListPage(identity.peerId, options);
  },
  observe(listener) {
    return window.observables.agentInstance.subscribeToConversationListUpdates().subscribe(listener);
  },
};

export type ConversationDirectoryView = 'otherDevices' | 'all' | 'trash';

export function useConversationDirectory(open: boolean, client = desktopClient, view: ConversationDirectoryView = 'all') {
  const [page, setPage] = useState<ConversationListPageSuccess>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const load = useCallback(async (cursor?: { beforeCursor?: string; afterCursor?: string; expectedRevision: string }) => {
    const current = ++generation.current;
    setLoading(true);
    setFailed(false);
    try {
      const options: DesktopConversationListOptions = { limit: 20, maxBytes: 256 * 1024 };
      if (view === 'trash') options.query = { scope: 'trash' };
      if (view === 'otherDevices') options.query = { createdOnOtherDevice: true };
      let result = await client.list({ ...options, ...cursor });
      if (current !== generation.current) return;
      if (result.reset) result = await client.list(options);
      if (current !== generation.current) return;
      if (result.reset) throw new Error('conversation_directory_reset');
      setPage(result);
    } catch {
      if (current === generation.current) setFailed(true);
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, [client, view]);

  useEffect(() => {
    if (!open) return;
    setPage(undefined);
    // The observable sends an initial invalidation, so subscribing also loads
    // the current page without a read/subscribe race.
    const subscription = client.observe(() => {
      void load();
    });
    return () => {
      generation.current++;
      subscription.unsubscribe();
    };
  }, [client, load, open]);

  return {
    page,
    loading,
    failed,
    refresh: () => load(),
    older: () => page?.endCursor ? load({ beforeCursor: page.endCursor, expectedRevision: page.revision }) : Promise.resolve(),
    newer: () => page?.startCursor ? load({ afterCursor: page.startCursor, expectedRevision: page.revision }) : Promise.resolve(),
  };
}
