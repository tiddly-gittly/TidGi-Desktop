import { ConversationWorkspaceChoiceEntity } from '@services/database/schema/conversationEditing';
import { ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import type { WikiWorkflowBindingEntity } from '@services/database/schema/wikiWorkflowBinding';
import type { EntityManager } from 'typeorm';

/** Compare the actual persisted selections, including switches away and back during review. */
export async function wikiBindingScope(manager: EntityManager, conversationId: string) {
  const workspace = await manager.findOneBy(ConversationWorkspaceChoiceEntity, { conversationId });
  const definition = await manager.findOneBy(ConversationMetadataFieldEntity, { conversationId, field: 'definitionId' });
  return {
    workspaceId: workspace?.workspaceId,
    workspaceRevision: workspace?.revision,
    definitionEventId: definition?.eventId ?? null,
  };
}

export function matchesBindingScope(binding: WikiWorkflowBindingEntity, scope: Awaited<ReturnType<typeof wikiBindingScope>>) {
  return binding.workspaceId === (scope.workspaceId ?? '') && binding.workspaceRevision === scope.workspaceRevision &&
    binding.definitionEventId === scope.definitionEventId;
}

export async function localExecution(manager: EntityManager, conversationId: string, localPeerId: string) {
  const peer = await manager.findOneBy(ConversationMetadataFieldEntity, { conversationId, field: 'executionPeerId' });
  return !peer || JSON.parse(peer.valueJson) === localPeerId;
}
