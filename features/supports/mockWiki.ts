import assert from 'node:assert/strict';
import path from 'node:path';
import type { ApplicationWorld } from '../stepDefinitions/application';
import type { MockOpenAIServer } from './mockOpenAI';

export async function wikiWorkspaceId(world: ApplicationWorld, name: string): Promise<string> {
  const main = await world.getWindow('main');
  assert(main, 'Main window not found');
  const workspaces = await main.evaluate(async () => window.service.workspace.getWorkspacesAsList());
  const matches = workspaces.filter(workspace =>
    'wikiFolderLocation' in workspace && (workspace.name === name || (!workspace.name && path.basename(workspace.wikiFolderLocation) === name))
  );
  assert.equal(matches.length, 1, `Expected exactly one Wiki workspace named "${name}"`);
  return matches[0].id;
}

// Only expand explicit fixture slots. In particular, a missing ID in a negative
// test must reach the tool, not fail while queueing the provider's response.
export async function bindMockWikiWorkspace(rules: Parameters<MockOpenAIServer['addRules']>[0], resolveId: () => Promise<string>): Promise<void> {
  const slot = '{{wikiWorkspaceId}}';
  let id: string | undefined;
  for (const { toolCall } of rules) {
    if (!toolCall) continue;
    const input = toolCall.arguments;
    if ((toolCall.name.startsWith('wiki-') || toolCall.name.startsWith('tiddler-')) && input.workspaceId === slot) {
      id ??= await resolveId();
      input.workspaceId = id;
    }
    if (toolCall.name === 'run-tool-script' && typeof input.source === 'string' && input.source.includes(slot)) {
      id ??= await resolveId();
      const literal = JSON.stringify(id);
      input.source = input.source.replaceAll(slot, () => literal);
    }
  }
}

// Inspect the actual tool response sent back to the provider, independently of
// the canned assistant answer. Match its call ID even when history is present.
export function lastWikiSearch(request: ReturnType<MockOpenAIServer['getLastRequest']>, workspaceId: string, mode: 'filter' | 'vector') {
  assert(request, 'No AI request received');
  const message = request.messages.filter(item => item.role === 'tool').at(-1);
  assert(message?.tool_call_id && message.content, 'Missing Wiki tool result');
  const call = request.messages.flatMap(item => item.tool_calls ?? []).find(item => item.id === message.tool_call_id);
  assert(call, 'Unpaired Wiki tool result');
  assert.equal(call.function.name, 'tiddler-search');
  const input = JSON.parse(call.function.arguments) as { workspaceId: string; mode: string; threshold?: number };
  const result = JSON.parse(message.content) as { workspaceId: string; mode: string; tiddlers: Array<{ title: string; similarity?: number }> };
  for (const value of [input, result]) {
    assert.equal(value.workspaceId, workspaceId);
    assert.equal(value.mode, mode);
  }
  assert(Array.isArray(result.tiddlers), 'Expected a Wiki search result list');
  return { items: result.tiddlers, threshold: input.threshold };
}
