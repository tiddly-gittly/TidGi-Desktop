import { withAgentTransaction } from '@services/database/agentTransaction';
import { AgentInstanceEntity } from '@services/database/schema/agent';
import { ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import type { ConversationEvent, ConversationEventDraft, ConversationMeta } from 'memeloop';
import { isConversationDisabledTools } from 'memeloop/conversation';
import { type DataSource, type EntityManager, In } from 'typeorm';
import { appendLocalConversationEventsInTransaction } from './conversationEventStore';

export interface ConversationIdentityPatch {
  title?: string;
  shortName?: string;
}

export interface ConversationIdentityResult {
  updated: ConversationIdentityPatch;
  protectedFields: Array<keyof ConversationIdentityPatch>;
}

const toolEventPrefix = 'metadata:identity-tool:';

export async function readConversationNames(manager: EntityManager, conversationId: string) {
  const fields = await manager.findBy(ConversationMetadataFieldEntity, { conversationId, field: In(['title', 'shortName']) });
  return { title: fields.find(field => field.field === 'title'), shortName: fields.find(field => field.field === 'shortName') };
}

export function conversationIdentityDraft(
  conversationId: string,
  originNodeId: string,
  patch: ConversationIdentityPatch,
  source: 'user' | 'tool' | 'initial',
): ConversationEventDraft {
  // Paired executors also recognize this prefix as replaceable, unlike a manual rename.
  const prefix = source === 'user' ? 'metadata:title:' : source === 'initial' ? `${toolEventPrefix}initial:` : toolEventPrefix;
  return {
    kind: 'metadataPatch',
    eventId: prefix + crypto.randomUUID(),
    conversationId,
    originNodeId,
    timestamp: Date.now(),
    patch,
  };
}

export async function writeConversationIdentity(
  manager: EntityManager,
  conversationId: string,
  originNodeId: string,
  patch: ConversationIdentityPatch,
  source: 'user' | 'tool',
): Promise<void> {
  await appendLocalConversationEventsInTransaction(manager, [conversationIdentityDraft(conversationId, originNodeId, patch, source)]);
}

/** Only defaults and prior tool writes are replaceable. Check the winners inside the same transaction as the patch. */
export async function updateConversationIdentityFromTool(
  dataSource: DataSource,
  conversationId: string,
  originNodeId: string,
  input: ConversationIdentityPatch,
  signal: AbortSignal,
): Promise<ConversationIdentityResult> {
  return withAgentTransaction(dataSource, async manager => {
    signal.throwIfAborted();
    const instance = await manager.findOneBy(AgentInstanceEntity, { id: conversationId });
    if (!instance || instance.closed || instance.volatile) throw new Error('Conversation is unavailable for naming');
    const current = await readConversationNames(manager, conversationId);
    const updated: ConversationIdentityPatch = {};
    const protectedFields: ConversationIdentityResult['protectedFields'] = [];
    for (const field of ['title', 'shortName'] as const) {
      const value = input[field];
      if (value === undefined) continue;
      const winner = current[field];
      // Older manual and generated titles shared an event prefix. Treat unknown provenance as user-owned.
      const replaceable = winner
        ? winner.eventId === `metadata:create:${conversationId}` || winner.eventId.startsWith(toolEventPrefix)
        : field === 'shortName';
      if (!replaceable || (field === 'title' && winner?.valueJson !== JSON.stringify(instance.name))) {
        protectedFields.push(field);
      } else if (winner?.valueJson !== JSON.stringify(value)) {
        updated[field] = value;
      }
    }
    signal.throwIfAborted();
    if (Object.keys(updated).length) await writeConversationIdentity(manager, conversationId, originNodeId, updated, 'tool');
    return { updated, protectedFields };
  });
}

export function changedConversationIdentities(events: readonly ConversationEvent[]): string[] {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'metadataPatch') continue;
    // Location-only changes have dedicated observers and do not invalidate tabs or the message timeline.
    const { title, shortName, avatar, definitionId, executionPeerId, disabledTools, instanceDelta, lifecycle } = event.patch;
    if ([title, shortName, avatar, definitionId, executionPeerId, disabledTools, instanceDelta, lifecycle].some(value => value !== undefined)) ids.add(event.conversationId);
  }
  return [...ids];
}

/** Read projected metadata winners without loading the event history. */
export async function hydrateConversationIdentity(dataSource: DataSource | EntityManager, conversationId: string) {
  const fields = await dataSource.getRepository(ConversationMetadataFieldEntity).find({
    where: { conversationId, field: In(['shortName', 'executionPeerId', 'disabledTools', 'folder', 'wiki', 'resources']) },
  });
  const result: Pick<ConversationMeta, 'shortName' | 'executionPeerId' | 'disabledTools' | 'folder' | 'wiki' | 'resources'> = {};
  for (const field of fields) {
    const value: unknown = JSON.parse(field.valueJson);
    if (field.field === 'disabledTools' && isConversationDisabledTools(value)) result.disabledTools = value;
    if (field.field === 'folder') result.folder = value as ConversationMeta['folder'];
    if (field.field === 'wiki') result.wiki = value as ConversationMeta['wiki'];
    if (field.field === 'resources') result.resources = value as ConversationMeta['resources'];
    if (typeof value === 'string' && (field.field === 'shortName' || field.field === 'executionPeerId')) result[field.field] = value;
  }
  return result;
}
