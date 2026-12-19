import { type IChatTab, TabType } from '@/pages/Agent/types/tab';
import type { WorkflowScope } from '@services/agentDefinition/interface';
import { arePromptConfigsEquivalent } from '@services/agentDefinition/promptConfigComparison';
import { matchesBindingScope, wikiBindingScope } from '@services/agentDefinition/wikiWorkflowScope';
import { readWorkflowScope, workflowChoices } from '@services/agentDefinition/workflowChoices';
import { isScopedWorkflow } from '@services/agentDefinition/workflowScope';
import { appendLocalConversationEventsInTransaction } from '@services/agentInstance/conversationEventStore';
import { withAgentTransaction } from '@services/database/agentTransaction';
import { AgentDefinitionEntity, AgentInstanceEntity } from '@services/database/schema/agent';
import { AgentBrowserTabEntity } from '@services/database/schema/agentBrowser';
import { AgentRunStateEntity } from '@services/database/schema/conversationEvent';
import { WikiWorkflowBindingEntity } from '@services/database/schema/wikiWorkflowBinding';
import type { IWorkspaceService } from '@services/workspaces/interface';
import type { AgentDefinition } from 'memeloop';
import { mergeAgentToolsIntoFrameworkConfig } from 'memeloop/tools';
import { type DataSource, type EntityManager, In } from 'typeorm';
import { findSplitChatTab } from './findSplitChatTab';

export interface SwitchChatAssistantRequest {
  /** Only a workflow selection from a conversation without a tab owner may pass null. */
  tabId: string | null;
  expectedConversationId: string;
  expectedDefinitionId: string;
  definitionId: string;
  workflow?: { currentKey: string; targetKey: string; scope: WorkflowScope };
}

export async function requireIdleChat(manager: EntityManager, tabId: string | null, conversationId: string, definitionId: string) {
  if (!conversationId || !definitionId) throw new Error('Conversation unavailable');
  if (tabId !== null) {
    if (!tabId) throw new Error('Missing conversation tab');
    const tabs = manager.getRepository(AgentBrowserTabEntity);
    const direct = await tabs.findOneBy({ id: tabId, opened: true, tabType: TabType.CHAT });
    const nested = direct ? undefined : await findSplitChatTab(tabs, tabId);
    const chat = direct?.data ?? nested?.chat;
    if (!chat || chat.agentId !== conversationId) throw new Error('The conversation tab has changed; reopen the prompt editor');
  }
  const previous = await manager.getRepository(AgentInstanceEntity).findOneBy({ id: conversationId });
  if (!previous || (tabId === null && (previous.closed || previous.volatile || previous.preview))) throw new Error('Conversation unavailable');
  if (previous.agentDefId !== definitionId) throw new Error('The assistant has changed; reopen the prompt editor');
  const activeRun = await manager.getRepository(AgentRunStateEntity).existsBy({
    conversationId,
    state: In(['accepted', 'queued', 'running']),
  });
  if (activeRun || previous.status.state === 'working') throw new Error('Wait for the current response to finish before switching assistants');
  return previous;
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
  return withAgentTransaction(dataSource, async manager => {
    const tabs = manager.getRepository(AgentBrowserTabEntity);
    if (request.tabId === null && !request.workflow) throw new Error('A tabless switch requires a workflow selection');
    const previous = await requireIdleChat(manager, request.tabId, request.expectedConversationId, request.expectedDefinitionId);
    if (previous.agentDefId === definition.id) return { agentId: previous.id, agentDefinitionId: definition.id };
    const oldDefinition = await manager.getRepository(AgentDefinitionEntity).findOneBy({ id: previous.agentDefId });
    const target = await manager.getRepository(AgentDefinitionEntity).findOneBy({ id: definition.id });
    if (!target) throw new Error('Assistant definition unavailable');
    if (!request.workflow && isScopedWorkflow(target)) throw new Error('Select workspace workflows from the conversation workflow picker');
    const binding = await manager.findOneBy(WikiWorkflowBindingEntity, { conversationId: previous.id });
    if (request.workflow) {
      // A now-invalid base can still leave for the global default. The trusted
      // choices check below must also match that exact recovery pair.
      if (
        request.workflow.currentKey !== 'out-of-scope' && binding?.definitionId === previous.agentDefId && binding.peerId === originNodeId &&
        matchesBindingScope(binding, await wikiBindingScope(manager, previous.id))
      ) {
        throw new Error('The workflow has changed; refresh the selector');
      }
      const { scope: expected, currentKey, targetKey } = request.workflow;
      const scope = await readWorkflowScope(manager, previous.id, workspaces);
      if (scope.workspaceId !== expected.workspaceId || (expected.workspaceName !== undefined && expected.workspaceName !== scope.workspaceName)) {
        throw new Error('The conversation workspace has changed');
      }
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
