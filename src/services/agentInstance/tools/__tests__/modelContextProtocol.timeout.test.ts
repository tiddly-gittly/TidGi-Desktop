// @vitest-environment node
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { desktopToolDefaults } from '@services/agentDefinition/desktopToolDefaults';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupMCPClient, mcpDefinition, ModelContextProtocolParameterSchema } from '../modelContextProtocol';

const createTransport = vi.hoisted(() => {
  vi.resetModules();
  return vi.fn();
});

// Vitest aliases every SDK import to one stub. Exercise the installed Client's
// real request timers and notifications, replacing only the wire transport.
vi.mock('@modelcontextprotocol/sdk/client', async () => {
  const { createRequire } = await import('node:module');
  const sdk = createRequire(import.meta.url)('@modelcontextprotocol/sdk/client') as typeof import('@modelcontextprotocol/sdk/client');
  return { Client: sdk.Client, StdioClientTransport: createTransport, StreamableHTTPClientTransport: createTransport };
});

vi.mock('@services/container', () => ({
  container: { get: () => ({ get: (key: string) => ({ mcpServerEnabled: true, mcpServerPort: 28285, mcpServerRequireToken: false })[key] }) },
}));

const agent = { id: 'mcp-timeouts', agentDefId: 'memeloop:general-assistant' };
const external = { command: 'test-server' };
type PromptContext = Parameters<NonNullable<typeof mcpDefinition.onProcessPrompts>>[0];
type ResponseContext = Parameters<NonNullable<typeof mcpDefinition.onResponseComplete>>[0];

function setup(input: unknown = external, pauseAt = 'tools/call', serverToolName = 'slow') {
  const controller = new AbortController();
  const workflowContext = { agent, operationSignal: controller.signal };
  const config = ModelContextProtocolParameterSchema.parse(input);
  const registerModelTool = vi.fn();
  const addToolResult = vi.fn();
  const executed = vi.fn();
  const yieldToSelf = vi.fn();
  const sent: JSONRPCMessage[] = [];
  const transport: Transport = {
    start: async () => {},
    close: vi.fn(async () => transport.onclose?.()),
    send: async message => {
      sent.push(message);
      if (!('id' in message) || !('method' in message) || message.method === pauseAt) return;
      const result = message.method === 'initialize'
        ? { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
        : { tools: [{ name: serverToolName, inputSchema: { type: 'object' } }] };
      transport.onmessage?.({ jsonrpc: '2.0', id: message.id, result });
    },
  };
  createTransport.mockImplementation(function() {
    return transport;
  });
  const discover = () =>
    mcpDefinition.onProcessPrompts!({
      workflowContext,
      config,
      registerModelTool,
    } as unknown as PromptContext);
  const invoke = (signal = controller.signal, parameters = config) =>
    mcpDefinition.onResponseComplete!({
      config: parameters,
      workflowContext: { agent, operationSignal: signal },
      toolCall: { found: true, toolId: `mcp-server-${serverToolName}`, parameters: {} },
      addToolResult,
      hooks: { toolExecuted: { promise: executed } },
      yieldToSelf,
    } as unknown as ResponseContext);
  const activeCall = () => {
    const call = sent.findLast(message => 'method' in message && message.method === 'tools/call');
    if (!call || !('id' in call) || call.id === undefined || !('method' in call)) throw new Error('Missing tools/call');
    return { id: call.id, progressToken: call.params?._meta?.progressToken };
  };
  const reply = () => {
    transport.onmessage?.({ jsonrpc: '2.0', id: activeCall().id, result: { content: [{ type: 'text', text: 'done' }] } });
  };
  return { controller, discover, invoke, registerModelTool, addToolResult, executed, yieldToSelf, sent, transport, activeCall, reply };
}

describe('MCP request lifetime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    createTransport.mockReset();
  });

  afterEach(async () => {
    await cleanupMCPClient(agent.id);
    vi.useRealTimers();
  });

  it('removes only the host prefix when routing a vendor tool back to MCP', async () => {
    const test = setup(external, 'tools/call', 'read_file');
    await test.discover();
    expect(test.registerModelTool).toHaveBeenCalledWith(expect.objectContaining({ name: 'mcp-server-read_file' }), { scriptCallable: true });
    const pending = test.invoke();
    expect(test.sent.at(-1)).toMatchObject({ method: 'tools/call', params: { name: 'read_file' } });
    test.reply();
    await pending;
    expect(test.addToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'mcp-server-read_file', result: 'done' }));
  });

  it.each(['external', 'builtin'])('allows %s calls to finish past the desktop and SDK defaults', async kind => {
    const input = kind === 'builtin' ? desktopToolDefaults().options?.mcpClient : external;
    expect(input).toBeDefined();
    const test = setup(input);
    await test.discover();
    expect(test.registerModelTool).toHaveBeenCalledWith(expect.objectContaining({ name: 'mcp-server-slow' }), { scriptCallable: true });
    const pending = test.invoke();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(test.addToolResult).not.toHaveBeenCalled();
    expect(test.transport.close).not.toHaveBeenCalled();
    test.reply();
    await pending;
    expect(test.addToolResult).toHaveBeenCalledWith(expect.objectContaining({ result: 'done', isError: false }));
    expect(test.yieldToSelf).toHaveBeenCalledOnce();
  });

  it('renews the SDK idle timer on progress without a total deadline', async () => {
    const test = setup();
    await test.discover();
    const pending = test.invoke();
    const { progressToken } = test.activeCall();
    expect(progressToken).toBeDefined();
    await vi.advanceTimersByTimeAsync(2_147_483_646);
    test.transport.onmessage?.({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: 1 } });
    await vi.advanceTimersByTimeAsync(10_000);
    test.reply();
    await pending;
    expect(test.addToolResult).toHaveBeenCalledWith(expect.objectContaining({ result: 'done', isError: false }));
  });

  it('keeps a late tool failure distinct from transport failure and reuses the connection', async () => {
    const test = setup();
    await test.discover();
    const pending = test.invoke();
    await vi.advanceTimersByTimeAsync(125_000);
    test.transport.onmessage?.({
      jsonrpc: '2.0',
      id: test.activeCall().id,
      result: { isError: true, content: [{ type: 'text', text: 'build failed' }] },
    });
    await pending;
    expect(test.addToolResult).toHaveBeenCalledWith(expect.objectContaining({ result: 'build failed', isError: true }));
    const next = test.invoke();
    test.reply();
    await next;
    expect(test.addToolResult).toHaveBeenLastCalledWith(expect.objectContaining({ result: 'done', isError: false }));
    expect(test.transport.close).not.toHaveBeenCalled();
  });

  it.each(['initialize', 'tools/list'])('retains the default setup deadline for %s', async stage => {
    const test = setup(external, stage);
    const pending = test.discover();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(test.transport.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(test.registerModelTool).not.toHaveBeenCalled();
    expect(test.transport.close).toHaveBeenCalled();
  });

  it.each(['initialize', 'tools/list'])('forwards user stop during %s and closes the unfinished connection', async stage => {
    const test = setup(external, stage);
    const pending = test.discover();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.sent.at(-1)).toMatchObject({ method: stage });
    test.controller.abort();
    await pending;
    expect(test.sent.at(-1)).toMatchObject({ method: 'notifications/cancelled' });
    expect(test.registerModelTool).not.toHaveBeenCalled();
    expect(test.transport.close).toHaveBeenCalled();
  });

  it.each([
    { input: { ...external, timeoutSecond: 30 }, seconds: 30 },
    { input: { ...external, timeoutSecond: 75 }, seconds: 75 },
    { input: { useHostServer: true, serverUrl: 'http://127.0.0.1:38385/mcp', timeoutSecond: 30, toolTimeoutSecond: 30 }, seconds: 30 },
  ])('honors the current explicit limit on a reused client: $input', async ({ input, seconds }) => {
    const test = setup({ ...input, timeoutSecond: undefined, toolTimeoutSecond: undefined });
    await test.discover();
    const pending = test.invoke(test.controller.signal, ModelContextProtocolParameterSchema.parse(input));
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(test.addToolResult).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(test.sent.at(-1)).toMatchObject({ method: 'notifications/cancelled' });
    expect(test.addToolResult).toHaveBeenCalledWith(expect.objectContaining({ isError: true, result: expect.stringContaining('timed out') }));
  });

  it('cancels only the active SDK request, suppresses its result and reuses the connection', async () => {
    const test = setup();
    await test.discover();
    const pending = test.invoke();
    const { id } = test.activeCall();
    test.controller.abort(new Error('user stopped'));
    await pending;
    await test.invoke();
    expect(test.sent.filter(message => 'method' in message && message.method === 'tools/call')).toHaveLength(1);
    expect(test.sent.filter(message => 'method' in message && message.method === 'notifications/cancelled')).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ requestId: id, reason: expect.stringContaining('user stopped') }) }),
    ]);
    expect(test.addToolResult).not.toHaveBeenCalled();
    expect(test.executed).not.toHaveBeenCalled();
    expect(test.yieldToSelf).not.toHaveBeenCalled();
    expect(test.transport.close).not.toHaveBeenCalled();
    const next = test.invoke(new AbortController().signal);
    test.reply();
    await next;
    expect(test.addToolResult).toHaveBeenCalledOnce();
  });
});
