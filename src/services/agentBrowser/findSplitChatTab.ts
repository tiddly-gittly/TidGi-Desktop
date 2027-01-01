import { type TabItem, TabType } from '@/pages/Agent/types/tab';
import type { AgentBrowserTabEntity } from '@services/database/schema/agentBrowser';
import type { Repository } from 'typeorm';

/** Split children live in the parent row's JSON; save the parent after editing the child. */
export async function findSplitChild(repository: Repository<AgentBrowserTabEntity>, tabId: string) {
  for (const parent of await repository.find({ where: { tabType: TabType.SPLIT_VIEW, opened: true } })) {
    const children = parent.data?.childTabs as TabItem[] | undefined;
    const child = children?.find(tab => tab.id === tabId);
    if (child && children) return { parent, child, children };
  }
}

export async function findSplitChatTab(repository: Repository<AgentBrowserTabEntity>, tabId: string) {
  const nested = await findSplitChild(repository, tabId);
  if (nested?.child.type === TabType.CHAT) return { parent: nested.parent, chat: nested.child, children: nested.children };
}
