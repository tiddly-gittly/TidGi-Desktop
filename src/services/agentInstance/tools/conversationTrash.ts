import { container } from '@services/container';
import { t } from '@services/libs/i18n/placeholder';
import serviceIdentifier from '@services/serviceIdentifier';
import { z } from 'zod/v4';
import type { IAgentInstanceService } from '../interface';
import { defineDesktopTool } from './defineToolDefinition';

const selection = {
  conversationId: z.string().trim().min(1),
  expectedRevision: z.string().optional(),
};

const tools = {
  'conversation-trash': z.union([
    z.strictObject({
      action: z.literal('list'),
      ...selection,
      conversationId: selection.conversationId.optional(),
      beforeCursor: z.string().optional(),
    }),
    z.strictObject({
      action: z.enum(['read', 'restore']),
      ...selection,
    }),
  ]).meta({ title: 'conversation-trash', description: 'List, read or restore conversations in the recycle bin.' }),
};

export const conversationTrashDefinition = defineDesktopTool({
  toolId: 'conversationTrash',
  displayName: t('ConversationHistory.Trash'),
  description: t('ConversationHistory.TrashTool'),
  configSchema: z.object({}),
  llmToolSchemas: tools,
  async onResponseComplete({ toolCall, executeToolCall }) {
    if (!toolCall?.found || toolCall.toolId !== 'conversation-trash') return;
    await executeToolCall('conversation-trash', async input => {
      const { action, conversationId, expectedRevision } = input;
      const service = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
      const page = await service.listConversationsPage({
        query: { scope: 'trash', ...(conversationId && { conversationIds: [conversationId] }) },
        limit: 20,
        maxBytes: 64 * 1024,
        beforeCursor: action === 'list' ? input.beforeCursor : undefined,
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
      return { success: true, data: JSON.stringify({ conversationId, action }) };
    });
  },
});

/** A separate capability, not an action on the read/restore grant. */
export const conversationPurgeDefinition = defineDesktopTool({
  toolId: 'conversation-purge',
  displayName: 'Permanently delete a trashed conversation',
  description: 'Permanently remove one conversation that is already in the recycle bin.',
  configSchema: z.object({}),
  llmToolSchemas: {
    'conversation-purge': z.strictObject(selection).meta({
      title: 'conversation-purge',
      description: 'Irreversibly purge a trashed conversation. Requires explicit approval.',
    }),
  },
  async onResponseComplete({ toolCall, executeToolCall }) {
    if (!toolCall?.found || toolCall.toolId !== 'conversation-purge') return;
    await executeToolCall('conversation-purge', async ({ conversationId, expectedRevision }) => {
      const service = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
      const page = await service.listConversationsPage({
        query: { scope: 'trash', conversationIds: [conversationId] },
        limit: 1,
        maxBytes: 64 * 1024,
        expectedRevision,
      });
      if (page.reset) throw new Error('conversation_directory_changed');
      if (page.items[0]?.conversationId !== conversationId) throw new Error('conversation_not_in_trash');
      await service.purgeConversation(conversationId);
      return { success: true, data: JSON.stringify({ conversationId, purged: true }) };
    });
  },
});
