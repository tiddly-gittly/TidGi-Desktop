import { type IChatTab, TabType } from '@/pages/Agent/types/tab';
import { arePromptConfigsEquivalent } from '@services/agentDefinition/promptConfigComparison';
import { appendLocalConversationEventsInTransaction } from '@services/agentInstance/conversationEventStore';
import { withAgentTransaction } from '@services/database/agentTransaction';
import { AgentDefinitionEntity, AgentInstanceEntity } from '@services/database/schema/agent';
import { AgentBrowserTabEntity } from '@services/database/schema/agentBrowser';
import { AgentRunStateEntity } from '@services/database/schema/conversationEvent';
import type { AgentDefinition } from 'memeloop';
import { mergeAgentToolsIntoFrameworkConfig } from 'memeloop/tools';
import { type DataSource, In } from 'typeorm';
import { findSplitChatTab } from './findSplitChatTab';

export interface SwitchChatAssistantRequest {
  tabId: string;
  expectedConversationId: string;
  expectedDefinitionId: string;
  definitionId: string;
}

/** Change the existing conversation's binding, preserving its explicit instance overrides. */
export async function switchChatAssistant(
  dataSource: DataSource,
  request: SwitchChatAssistantRequest,
  definition: AgentDefinition,
  originNodeId: string,
): Promise<{ agentId: string; agentDefinitionId: string }> {
  if (definition.id !== request.definitionId || !definition.name) throw new Error('Assistant definition unavailable');
  return withAgentTransaction(dataSource, async manager => {
    const tabs = manager.getRepository(AgentBrowserTabEntity);
    const direct = await tabs.findOneBy({ id: request.tabId, opened: true, tabType: TabType.CHAT });
    const nested = direct ? undefined : await findSplitChatTab(tabs, request.tabId);
    const chat = direct?.data ?? nested?.chat;
    if (!chat || chat.agentId !== request.expectedConversationId) throw new Error('The conversation tab has changed; reopen the prompt editor');
    const previous = await manager.getRepository(AgentInstanceEntity).findOneBy({ id: request.expectedConversationId });
    if (!previous) throw new Error('Conversation unavailable');
    if (previous.agentDefId !== request.expectedDefinitionId) throw new Error('The assistant has changed; reopen the prompt editor');
    if (previous.agentDefId === definition.id) return { agentId: previous.id, agentDefinitionId: definition.id };
    const activeRun = await manager.getRepository(AgentRunStateEntity).existsBy({
      conversationId: previous.id,
      state: In(['accepted', 'queued', 'running']),
    });
    if (activeRun || previous.status.state === 'working') throw new Error('Wait for the current response to finish before switching assistants');
    const oldDefinition = await manager.getRepository(AgentDefinitionEntity).findOneBy({ id: previous.agentDefId });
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
