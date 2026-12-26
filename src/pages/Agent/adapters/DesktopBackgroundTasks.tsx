import { BackgroundTasks, type BackgroundTaskViewerClient } from '@memeloop/react-ui/agent';
import React from 'react';
import { openDesktopToolConversation } from './openToolConversation';

const client: BackgroundTaskViewerClient = {
  listBackgroundTasks: (conversationId, options) => window.service.agentInstance.listBackgroundTasks(conversationId, options),
  cancelBackgroundTask: (conversationId, taskId, revision) => window.service.agentInstance.cancelBackgroundTask(conversationId, taskId, revision),
};

export function DesktopBackgroundTasks({ conversationId, locale, source }: { conversationId: string; locale: string; source?: string }) {
  return (
    <BackgroundTasks
      client={client}
      conversationId={conversationId}
      locale={locale}
      source={source}
      onOpenChild={(id, title) => openDesktopToolConversation({ conversationId: id, title })}
    />
  );
}
