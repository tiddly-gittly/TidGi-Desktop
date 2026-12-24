import { CONVERSATION_TITLE_INPUT_LENGTH } from '@/constants/agentStorage';
import { withAgentTransaction } from '@services/database/agentTransaction';
import { AgentInstanceEntity, AgentInstanceMessageEntity } from '@services/database/schema/agent';
import { ConversationTurnTombstoneEntity } from '@services/database/schema/conversationEvent';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import { waitForAIStreamResult } from '@services/externalAPI/waitForAIStreamResult';
import { type ConversationEventDraft, conversationIdentityPrompt, initialConversationTitle, parseConversationIdentity } from 'memeloop';
import type { DataSource, EntityManager } from 'typeorm';
import { conversationIdentityDraft, readConversationNames, writeConversationIdentity } from './conversationIdentity';

export { initialConversationTitle } from 'memeloop';

function titleInput(message: Pick<AgentInstanceMessageEntity, 'content' | 'metadata'>): string {
  // Wiki attachments can be prepended to the persisted message.
  const { content, metadata } = message;
  if (typeof metadata?.wikiContextPrefixLength === 'number') {
    return content.slice(metadata.wikiContextPrefixLength).trim().slice(0, CONVERSATION_TITLE_INPUT_LENGTH);
  }
  if (metadata?.wikiTiddlers && content.startsWith('[Wiki Entry from ')) {
    const end = '\n[End Wiki Entry]\n\n';
    const boundary = content.lastIndexOf(end);
    return boundary < 0 ? '' : content.slice(boundary + end.length).trim().slice(0, CONVERSATION_TITLE_INPUT_LENGTH);
  }
  return content.trim().slice(0, CONVERSATION_TITLE_INPUT_LENGTH);
}

/** Called before the first visible user message is projected, in the same transaction as its append. */
export async function initialTitleDraft(manager: EntityManager, draft: Extract<ConversationEventDraft, { kind: 'message' }>) {
  const { conversationId, originNodeId, message } = draft;
  if (message.role !== 'user' || message.hidden) return;
  if (await manager.existsBy(AgentInstanceMessageEntity, { conversationId, role: 'user', hidden: false })) return;

  const title = initialConversationTitle(titleInput(message));
  if (!title || await manager.existsBy(ConversationTurnTombstoneEntity, { conversationId, turnId: message.turnId })) return;
  const current = await readConversationNames(manager, conversationId);
  if (current.title?.eventId !== `metadata:create:${conversationId}`) return;

  // Creation can carry a custom title. Require both the projection and its winner to still match the persona.
  const instance = await manager.getRepository(AgentInstanceEntity).createQueryBuilder('instance')
    .innerJoin('instance.agentDefinition', 'definition', 'definition.name = instance.name')
    .select('instance.name', 'name')
    .where('instance.id = :conversationId AND instance.volatile = 0 AND instance.closed = 0', { conversationId })
    .getRawOne<{ name: string }>();
  if (!instance || instance.name === title || current.title.valueJson !== JSON.stringify(instance.name)) return;
  return conversationIdentityDraft(conversationId, originNodeId, { title }, 'initial');
}

export async function writeConversationTitle(
  manager: EntityManager,
  conversationId: string,
  originNodeId: string,
  title: string,
  shortName?: string,
): Promise<void> {
  await writeConversationIdentity(manager, conversationId, originNodeId, { title, ...(shortName && { shortName }) }, 'user');
}

/** Explicit user action only. Appending a message never requests a naming model. */
export async function generateConversationTitle(
  dataSource: DataSource,
  externalAPIService: IExternalAPIService,
  conversationId: string,
  originNodeId: string,
): Promise<boolean> {
  const instance = await dataSource.manager.findOneBy(AgentInstanceEntity, { id: conversationId });
  if (!instance || instance.volatile || instance.closed) return false;
  const previous = await readConversationNames(dataSource.manager, conversationId);
  const messages = dataSource.getRepository(AgentInstanceMessageEntity).createQueryBuilder('message')
    .leftJoin(ConversationTurnTombstoneEntity, 'deleted', 'deleted.conversationId = message.conversationId AND deleted.turnId = message.turnId')
    .where('message.conversationId = :conversationId AND message.role = :role AND message.hidden = 0', { conversationId, role: 'user' })
    .andWhere("deleted.turnId IS NULL AND trim(message.content) <> ''")
    .select(['message.content', 'message.metadata']).limit(1);
  const readMessage = async (direction: 'ASC' | 'DESC') => {
    const message = await messages.clone().orderBy('message.timestamp', direction).addOrderBy('message.lamportClock', direction)
      .addOrderBy('message.originNodeId', direction).addOrderBy('message.messageId', direction).getOne();
    return message ? titleInput(message) : '';
  };
  const opening = await readMessage('ASC');
  const latest = await readMessage('DESC');
  const input = latest || opening;
  if (!input) return false;

  const aiConfig = await externalAPIService.getAIConfig();
  const context = JSON.stringify(latest && opening && latest !== opening ? { opening, latest } : input);
  const generated = await waitForAIStreamResult(
    conversationIdentityPrompt(context),
    aiConfig,
    externalAPIService,
  );
  const identity = parseConversationIdentity(generated ?? '');
  const title = identity.title || initialConversationTitle(input);

  return withAgentTransaction(dataSource, async manager => {
    const current = await readConversationNames(manager, conversationId);
    if (current.title?.eventId !== previous.title?.eventId || current.shortName?.eventId !== previous.shortName?.eventId) return false;
    if (current.title?.valueJson === JSON.stringify(title) && !identity.shortName) return false;
    await writeConversationTitle(manager, conversationId, originNodeId, title, identity.shortName);
    return true;
  });
}
