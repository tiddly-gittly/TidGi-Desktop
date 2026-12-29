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
  const registerModelTool = vi.fn<PromptContext['registerModelTool']>();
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
  const discover = (disabledTools: string[] = []) =>
    mcpDefinition.onProcessPrompts!({
      workflowContext,
      config,
      toolPolicy: { disabledTools },
      registerModelTool,
    } as unknown as PromptContext);
  const invoke = ({
    signal = controller.signal,
    parameters = config,
    toolId = registerModelTool.mock.calls[0][0].name,
    requestApproval,
    approval = requestApproval ? { mode: 'confirm' } : undefined,
  }: {
    signal?: AbortSignal;
    parameters?: typeof config;
    toolId?: string;
    requestApproval?: () => Promise<'allow' | 'deny'>;
    approval?: ResponseContext['toolConfig']['approval'];
  } = {}) =>
    mcpDefinition.onResponseComplete!({
      config: parameters,
      workflowContext: { agent, operationSignal: signal, runtimeId: 'runtime', toolApprovals: { requestApproval } },
      requestId: 'run',
      toolConfig: { approval },
      toolCall: { found: true, toolId, parameters: {} },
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

  it.each([
    { input: external, wire: 'read_file', model: 'mcp-server-read_file' },
    { input: external, wire: 'tidgi-ui-snapshot', model: 'mcp-server-tidgi-ui-snapshot' },
    { input: { useHostServer: true }, wire: 'ui-snapshot', model: 'tidgi-ui-snapshot' },
    { input: { serverUrl: 'http://127.0.0.1:38385/mcp' }, wire: 'ui-click', model: 'tidgi-ui-click' },
  ])('routes only the registered $model to its original MCP name', async ({ input, wire, model }) => {
    const test = setup(input, 'tools/call', wire);
    await test.discover();
    expect(test.registerModelTool).toHaveBeenCalledWith(expect.objectContaining({ name: model }), { scriptCallable: true });
    const pending = test.invoke();
    expect(test.sent.at(-1)).toMatchObject({ method: 'tools/call', params: { name: wire } });
    test.reply();
    await pending;
    expect(test.addToolResult).toHaveBeenCalledWith(expect.objectContaining({ toolName: model, result: 'done' }));
    expect(test.executed).toHaveBeenCalledWith(expect.objectContaining({ toolInfo: expect.objectContaining({ toolId: model }) }));
  });

  it.each([true, false])('ignores unknown and wrong-namespace calls before approval (host: %s)', async useHostServer => {
    const test = setup({ useHostServer, serverUrl: 'http://127.0.0.1:28285/mcp' }, 'tools/call', 'ui-snapshot');
    const requestApproval = vi.fn(async () => 'deny' as const);
    await test.discover();
    const wrong = useHostServer ? 'mcp-server-ui-snapshot' : 'tidgi-ui-snapshot';
    for (const toolId of [wrong, 'tidgi-ui-click', 'mcp-server-ui-click', 'mcp-ui_snapshot', 'ui-snapshot', 'mcp-call']) {
      await test.invoke({ toolId, requestApproval });
    }
    expect(requestApproval).not.toHaveBeenCalled();
    expect(test.addToolResult).not.toHaveBeenCalled();
    expect(test.sent.some(message => 'method' in message && message.method === 'tools/call')).toBe(false);
  });

  it.each([
    [{ command: 'first' }, { command: 'second' }],
    [{ command: 'server', args: ['first'] }, { command: 'server', args: ['second'] }],
    [{ serverUrl: 'http://first/mcp' }, { serverUrl: 'http://second/mcp' }],
  ])('ignores a stale call after switching external endpoints from %j to %j', async (first, second) => {
    const previous = setup(first);
    await previous.discover();
    const current = setup(second);
    await current.discover();
    const requestApproval = vi.fn(async () => 'deny' as const);
    await previous.invoke({ requestApproval });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(current.sent.some(message => 'method' in message && message.method === 'tools/call')).toBe(false);
    const pending = current.invoke();
    current.reply();
    await pending;
    expect(current.addToolResult).toHaveBeenCalledWith(expect.objectContaining({ result: 'done' }));
  });

  it('does not transfer a pending TidGi approval when the same URL becomes an external connection', async () => {
    const host = setup({ useHostServer: true }, 'tools/call', 'ui-snapshot');
    await host.discover();
    const vendor = setup({ useHostServer: false, serverUrl: 'http://127.0.0.1:28285/mcp' }, 'tools/call', 'ui-snapshot');
    const requestApproval = vi.fn(async () => {
      await vendor.discover();
      return 'allow' as const;
    });
    await host.invoke({ requestApproval });
    expect(requestApproval).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'tidgi-ui-snapshot' }), expect.anything());
    expect(host.transport.close).toHaveBeenCalledOnce();
    expect(host.addToolResult).toHaveBeenCalledWith(expect.objectContaining({ isError: true, result: 'MCP connection changed during approval.' }));
    expect(vendor.registerModelTool).toHaveBeenCalledWith(expect.objectContaining({ name: 'mcp-server-ui-snapshot' }), { scriptCallable: true });
    expect([...host.sent, ...vendor.sent].some(message => 'method' in message && message.method === 'tools/call')).toBe(false);
    const pending = vendor.invoke();
    expect(vendor.sent.at(-1)).toMatchObject({ method: 'tools/call', params: { name: 'ui-snapshot' } });
    vendor.reply();
    await pending;
  });

  it.each(['mcp-server-ui-snapshot', 'mcp-ui_snapshot'])('honors old deny patterns but never grants access via %s', async oldName => {
    const host = setup({ useHostServer: true }, 'tools/call', 'ui-snapshot');
    await host.discover();
    const requestApproval = vi.fn(async () => 'deny' as const);
    await host.invoke({ requestApproval, approval: { mode: 'confirm', denyPatterns: [oldName], allowPatterns: ['.*'] } });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(host.addToolResult).toHaveBeenCalledWith(expect.objectContaining({ isError: true, toolName: 'tidgi-ui-snapshot', result: 'Tool execution denied.' }));
    await host.invoke({ requestApproval, approval: { mode: 'confirm', allowPatterns: [oldName] } });
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(host.sent.some(message => 'method' in message && message.method === 'tools/call')).toBe(false);
  });

  it('revokes a disabled route even if the connection is reused during approval', async () => {
    const host = setup({ useHostServer: true }, 'tools/call', 'ui-snapshot');
    await host.discover();
    await host.invoke({
      requestApproval: async () => {
        await host.discover(['tidgi-ui-snapshot']);
        return 'allow';
      },
    });
    expect(host.registerModelTool).toHaveBeenCalledOnce();
    expect(host.addToolResult).toHaveBeenCalledWith(expect.objectContaining({ isError: true }));
    expect(host.transport.close).not.toHaveBeenCalled();
    expect(host.sent.some(message => 'method' in message && message.method === 'tools/call')).toBe(false);
  });

  it.each(['external', 'builtin'])('allows %s calls to finish past the desktop and SDK defaults', async kind => {
    const input = kind === 'builtin' ? desktopToolDefaults().options?.mcpClient : external;
    expect(input).toBeDefined();
    const test = setup(input);
    await test.discover();
    const name = kind === 'builtin' ? 'tidgi-slow' : 'mcp-server-slow';
    expect(test.registerModelTool).toHaveBeenCalledWith(expect.objectContaining({ name }), { scriptCallable: true });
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
    const pending = test.invoke({ parameters: ModelContextProtocolParameterSchema.parse(input) });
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
    const next = test.invoke({ signal: new AbortController().signal });
    test.reply();
    await next;
    expect(test.addToolResult).toHaveBeenCalledOnce();
  });
});
