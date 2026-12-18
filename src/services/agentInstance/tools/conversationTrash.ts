import { container } from '@services/container';
import { t } from '@services/libs/i18n/placeholder';
import serviceIdentifier from '@services/serviceIdentifier';
import { z } from 'zod/v4';
import type { IAgentInstanceService } from '../interface';
import { defineDesktopTool } from './defineToolDefinition';
import { createNativeModelToolDefinitions } from './nativeModelTools';

const tools = {
  conversation_trash: z.object({
    action: z.enum(['list', 'read', 'restore', 'purge']),
    conversationId: z.string().optional(),
    beforeCursor: z.string().optional(),
    expectedRevision: z.string().optional(),
  }).meta({ title: 'conversation_trash', description: t('ConversationHistory.TrashTool') }),
};

export const conversationTrashDefinition = defineDesktopTool({
  toolId: 'conversationTrash',
  displayName: t('ConversationHistory.Trash'),
  description: t('ConversationHistory.TrashTool'),
  configSchema: z.object({}),
  llmToolSchemas: tools,
  onProcessPrompts({ registerModelTool }) {
    for (const tool of createNativeModelToolDefinitions(tools)) registerModelTool(tool);
  },
  async onResponseComplete({ toolCall, executeToolCall }) {
    if (!toolCall?.found || toolCall.toolId !== 'conversation_trash') return;
    await executeToolCall('conversation_trash', async ({ action, conversationId, beforeCursor, expectedRevision }) => {
      const service = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
      const page = await service.listConversationsPage({
        query: { scope: 'trash', ...(conversationId && { conversationIds: [conversationId] }) },
        limit: 20,
        maxBytes: 64 * 1024,
        beforeCursor,
        expectedRevision,
      });
      if (page.reset) throw new Error('conversation_directory_changed');
      if (action === 'list') {
        const items = page.items.map(({ conversationId, title, lifecycle, lastMessagePreview }) => ({ conversationId, title, lifecycle, lastMessagePreview }));
        return { success: true, data: JSON.stringify({ items, revision: page.revision, next: page.hasMoreBefore ? page.endCursor : undefined }) };
      }
      if (!conversationId || page.items[0]?.conversationId !== conversationId) throw new Error('conversation_not_in_trash');
      if (action === 'read') {
        const messages = await service.getAgentStorageFullContentMessagePage(conversationId, { limit: 25, direction: 'backward', maxBytes: 64 * 1024 });
        return {
          success: true,
          data: JSON.stringify(
            messages.reset ? [] : messages.items.filter(message => !message.hidden && ['assistant', 'user'].includes(message.role))
              .map(({ messageId, role, content }) => ({ messageId, role, content })),
          ),
        };
      }
      if (action === 'restore') await service.restoreConversation(conversationId);
      if (action === 'purge') await service.purgeConversation(conversationId);
      return { success: true, data: JSON.stringify({ conversationId, action }) };
    });
  },
});
