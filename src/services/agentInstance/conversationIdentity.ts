import { ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import type { ConversationEvent } from 'memeloop';
import { type DataSource, type EntityManager, In } from 'typeorm';

export function changedConversationIdentities(events: readonly ConversationEvent[]): string[] {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'metadataPatch') continue;
    const { title, shortName, avatar, definitionId, executionPeerId, instanceDelta, lifecycle } = event.patch;
    if ([title, shortName, avatar, definitionId, executionPeerId, instanceDelta, lifecycle].some(value => value !== undefined)) ids.add(event.conversationId);
  }
  return [...ids];
}

/** Read projected metadata winners without loading the event history. */
export async function hydrateConversationIdentity(dataSource: DataSource | EntityManager, conversationId: string) {
  const fields = await dataSource.getRepository(ConversationMetadataFieldEntity).find({ where: { conversationId, field: In(['shortName', 'executionPeerId']) } });
  const result: { shortName?: string; executionPeerId?: string } = {};
  for (const field of fields) {
    const value: unknown = JSON.parse(field.valueJson);
    if (typeof value === 'string' && (field.field === 'shortName' || field.field === 'executionPeerId')) result[field.field] = value;
  }
  return result;
}
