import assert from 'node:assert/strict';
import { TabState, TabType } from '../../src/pages/Agent/types/tab';
import type { ApplicationWorld } from '../stepDefinitions/application';

/** Seed only the tagged scenario's isolated database; all acceptance actions remain ordinary UI steps. */
export async function seedDesktopCapabilityConversations(world: ApplicationWorld) {
  assert(world.currentWindow);
  await world.currentWindow.evaluate(async ({ chat, active }: { chat: TabType.CHAT; active: TabState.ACTIVE }) => {
    const original = await window.service.agentDefinition.getAgentDef('memeloop:general-assistant');
    if (!original) throw new Error('Default test profile missing');
    const definition = await window.service.agentDefinition.createAgentDef({
      ...original,
      id: 'e2e-desktop-capabilities',
      name: 'Desktop capability fixture',
      toolPolicy: {
        ...original.toolPolicy,
        ...(original.toolPolicy?.allowedTools && { allowedTools: [...new Set([...original.toolPolicy.allowedTools, 'spawnAgent'])] }),
        disabledTools: original.toolPolicy?.disabledTools?.filter(id => id !== 'spawnAgent'),
      },
    });
    const source = await window.service.agentInstance.createAgent(definition.id);
    await window.service.agentInstance.updateAgent(source.id, { name: 'Capability Source' });
    const recipients = [];
    for (const name of ['Capability Recipient Alpha', 'Capability Recipient Beta']) {
      const agent = await window.service.agentInstance.createAgent(definition.id);
      await window.service.agentInstance.updateAgent(agent.id, { name });
      recipients.push(agent.id);
    }
    const now = Date.now();
    const tab = await window.service.agentBrowser.addTab({
      id: 'e2e-capability-source',
      type: chat,
      state: active,
      title: 'Capability Source',
      agentId: source.id,
      agentDefId: definition.id,
      isPinned: true,
      createdAt: now,
      updatedAt: now,
    });
    await window.service.agentBrowser.setActiveTab(tab.id);
    for (const [index, id] of recipients.entries()) {
      await window.service.agentBrowser.addTab({
        id: index === 0 ? 'e2e-capability-alpha' : 'e2e-capability-beta',
        type: chat,
        state: 'inactive' as TabState.INACTIVE,
        title: index === 0 ? 'Capability Recipient Alpha' : 'Capability Recipient Beta',
        agentId: id,
        agentDefId: definition.id,
        isPinned: false,
        createdAt: now,
        updatedAt: now,
      });
    }
  }, { chat: TabType.CHAT, active: TabState.ACTIVE } as const);
}
