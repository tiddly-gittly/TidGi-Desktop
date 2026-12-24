import { type TabItem, TabState, TabType } from '@/pages/Agent/types/tab';
import { AgentBrowserTabEntity } from '@services/database/schema/agentBrowser';
import type { EntityManager } from 'typeorm';

/** Discard chat tabs, including closed history, while preserving unrelated split panes. */
export async function removeConversationTabs(manager: EntityManager, conversationId: string) {
  const repository = manager.getRepository(AgentBrowserTabEntity);
  const tabs = await repository.createQueryBuilder('tab')
    .where(
      `(tab.tabType = :chat AND json_extract(tab.data, '$.agentId') = :id)
      OR (tab.tabType = :split AND EXISTS (SELECT 1 FROM json_each(tab.data, '$.childTabs') AS child
        WHERE json_extract(child.value, '$.agentId') = :id))`,
      { chat: TabType.CHAT, split: TabType.SPLIT_VIEW, id: conversationId },
    )
    .getMany();
  let removedActive = false;
  for (const tab of tabs) {
    if (tab.tabType === TabType.SPLIT_VIEW) {
      const children = (tab.data?.childTabs as TabItem[]).filter(child => child.type !== TabType.CHAT || child.agentId !== conversationId);
      if (children.length) {
        tab.data = { ...tab.data, childTabs: children };
        tab.title = children.map(child => child.title).join(' · ');
        await repository.save(tab);
        continue;
      }
    }
    removedActive ||= tab.opened && tab.state === TabState.ACTIVE;
    await repository.delete(tab.id);
  }
  if (removedActive) {
    const next = await repository.findOne({ where: { opened: true }, order: { position: 'ASC' } });
    if (next) await repository.update(next.id, { state: TabState.ACTIVE });
  }
}
