import { useUserInfoObservable } from '@/services/auth/hooks';
import { conversationLink } from '@/services/deepLink/conversationLink';
import { readMessageConversationSources, useConversationParticipantTargets } from '@memeloop/react-ui/chat';
import type { MemeLoopParticipant, MemeLoopParticipants } from '@memeloop/react-ui/chat';
import type { AgentRuntimeView, ConversationMessageListProjection } from 'memeloop';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createSecureBrowserUuid } from './createSecureBrowserUuid';
import { createDesktopAvatarThumbnail, pickDesktopAvatar } from './desktopAvatarUpload';
import { loadDesktopCanonicalMessage } from './DesktopMessageContent';
import { openDesktopToolConversation } from './openToolConversation';
import { useParticipantDraftStore } from './participantDraftStore';

export function desktopMessageSources(message: ConversationMessageListProjection): Array<{ id: string; name: string; messageId?: string }> {
  return [...readMessageConversationSources(message)];
}

export function useDesktopParticipants(conversationId: string, agent: AgentRuntimeView | null | undefined, messages: readonly ConversationMessageListProjection[]) {
  const { t } = useTranslation('agent');
  const user = useUserInfoObservable();
  const [sourceMetadata, setSourceMetadata] = useState<Record<string, AgentRuntimeView>>({});
  const { targets, observeConversation } = useConversationParticipantTargets();
  const observations = useRef(new Map<string, { release: () => void; updated: boolean; active: boolean }>());
  const sources = useMemo(() => [...new Set(messages.flatMap(message => desktopMessageSources(message).map(source => source.id)))].slice(0, 64), [messages]);
  const sourceKey = JSON.stringify([...new Set([conversationId, ...targets, ...sources])].slice(0, 65));
  useEffect(() => {
    const ids = JSON.parse(sourceKey) as string[];
    const wanted = new Set(ids);
    for (const [id, observation] of observations.current) {
      if (!wanted.has(id)) {
        observation.active = false;
        observation.release();
        observations.current.delete(id);
      }
    }
    setSourceMetadata(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => wanted.has(id))));
    for (const id of ids) {
      if (observations.current.has(id)) continue;
      const observation = { release: () => {}, updated: false, active: true };
      observations.current.set(id, observation);
      const subscription = window.observables.agentInstance.subscribeToAgentUpdates(id).subscribe({
        next: update => {
          if (!observation.active || !update) return;
          observation.updated = true;
          setSourceMetadata(previous => ({ ...previous, [id]: update }));
        },
        error: (error: unknown) => {
          void window.service.native.log('warn', 'Failed to observe participant metadata', { error });
        },
      });
      observation.release = () => {
        subscription.unsubscribe();
      };
      void window.service.agentInstance.getAgentMetadata(id).then(metadata => {
        if (observation.active && !observation.updated && metadata) setSourceMetadata(previous => ({ ...previous, [id]: metadata }));
      }).catch((error: unknown) => {
        void window.service.native.log('warn', 'Failed to resolve participant metadata', { error });
      });
    }
  }, [sourceKey]);
  useEffect(() => () => {
    for (const observation of observations.current.values()) {
      observation.active = false;
      observation.release();
    }
    observations.current.clear();
  }, []);
  const draft = useParticipantDraftStore(state => state.pending[conversationId]);
  const composerDraft = useMemo(() =>
    draft
      ? {
        ...draft,
        onApplied: () => {
          useParticipantDraftStore.getState().consume(conversationId, draft.requestId);
        },
      }
      : undefined, [
    conversationId,
    draft,
  ]);
  const participants = useMemo((): MemeLoopParticipants => {
    const liveAgent = sourceMetadata[conversationId] ?? agent;
    const identity = (id: string, name: string, avatarUrl?: string): MemeLoopParticipant => ({ id, conversationId: id, name, avatarUrl });
    const byMessageId: NonNullable<MemeLoopParticipants['byMessageId']> = Object.fromEntries(messages.flatMap(message => {
      const messageSources = desktopMessageSources(message);
      return messageSources.length
        ? [[
          message.messageId,
          messageSources.map(source => {
            const metadata = sourceMetadata[source.id];
            return { ...identity(source.id, metadata?.shortName || metadata?.name || source.name, metadata?.avatarUrl), messageId: source.messageId };
          }),
        ]]
        : [];
    }));
    return {
      user: { id: 'user:' + conversationId, conversationId, name: user?.userName || t('Chat.Participant.User'), editableAvatar: false },
      agent: identity(conversationId, liveAgent?.shortName || liveAgent?.name || t('Chat.Participant.Assistant'), liveAgent?.avatarUrl),
      byMessageId,
      byConversationId: Object.fromEntries(
        Object.entries(sourceMetadata).map(([id, metadata]) => [id, identity(id, metadata.shortName || metadata.name || id, metadata.avatarUrl)]),
      ),
      observeConversation,
      labels: {
        user: t('Chat.Participant.User'),
        agent: t('Chat.Participant.Assistant'),
        openProfile: name => t('Chat.Participant.Open', { name }),
        avatarActions: name => t('Chat.Participant.Actions', { name }),
        uploadAvatar: t('Chat.Participant.Upload'),
        generateAvatar: t('Chat.Participant.Generate'),
        copyName: t('Chat.Participant.CopyName'),
        copyConversationLink: t('Chat.Participant.CopyConversationLink'),
        copyMessageLink: t('Chat.Participant.CopyMessageLink'),
        copyMessage: t('Chat.Participant.CopyMessage'),
      },
      canOpen: participant => participant.id.startsWith('user:') || (participant.conversationId ?? participant.id) !== conversationId,
      onCopyMessageAction: async ({ action, messageId, text, signal }) => {
        signal.throwIfAborted();
        if (action === 'copy-conversation-link' || action === 'copy-message-link') {
          return navigator.clipboard.writeText(conversationLink(conversationId, action === 'copy-message-link' ? messageId : undefined));
        }
        if (action === 'copy-message' && text === undefined) {
          const message = messages.find(row => row.messageId === messageId && row.conversationId === conversationId);
          if (!message) throw new Error('agent_conversation_message_not_found');
          text = (await loadDesktopCanonicalMessage(message, signal))?.content;
        }
        signal.throwIfAborted();
        if (text === undefined) throw new Error('agent_conversation_message_not_found');
        await navigator.clipboard.writeText(text);
      },
      onOpen: async (participant, context) => {
        context.signal.throwIfAborted();
        if (participant.id.startsWith('user:')) {
          const test = await window.service.context.get('isTest');
          context.signal.throwIfAborted();
          await window.service.deepLink.openDeepLink((test ? 'tidgi-test' : 'tidgi') + '://preferences/wiki');
        } else await openDesktopToolConversation({ conversationId: participant.conversationId ?? participant.id, title: participant.name, messageId: participant.messageId });
      },
      uploadAvatar: async (participant, context) => {
        const file = await pickDesktopAvatar(context.signal);
        if (!file) return;
        const avatarUrl = await createDesktopAvatarThumbnail(file, context.signal);
        context.signal.throwIfAborted();
        const id = participant.conversationId ?? participant.id;
        await window.service.agentInstance.uploadAgentAvatar(id, avatarUrl);
        context.signal.throwIfAborted();
      },
      generateAvatar: async (participant, context) => {
        context.signal.throwIfAborted();
        const target = participant.conversationId ?? participant.id;
        const requestId = createSecureBrowserUuid();
        useParticipantDraftStore.getState().request({ requestId, conversationId: target, text: t('Chat.Participant.GeneratePrompt', { name: participant.name }) });
        try {
          if (target !== conversationId) await openDesktopToolConversation({ conversationId: target, title: participant.name });
        } catch (error) {
          useParticipantDraftStore.getState().consume(target, requestId);
          throw error;
        }
      },
    };
  }, [observeConversation, agent?.avatarUrl, agent?.name, agent?.shortName, conversationId, messages, sourceMetadata, t, user?.userName]);
  return { participants, composerDraft };
}
