import { type IChatTab, TabType } from '@/pages/Agent/types/tab';
import type { DefinitionWorkflowSelection, WorkflowScope } from '@services/agentDefinition/interface';
import { arePromptConfigsEquivalent } from '@services/agentDefinition/promptConfigComparison';
import { selectDefinitionWorkflow } from '@services/agentDefinition/selectWorkflow';
import { localExecution } from '@services/agentDefinition/wikiWorkflowScope';
import { readWorkflowScope, workflowChoices } from '@services/agentDefinition/workflowChoices';
import { isScopedWorkflow } from '@services/agentDefinition/workflowScope';
import { appendLocalConversationEventsInTransaction } from '@services/agentInstance/conversationEventStore';
import { withAgentTransaction } from '@services/database/agentTransaction';
import { AgentDefinitionEntity, AgentInstanceEntity } from '@services/database/schema/agent';
import { AgentBrowserTabEntity } from '@services/database/schema/agentBrowser';
import { WikiWorkflowBindingEntity } from '@services/database/schema/wikiWorkflowBinding';
import type { IWorkspaceService } from '@services/workspaces/interface';
import type { AgentDefinition } from 'memeloop';
import { mergeAgentToolsIntoFrameworkConfig } from 'memeloop/tools';
import type { DataSource } from 'typeorm';
import { requireIdleChat } from './requireIdleChat';

export { requireIdleChat };

export interface SwitchChatAssistantRequest {
  /** Only a workflow selection from a conversation without a tab owner may pass null. */
  tabId: string | null;
  expectedConversationId: string;
  expectedDefinitionId: string;
  definitionId: string;
  workflow?: { currentKey: string; targetKey: string; scope: WorkflowScope };
}

/** Legacy Desktop/Wiki callers used the assistant endpoint to select a script. */
export function workflowSelection(request: SwitchChatAssistantRequest): DefinitionWorkflowSelection | undefined {
  if (!request.workflow || request.workflow.currentKey === 'out-of-scope') return;
  const { currentKey, targetKey, scope } = request.workflow;
  return {
    tabId: request.tabId,
    conversationId: request.expectedConversationId,
    expectedDefinitionId: request.expectedDefinitionId,
    targetDefinitionId: request.definitionId,
    workspaceId: scope.workspaceId ?? '',
    workspaceName: scope.workspaceName,
    currentKey,
    targetKey,
  };
}

/** Change the existing conversation's binding, preserving its explicit instance overrides. */
export async function switchChatAssistant(
  dataSource: DataSource,
  request: SwitchChatAssistantRequest,
  definition: AgentDefinition,
  originNodeId: string,
  workspaces?: Pick<IWorkspaceService, 'get'>,
): Promise<{ agentId: string; agentDefinitionId: string }> {
  if (definition.id !== request.definitionId || !definition.name) throw new Error('Assistant definition unavailable');
  if (!request.expectedConversationId) throw new Error('Conversation unavailable');
  const selection = workflowSelection(request);
  if (selection) {
    await selectDefinitionWorkflow(dataSource, selection, originNodeId, workspaces);
    return { agentId: selection.conversationId, agentDefinitionId: selection.expectedDefinitionId };
  }
  return withAgentTransaction(dataSource, async manager => {
    const tabs = manager.getRepository(AgentBrowserTabEntity);
    if (request.tabId === null && !request.workflow) throw new Error('A tabless switch requires a workflow selection');
    const previous = await requireIdleChat(manager, request.tabId, request.expectedConversationId, request.expectedDefinitionId);
    if (!request.workflow && previous.agentDefId === definition.id) return { agentId: previous.id, agentDefinitionId: definition.id };
    const oldDefinition = await manager.getRepository(AgentDefinitionEntity).findOneBy({ id: previous.agentDefId });
    const target = await manager.getRepository(AgentDefinitionEntity).findOneBy({ id: definition.id });
    if (!target) throw new Error('Assistant definition unavailable');
    if (!request.workflow && isScopedWorkflow(target)) throw new Error('Select workspace workflows from the conversation workflow picker');
    const binding = await manager.findOneBy(WikiWorkflowBindingEntity, { conversationId: previous.id });
    if (request.workflow) {
      if (previous.closed || previous.volatile || previous.preview || !await localExecution(manager, previous.id, originNodeId)) throw new Error('Conversation unavailable');
      const { scope: expected, currentKey, targetKey } = request.workflow;
      const scope = await readWorkflowScope(manager, previous.id, workspaces);
      if (scope.workspaceId !== expected.workspaceId || (expected.workspaceName !== undefined && expected.workspaceName !== scope.workspaceName)) {
        throw new Error('The conversation workspace has changed');
      }
      // Legacy conversations that used a scoped definition as their identity
      // can only leave it for the global default, never inherit its grants.
      const choices = oldDefinition ? await workflowChoices([oldDefinition, target], previous.agentDefId, scope) : [];
      if (
        !choices.some(choice => choice.definitionId === previous.agentDefId && choice.key === currentKey) ||
        !choices.some(choice => choice.definitionId === target.id && choice.key === targetKey && !choice.unavailable)
      ) throw new Error('The workflow has changed; select it again');
    }
    if (binding) await manager.delete(WikiWorkflowBindingEntity, { conversationId: previous.id });
    // Older editors saved a full inherited template. Drop only an unchanged template copy;
    // genuinely customized configs remain explicit conversation overrides.
    if (
      previous.agentFrameworkConfig && oldDefinition && (
        arePromptConfigsEquivalent(previous.agentFrameworkConfig, oldDefinition.agentFrameworkConfig) ||
        arePromptConfigsEquivalent(previous.agentFrameworkConfig, mergeAgentToolsIntoFrameworkConfig(oldDefinition.agentFrameworkConfig, oldDefinition.agentTools))
      )
    ) {
      await manager.getRepository(AgentInstanceEntity).createQueryBuilder().update()
        .set({ agentFrameworkConfig: () => 'NULL' }).where('id = :id', { id: previous.id }).execute();
    }
    await appendLocalConversationEventsInTransaction(manager, [{
      kind: 'metadataPatch',
      eventId: `metadata:assistant:${crypto.randomUUID()}`,
      conversationId: previous.id,
      originNodeId,
      timestamp: Date.now(),
      patch: { definitionId: definition.id },
    }]);
    // Multiple open tabs may display the same conversation. Update only their cached binding.
    for (const tab of await tabs.find()) {
      let changed = false;
      if (tab.tabType === TabType.CHAT && tab.data?.agentId === previous.id) {
        tab.data.agentDefId = definition.id;
        changed = true;
      } else if (tab.tabType === TabType.SPLIT_VIEW) {
        for (const child of (tab.data?.childTabs ?? []) as IChatTab[]) {
          if (child.type === TabType.CHAT && child.agentId === previous.id) {
            child.agentDefId = definition.id;
            changed = true;
          }
        }
      }
      if (changed) await tabs.save(tab);
    }
    return { agentId: previous.id, agentDefinitionId: definition.id };
  });
}
