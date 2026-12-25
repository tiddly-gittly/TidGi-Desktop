import { requireIdleChat } from '@services/agentBrowser/requireIdleChat';
import { withAgentTransaction } from '@services/database/agentTransaction';
import { AgentDefinitionEntity } from '@services/database/schema/agent';
import { ConversationWorkspaceChoiceEntity } from '@services/database/schema/conversationEditing';
import { WikiWorkflowBindingEntity as Binding } from '@services/database/schema/wikiWorkflowBinding';
import type { IWorkspaceService } from '@services/workspaces/interface';
import type { DataSource } from 'typeorm';
import type { DefinitionWorkflowSelection } from './interface';
import { localExecution, matchesBindingScope, wikiBindingScope } from './wikiWorkflowScope';
import { readWorkflowScope, workflowChoice } from './workflowChoices';

/** Select an approved MJS, without writing conversation metadata, prompts or tabs. */
export async function selectDefinitionWorkflow(
  database: DataSource,
  request: DefinitionWorkflowSelection,
  peerId: string,
  workspaces?: Pick<IWorkspaceService, 'get'>,
): Promise<void> {
  const { conversationId, tabId, expectedDefinitionId: definitionId, targetDefinitionId, workspaceId, workspaceName, currentKey, targetKey } = request;
  if (
    ![conversationId, definitionId, targetDefinitionId, currentKey, targetKey, peerId].every(value => typeof value === 'string' && value) ||
    typeof workspaceId !== 'string' || (tabId !== null && typeof tabId !== 'string')
  ) throw new Error('Invalid workflow selection');

  await withAgentTransaction(database, async manager => {
    const chat = await requireIdleChat(manager, tabId, conversationId, definitionId);
    if (chat.closed || chat.volatile || chat.preview || !await localExecution(manager, conversationId, peerId)) throw new Error('Conversation unavailable');
    const scope = await readWorkflowScope(manager, conversationId, workspaces);
    if ((scope.workspaceId ?? '') !== workspaceId || (workspaceName !== undefined && workspaceName !== scope.workspaceName)) {
      throw new Error('The conversation workspace has changed');
    }
    const persona = await manager.findOneBy(AgentDefinitionEntity, { id: definitionId });
    const target = await manager.findOneBy(AgentDefinitionEntity, { id: targetDefinitionId });
    const base = persona && await workflowChoice(persona, scope);
    const selected = target && await workflowChoice(target, scope);
    let saved = await wikiBindingScope(manager, conversationId);
    const row = await manager.findOneBy(Binding, { conversationId, definitionId, peerId });
    const bound = row && matchesBindingScope(row, saved) ? row.snapshot : undefined;
    if (!base || !selected || (bound?.key ?? base.key) !== currentKey || currentKey === targetKey || selected.key !== targetKey) {
      throw new Error('The workflow has changed; select it again');
    }
    if (selected.key === base.key) {
      await manager.delete(Binding, { conversationId });
      return;
    }
    // Keep the existing FK/cascade even for an unpinned conversation without a Wiki.
    if (saved.workspaceRevision === undefined) {
      await manager.insert(ConversationWorkspaceChoiceEntity, { conversationId, workspaceId: null, pinned: false });
      saved = await wikiBindingScope(manager, conversationId);
    }
    await manager.save(Binding, {
      conversationId,
      definitionId,
      definitionEventId: saved.definitionEventId,
      workspaceId: saved.workspaceId ?? '',
      workspaceRevision: saved.workspaceRevision,
      peerId,
      moduleName: `profile:${crypto.randomUUID()}`,
      snapshot: { profileId: targetDefinitionId, key: selected.key, label: selected.scriptName ?? selected.assistant },
      pinnedRun: null,
    });
  });
}
