import { ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import type { DataSource } from 'typeorm';

/** Display-only hydration; the canonical metadata event owns the participant identity. */
export async function hydrateConversationShortName(dataSource: DataSource, conversationId: string): Promise<string | undefined> {
  const field = await dataSource.getRepository(ConversationMetadataFieldEntity).findOne({ where: { conversationId, field: 'shortName' } });
  if (!field) return undefined;
  const value: unknown = JSON.parse(field.valueJson);
  return typeof value === 'string' ? value : undefined;
}
