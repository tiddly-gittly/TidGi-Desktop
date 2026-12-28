// @vitest-environment node
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import { type ToolExecutionResult, toolSchemaToJsonSchema } from 'memeloop';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod/v4';
import { desktopBuiltinToolDefinitions } from '../builtinToolDefinitions';
import { wikiInvokeTiddlerDefinition } from '../wikiInvokeTiddler';

const toolId = 'wiki-invoke-tiddler';
const schema = wikiInvokeTiddlerDefinition.llmToolSchemas![toolId];
const main = { id: 'main', name: 'Wiki', wikiFolderLocation: '/main' };
const other = { ...main, id: 'other', wikiFolderLocation: '/other' };
const getWorkspacesAsList = vi.fn();
const getConversationWorkspace = vi.fn();
const rpc = vi.fn();

async function invoke(parameters: Record<string, unknown>, signal = new AbortController().signal) {
  let result: ToolExecutionResult | undefined;
  await wikiInvokeTiddlerDefinition.onResponseComplete!({
    toolCall: { found: true, toolId, parameters, toolCallId: 'call' },
    workflowContext: { agent: { id: 'chat' } },
    requestId: 'run',
    async executeToolCall(name: string, execute: (input: z.infer<typeof schema>, operation: AbortSignal) => Promise<ToolExecutionResult>) {
      expect(name).toBe(toolId);
      result = await execute(schema.parse(parameters), signal);
      return true;
    },
  } as never);
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  getWorkspacesAsList.mockResolvedValue([main, other]);
  getConversationWorkspace.mockResolvedValue(main.id);
  const services = new Map<unknown, unknown>([
    [serviceIdentifier.Workspace, { getWorkspacesAsList }],
    [serviceIdentifier.AgentInstance, { getConversationWorkspace }],
    [serviceIdentifier.Wiki, { wikiOperationInServer: rpc }],
  ]);
  vi.spyOn(container, 'get').mockImplementation(id => services.get(id));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('wiki-invoke-tiddler', () => {
  it('registers a separate Desktop capability, not a published action or a Wiki edit', () => {
    expect(desktopBuiltinToolDefinitions.filter(group => group.llmToolSchemas?.[toolId])).toEqual([wikiInvokeTiddlerDefinition]);
    expect(wikiInvokeTiddlerDefinition.toolId).toBe(toolId);
    expect(Object.keys(wikiInvokeTiddlerDefinition.llmToolSchemas!)).toEqual([toolId]);
    expect(toolSchemaToJsonSchema(schema)).toMatchObject({
      required: ['title'],
      additionalProperties: false,
      properties: { variables: { type: 'object', additionalProperties: { type: 'string' } } },
    });
  });

  it('dispatches the exact title and a string map to the selected worker, without JSON encoding', async () => {
    const title = ' Action "]] 中文 ';
    const variables = { message: 'line one\n"two"', count: '003', empty: '' };
    const signal = new AbortController().signal;
    expect(await invoke({ workspaceId: other.id, title, variables }, signal)).toEqual({
      success: true,
      data: JSON.stringify({ workspaceId: other.id, title, invoked: true }),
    });
    expect(getConversationWorkspace).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledExactlyOnceWith('invokeActionString', other.id, [title, variables], signal);
  });

  it('uses the conversation binding and an empty variable map when omitted', async () => {
    await invoke({ title: 'Action' });
    expect(getConversationWorkspace).toHaveBeenCalledWith('chat');
    expect(rpc).toHaveBeenCalledExactlyOnceWith('invokeActionString', main.id, ['Action', {}], expect.any(AbortSignal));
  });

  it.each([
    {},
    { title: '  ' },
    { title: 'Action', workspaceId: '' },
    { title: 'Action', workspaceName: 'Wiki' },
    { title: 'Action', variables: '{"count":"3"}' },
    { title: 'Action', variables: { count: 3 } },
    { title: 'Action', variables: { nested: {} } },
    { title: 'Action', variables: ['value'] },
    { title: 'Action', action: '<$action-setfield/>' },
  ])('rejects malformed or extra arguments before workspace access: %j', async input => {
    await expect(invoke(input)).rejects.toThrow();
    expect(getWorkspacesAsList).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('refuses read-only and sub-Wiki targets instead of running in their parent worker', async () => {
    getWorkspacesAsList.mockResolvedValue([{ ...main, readOnlyMode: true }, { ...other, isSubWiki: true, mainWikiID: main.id }]);
    for (const workspaceId of [main.id, other.id]) {
      await expect(invoke({ workspaceId, title: 'Action' })).rejects.toThrow('writable main Wiki');
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it('honors executor cancellation before dispatch', async () => {
    const reason = new Error('cancelled by host');
    await expect(invoke({ title: 'Action' }, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(rpc).not.toHaveBeenCalled();
  });
});
