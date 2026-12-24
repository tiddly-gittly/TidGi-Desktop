import { disabledDesktopAgentToolIds } from '@services/agentDefinition/frameworkConfig';
import { withAgentTransaction } from '@services/database/agentTransaction';
import { ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import { logger } from '@services/libs/log';
import type { AgentFrameworkConfig } from 'memeloop';
import { isConversationDisabledTools } from 'memeloop/conversation';
import type { DataSource, EntityManager } from 'typeorm';
import { appendLocalConversationEventsInTransaction } from './conversationEventStore';

/** Only the group IDs are portable. Prompts, plugin settings and approval rules stay local. */
export function conversationToolSelection(config?: AgentFrameworkConfig | null): string[] | undefined {
  if (!config) return undefined;
  const ids = [...disabledDesktopAgentToolIds({ ...config, plugins: config.plugins ?? [] })].sort();
  return ids.length || config.disabledTools !== undefined ? ids : undefined;
}

export async function saveConversationToolSelection(
  manager: EntityManager,
  conversationId: string,
  originNodeId: string,
  config?: AgentFrameworkConfig | null,
): Promise<void> {
  const disabledTools = conversationToolSelection(config);
  if (disabledTools === undefined) return;
  const previous = await manager.findOneBy(ConversationMetadataFieldEntity, { conversationId, field: 'disabledTools' });
  if (previous?.valueJson === JSON.stringify(disabledTools)) return;
  await appendLocalConversationEventsInTransaction(manager, [{
    kind: 'metadataPatch',
    eventId: `metadata:tools:${crypto.randomUUID()}`,
    conversationId,
    originNodeId,
    timestamp: Date.now(),
    patch: { disabledTools },
  }]);
}

/** Older clients recorded exclusions locally before the device identity was available to migrations. */
export async function publishLegacyToolSelections(database: DataSource, originNodeId: string): Promise<void> {
  let after = '';
  while (true) {
    const rows = await database.query<Array<{ id: string; ids: string }>>(
      `
      SELECT id, json_extract(agentFrameworkConfig, '$.disabledTools') AS ids FROM agent_instances AS chat
      WHERE id > ? AND volatile = 0 AND closed = 0
        AND NOT EXISTS (SELECT 1 FROM conversation_metadata_fields WHERE conversationId = chat.id AND field = 'disabledTools')
        AND CASE WHEN json_valid(agentFrameworkConfig) THEN json_type(agentFrameworkConfig, '$.disabledTools') = 'array' ELSE 0 END
      ORDER BY id LIMIT 100
    `,
      [after],
    );
    if (!rows.length) return;
    await withAgentTransaction(database, async manager => {
      for (const row of rows) {
        const disabledTools: unknown = JSON.parse(row.ids);
        if (!isConversationDisabledTools(disabledTools)) {
          logger.warn('Leaving an invalid legacy tool selection local', { conversationId: row.id });
          continue;
        }
        if (await manager.existsBy(ConversationMetadataFieldEntity, { conversationId: row.id, field: 'disabledTools' })) continue;
        await saveConversationToolSelection(manager, row.id, originNodeId, { disabledTools, prompts: [], plugins: [] });
      }
    });
    after = rows[rows.length - 1].id;
  }
}
