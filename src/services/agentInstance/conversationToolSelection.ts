import { ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import type { ToolPolicy } from 'memeloop';
import { isConversationDisabledTools } from 'memeloop/conversation';
import type { EntityManager } from 'typeorm';
import { appendLocalConversationEventsInTransaction } from './conversationEventStore';

/** Only group IDs are portable. An explicit empty list clears an earlier selection. */
export function conversationToolSelection(policy?: ToolPolicy | null): string[] | undefined {
  if (policy?.disabledTools === undefined) return undefined;
  const ids = policy.disabledTools;
  if (!Array.isArray(ids)) throw new Error('Invalid tool selection');
  const selection = [...new Set(ids)].sort();
  if (!isConversationDisabledTools(selection)) throw new Error('Invalid tool selection');
  return selection;
}

export async function saveConversationToolSelection(
  manager: EntityManager,
  conversationId: string,
  originNodeId: string,
  policy?: ToolPolicy | null,
): Promise<void> {
  const disabledTools = conversationToolSelection(policy);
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
