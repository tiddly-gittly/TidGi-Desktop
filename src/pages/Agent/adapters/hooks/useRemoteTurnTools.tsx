import type { MessageDetailLoader } from '@memeloop/react-ui/chat';
import { Button } from '@mui/material';
import type { ConversationMessageListProjection as Message } from 'memeloop';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { loadDesktopMessageDetail, remoteMessageClient } from '../DesktopMessageContent';

interface Turn {
  anchor: Message;
  rows: Message[];
  next?: string;
  loading?: boolean;
  failed?: boolean;
}

// Only one expanded remote turn is retained. Never write its tool rows into the
// replicated conversation or send a cursor from the desktop database to a peer.
export function useRemoteTurnTools(messages: readonly Message[], localId: string | undefined, localDetail: MessageDetailLoader) {
  const { t } = useTranslation('agent');
  const [turn, setTurn] = useState<Turn>();
  const pending = useRef<AbortController | undefined>(undefined);
  const close = useCallback(() => {
    pending.current?.abort();
    setTurn(undefined);
  }, []);
  useEffect(() => () => pending.current?.abort(), []);
  const anchors = useMemo(() => {
    const byTurn = new Map<string, Message>();
    const hasTools = new Set<string>();
    for (const row of messages) {
      if (row.role === 'tool' || row.metadata?.toolActivity) hasTools.add(row.turnId);
      if (row.role === 'assistant' && row.originNodeId && localId && row.originNodeId !== localId && row.content) byTurn.set(row.turnId, row);
    }
    for (const id of hasTools) byTurn.delete(id);
    return byTurn;
  }, [localId, messages]);
  useEffect(() => {
    if (turn && anchors.get(turn.anchor.turnId)?.messageId !== turn.anchor.messageId) close();
  }, [anchors, close, turn]);
  const load = async (anchor: Message, previous?: Turn) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const start = previous ?? { anchor, rows: [] };
    setTurn({ ...start, loading: true, failed: false });
    try {
      const { originNodeId, conversationId, turnId } = anchor;
      const page = await remoteMessageClient(originNodeId).getTurnDetail({
        conversationId,
        turnId,
        direction: 'forward',
        limit: 50,
        ...(start.next && { cursor: start.next }),
      }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (page.hasMoreAfter && (!page.nextCursor || page.nextCursor === start.next)) throw new Error('invalid_turn_cursor');
      const rows = page.items.filter(row =>
        row.conversationId === conversationId && row.turnId === turnId && row.messageId !== anchor.messageId &&
        (row.role === 'tool' || row.metadata?.toolActivity)
      );
      setTurn({ anchor, rows: [...start.rows, ...rows], next: page.hasMoreAfter ? page.nextCursor : undefined });
    } catch {
      if (!controller.signal.aborted) setTurn({ ...start, failed: true, loading: false });
    }
  };
  const expanded = useMemo(() => {
    if (!turn?.rows.length) return messages;
    const existing = new Set(messages.map(message => message.messageId));
    return messages.flatMap(row => row.messageId === turn.anchor.messageId ? [...turn.rows.filter(item => !existing.has(item.messageId)), row] : [row]);
  }, [messages, turn]);
  const detail = useCallback<MessageDetailLoader>((message, request) => {
    if (turn?.rows.some(row => row.messageId === message.messageId)) return loadDesktopMessageDetail(message, request, turn.anchor.originNodeId);
    return localDetail(message, request);
  }, [localDetail, turn]);
  const disclosure = (message: Message) => {
    const anchor = anchors.get(message.turnId);
    if (!anchor || anchor.messageId !== message.messageId) return null;
    const active = turn?.anchor.messageId === anchor.messageId ? turn : undefined;
    return (
      <div>
        {(!active || active.next || active.failed || active.loading) && (
          <Button size='small' disabled={active?.loading} onClick={() => void load(anchor, active)}>
            {active?.failed ? t('Chat.RemoteTools.Retry') : active?.next ? t('Chat.RemoteTools.More') : t('Chat.RemoteTools.Show')}
          </Button>
        )}
        {active && (
          <Button size='small' onClick={close}>
            {active.loading || active.failed || active.rows.length ? t('Chat.RemoteTools.Hide') : t('Chat.RemoteTools.Empty')}
          </Button>
        )}
      </div>
    );
  };
  return { messages: expanded, detail, disclosure };
}
