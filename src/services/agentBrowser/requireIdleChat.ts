import { TabType } from '@/pages/Agent/types/tab';
import { AgentInstanceEntity } from '@services/database/schema/agent';
import { AgentBrowserTabEntity } from '@services/database/schema/agentBrowser';
import { AgentRunStateEntity } from '@services/database/schema/conversationEvent';
import { type EntityManager, In } from 'typeorm';
import { findSplitChatTab } from './findSplitChatTab';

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
