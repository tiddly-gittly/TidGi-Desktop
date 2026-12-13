import { Given, Then } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { insertConversationFixture } from '../supports/insertConversationFixture';
import { createToolTurnEvents } from '../supports/toolTurnFixture';
import type { ApplicationWorld } from './application';

Given(
  'the active packaged conversation contains {int} {string} tools and {string} conclusion',
  async function(this: ApplicationWorld, count: number, layout: string, mode: string) {
    assert(this.app && this.currentWindow);
    assert(count >= 20 && count <= 200);
    assert(layout === 'batch' || layout === 'sequential');
    assert(mode === 'with' || mode === 'without');
    const id = await this.currentWindow.evaluate(async () => {
      const agents = await window.service.agentInstance.getAgents(1, 20, { closed: false });
      if (agents.length !== 1) throw new Error('Expected one isolated conversation');
      return agents[0].id;
    });
    await insertConversationFixture(this.app, createToolTurnEvents(id, count, mode === 'with', layout));
  },
);

Then('the isolated conversation should retain only the user message {string}', async function(this: ApplicationWorld, expected: string) {
  assert(this.currentWindow);
  const history = await this.currentWindow.evaluate(async () => {
    const agents = await window.service.agentInstance.getAgents(1, 20, { closed: false });
    if (agents.length !== 1) throw new Error('Expected one isolated conversation');
    const messages: { role: string; content: string; turnId: string }[] = [];
    let cursor: string | undefined;
    let revision: string | undefined;
    for (let index = 0; index < 20; index++) {
      const page = await window.service.agentInstance.getAgentMessagePage(agents[0].id, {
        limit: 50,
        maxBytes: 256 * 1024,
        direction: 'forward',
        cursor,
        expectedRevision: revision,
      });
      if (page.reset) throw new Error('Unexpected conversation reset');
      messages.push(...page.items.map(message => ({ role: message.role, content: message.content, turnId: message.turnId })));
      if (!page.hasMoreAfter) return messages;
      if (!page.nextCursor || page.nextCursor === cursor) throw new Error('Pagination failed to advance');
      cursor = page.nextCursor;
      revision = page.revision;
    }
    throw new Error('Fixture exceeded bounded audit pages');
  });
  const users = history.filter(message => message.role === 'user');
  assert.deepEqual(users.map(message => message.content), [expected], 'Continuation must not append a synthetic user message');
  assert(history.filter(message => message.role === 'assistant').every(message => message.turnId === users[0].turnId), 'Continuation must remain in the original user turn');
});
