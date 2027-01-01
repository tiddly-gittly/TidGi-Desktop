import { useEffect, useRef, useState } from 'react';

export function useConversationFolder(conversationId: string) {
  const revision = useRef(0);
  const [selection, setSelection] = useState<{ conversationId: string; folder: string | null }>();

  useEffect(() => {
    const initial = ++revision.current;
    const subscription = window.observables.agentInstance.conversationFolderChanged$.subscribe(change => {
      if (change.conversationId !== conversationId) return;
      // A notification supersedes an in-flight read or write receipt.
      revision.current++;
      setSelection(change);
    });
    void window.service.agentInstance.getConversationFolder(conversationId).then(folder => {
      if (initial === revision.current) setSelection({ conversationId, folder });
    }).catch((error: unknown) => {
      void window.service.native.log('warn', 'Failed to load conversation folder', { error });
    });
    return () => {
      revision.current++;
      subscription.unsubscribe();
    };
  }, [conversationId]);

  const folder = selection?.conversationId === conversationId ? selection.folder : undefined;
  const select = async (path: string | null) => {
    const current = ++revision.current;
    await window.service.agentInstance.setConversationFolder(conversationId, path);
    if (current === revision.current) setSelection({ conversationId, folder: path });
  };
  return { folder, select, available: folder !== undefined };
}
