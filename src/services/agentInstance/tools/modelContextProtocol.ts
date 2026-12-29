/**
 * Model Context Protocol (MCP) Plugin
 * Integrates external MCP servers as tools available to the agent.
 * Uses @modelcontextprotocol/sdk for the client connection.
 *
 * Each agent instance creates its own MCP client connection(s).
 * Connections are managed per-instance and cleaned up when the agent closes.
 */
import { Client } from '@modelcontextprotocol/sdk/client';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { container } from '@services/container';
import { t } from '@services/libs/i18n/placeholder';
import { logger } from '@services/libs/log';
import type { IPreferenceService } from '@services/preferences/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import { assertPortableLlmJsonValue, type PortableLlmJsonValue, type ToolExecutionResult } from 'memeloop';
import { z } from 'zod/v4';
import { approveDirectToolCall, defineDesktopTool } from './defineToolDefinition';

const DEFAULT_SETUP_SECONDS = 30;
// SDK v1 always starts a timer (60s if omitted). Zero and Infinity both fire
// immediately in Node. Use its longest safe *idle* interval, renewed on progress.
const SDK_IDLE_TIMEOUT_MS = 2_147_483_647;

/**
 * Model Context Protocol Parameter Schema
 * Configuration parameters for the MCP plugin
 */
export const ModelContextProtocolParameterSchema = z.object({
  useHostServer: z.boolean().optional().meta({
    title: 'Use this app’s MCP server',
    description: 'Follow the local app’s MCP port and authentication settings.',
  }),
  /** MCP server command (for stdio transport) */
  command: z.string().optional().meta({
    title: 'Server command',
    description: 'Command to start the MCP server (stdio transport). e.g. "npx -y @modelcontextprotocol/server-filesystem"',
  }),
  /** Arguments for the server command */
  args: z.array(z.string()).optional().meta({
    title: 'Command arguments',
    description: 'Arguments to pass to the MCP server command',
  }),
  /** URL for Streamable HTTP transport. */
  serverUrl: z.string().optional().meta({
    title: 'Server URL (HTTP)',
    description: 'URL for an MCP Streamable HTTP endpoint (for example http://localhost:3001/mcp)',
  }),
  timeoutSecond: z.number().optional().meta({
    title: t('Schema.MCP.TimeoutSecondTitle'),
    description: t('Schema.MCP.TimeoutSecond'),
  }),
  toolTimeoutSecond: z.number().positive().optional().meta({
    title: t('Schema.MCP.ToolTimeoutSecondTitle'),
    description: t('Schema.MCP.ToolTimeoutSecond'),
  }),
  toolResultDuration: z.number().optional().default(1).meta({ title: 'Tool result duration', description: 'Rounds MCP tool results stay in context' }),
}).meta({
  title: t('Schema.MCP.Title'),
  description: t('Schema.MCP.Description'),
});

/**
 * Type definition for MCP parameters
 */
export type ModelContextProtocolParameter = z.infer<typeof ModelContextProtocolParameterSchema>;

export function getModelContextProtocolParameterSchema() {
  return ModelContextProtocolParameterSchema;
}

function isBuiltinHost(config: ModelContextProtocolParameter, definitionId: string): boolean {
  return !config.command && definitionId.startsWith('memeloop:') && config.serverUrl === 'http://127.0.0.1:38385/mcp';
}

type MCPSource = 'tidgi' | 'external';

function mcpSource(config: ModelContextProtocolParameter, definitionId: string): MCPSource {
  const useHost = config.useHostServer === true || (config.useHostServer === undefined && isBuiltinHost(config, definitionId));
  return useHost ? 'tidgi' : 'external';
}

// Connection identity can include credentials. Keep it in memory only.
function mcpConnectionKey(source: MCPSource, config: ModelContextProtocolParameter, token?: string): string {
  return JSON.stringify([source, config.command, config.args, config.serverUrl, token]);
}

function toolTimeoutMs(config: ModelContextProtocolParameter, definitionId: string): number | undefined {
  if (config.toolTimeoutSecond !== undefined) return config.toolTimeoutSecond * 1000;
  // MemeLoop ships timeoutSecond: 30 in its host profiles, even before a
  // user sets any limit. Preserve other explicit legacy limits, including
  // 30s for external servers, and allow an explicit 30s via toolTimeoutSecond.
  if (config.timeoutSecond === undefined) return undefined;
  if (config.timeoutSecond === DEFAULT_SETUP_SECONDS && config.useHostServer !== false && isBuiltinHost(config, definitionId)) return undefined;
  return Math.max(1, config.timeoutSecond) * 1000;
}

export async function resolveMCPHostConnection(
  config: ModelContextProtocolParameter,
  definitionId: string,
  getPreferences: () => Pick<IPreferenceService, 'get'>,
): Promise<{ source: MCPSource; config: ModelContextProtocolParameter; token?: string } | undefined> {
  const source = mcpSource(config, definitionId);
  if (source === 'external') return { source, config };
  const preferences = getPreferences();
  if (!await preferences.get('mcpServerEnabled')) return undefined;
  const port = await preferences.get('mcpServerPort');
  const token = await preferences.get('mcpServerRequireToken') ? (await preferences.get('mcpServerToken')).trim() : undefined;
  return { source, config: { ...config, command: undefined, serverUrl: `http://127.0.0.1:${port}/mcp` }, token };
}

/** Per-instance MCP client state, keyed by agent instance ID */
interface MCPClientState {
  connectionKey: string;
  source: MCPSource;
  /** Exact model name → original wire name, scoped to this connection. */
  routes: Map<string, string>;
  /** Available tools from the MCP server */
  tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  client: Client;
  /** Whether the client is connected */
  connected: boolean;
}

function normalizeMCPInputSchema(value: unknown): Record<string, PortableLlmJsonValue> {
  const schema = value ?? { type: 'object', additionalProperties: true };
  assertPortableLlmJsonValue(schema);
  if (schema === null || Array.isArray(schema) || typeof schema !== 'object') {
    throw new TypeError('MCP tool input schema must be a JSON object');
  }
  return schema;
}

export function createMCPModelToolDefinitions(
  tools: MCPClientState['tools'],
  source: MCPSource = 'external',
): Array<{ name: string; description?: string; inputSchema: Record<string, PortableLlmJsonValue> }> {
  // Only the resolved app connection owns tidgi-; never infer it from a wire name or URL.
  const prefix = source === 'tidgi' ? 'tidgi-' : 'mcp-server-';
  return tools.map(tool => ({
    name: `${prefix}${tool.name}`,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    inputSchema: normalizeMCPInputSchema(tool.inputSchema),
  }));
}

function formerHostToolNames(wireName: string): string[] {
  const names = [wireName];
  if (wireName.startsWith('ui-')) names.push(`ui_${wireName.slice(3)}`);
  return names.flatMap(name => [`mcp-server-${name}`, `mcp-${name}`]);
}

const clientStates = new Map<string, MCPClientState>();

async function runMCPRequest<T>(
  operation: string,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  request: (options: RequestOptions) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  // Scope the SDK's abort listener to this request. A later stop must not
  // send cancellation notifications for completed calls on the same client.
  const controller = new AbortController();
  const stop = () => {
    controller.abort(signal?.reason);
  };
  signal?.addEventListener('abort', stop, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Transport startup precedes the SDK's initialize request and timer.
    const cancelled = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => {
        const reason: unknown = controller.signal.reason;
        reject(reason instanceof Error ? reason : new DOMException('MCP request cancelled', 'AbortError'));
      }, { once: true });
    });
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        controller.abort(new Error(`${operation} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    const options: RequestOptions = timeoutMs === undefined
      ? { signal: controller.signal, timeout: SDK_IDLE_TIMEOUT_MS, resetTimeoutOnProgress: true, onprogress: () => {} }
      : { signal: controller.signal, timeout: timeoutMs };
    return await Promise.race([cancelled, request(options)]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/**
 * Try to connect to MCP server and list available tools.
 * Returns tool list on success, empty array on failure.
 */
async function connectAndListTools(
  config: ModelContextProtocolParameter,
  agentId: string,
  connectionKey: string,
  source: MCPSource,
  signal?: AbortSignal,
  token?: string,
): Promise<MCPClientState['tools']> {
  const client = new Client({ name: 'TidGi-Agent', version: '1.0.0' }, { capabilities: {} });
  try {
    let transport: Transport;

    if (config.command) {
      transport = new StdioClientTransport({ command: config.command, args: config.args ?? [] }) as Transport;
    } else if (config.serverUrl) {
      const serverURL = new URL(config.serverUrl);
      transport = new StreamableHTTPClientTransport(serverURL, token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : undefined);
    } else {
      logger.warn('MCP: No command or serverUrl configured', { agentId });
      return [];
    }

    const timeoutMs = Math.max(1, config.timeoutSecond ?? DEFAULT_SETUP_SECONDS) * 1000;
    await runMCPRequest('MCP connection', signal, timeoutMs, options => client.connect(transport, options));

    // List available tools
    const toolsResult = await runMCPRequest('MCP tool discovery', signal, timeoutMs, options => client.listTools(undefined, options));
    signal?.throwIfAborted();
    const tools = (toolsResult.tools ?? []).map((t: { name: string; description?: string; inputSchema?: Record<string, unknown> }) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));

    clientStates.set(agentId, {
      connectionKey,
      source,
      routes: new Map(),
      tools,
      client,
      connected: true,
    });

    logger.info('MCP connected', { agentId, toolCount: tools.length, tools: tools.map((t: { name: string }) => t.name) });
    return tools;
  } catch (error) {
    if (client.close) await client.close().catch(() => undefined);
    if (!signal?.aborted) logger.error('MCP connection failed', { error, agentId });
    return [];
  }
}

/**
 * Call an MCP tool via the connected client.
 */
async function callMCPTool(
  agentId: string,
  toolName: string,
  arguments_: Record<string, unknown>,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): Promise<ToolExecutionResult | undefined> {
  const state = clientStates.get(agentId);
  if (!state?.connected || !state.client) {
    return { success: false, error: 'MCP client not connected. Reconnect needed.' };
  }

  try {
    const result = await runMCPRequest(
      `MCP tool "${toolName}"`,
      signal,
      timeoutMs,
      options => state.client.callTool({ name: toolName, arguments: arguments_ }, undefined, options),
    );
    const contentParts = (result.content ?? []) as Array<{ type: string; text?: string }>;
    const textContent = contentParts
      .filter((c) => c.type === 'text' && c.text)
      .map((c) => c.text)
      .join('\n');

    const output = textContent || JSON.stringify(result.content);
    return result.isError
      ? { success: false, error: output, metadata: { toolName } }
      : { success: true, data: output, metadata: { toolName } };
  } catch (error) {
    if (signal?.aborted) return undefined;
    state.connected = false;
    if (clientStates.get(agentId) === state) clientStates.delete(agentId);
    await state.client.close().catch(() => undefined);
    return { success: false, error: `MCP tool "${toolName}" failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Clean up MCP client for an agent instance (call on agent close/delete).
 */
export async function cleanupMCPClient(agentId: string): Promise<void> {
  const state = clientStates.get(agentId);
  if (state) {
    // Revoke routes before awaiting close; a replacement may connect in the meantime.
    clientStates.delete(agentId);
    try {
      if (state.client && typeof (state.client as { close?: () => Promise<void> }).close === 'function') {
        await (state.client as { close: () => Promise<void> }).close();
      }
    } catch (error) {
      logger.warn('MCP cleanup error', { error, agentId });
    }
  }
}

/**
 * MCP Tool Definition — dynamically creates tool schemas based on connected server's tools.
 */
export const mcpDefinition = defineDesktopTool({
  toolId: 'mcpClient',
  displayName: 'MCP (Model Context Protocol)',
  description: 'Connect to external MCP servers and use their tools',
  configSchema: ModelContextProtocolParameterSchema,
  // No static llmToolSchemas — MCP tools are dynamic

  async onProcessPrompts({ config, workflowContext, registerModelTool, toolPolicy }) {
    const agentId = workflowContext?.agent?.id;
    const signal = workflowContext?.operationSignal;
    if (!agentId || signal?.aborted) return;
    const connection = await resolveMCPHostConnection(
      config,
      workflowContext.agent.agentDefId,
      () => container.get<IPreferenceService>(serviceIdentifier.Preference),
    );
    if (!connection) {
      await cleanupMCPClient(agentId);
      return;
    }
    const { config: effectiveConfig, source, token } = connection;
    if (signal?.aborted) return;
    const connectionKey = mcpConnectionKey(source, effectiveConfig, token);

    // Connect if not already connected
    let state = clientStates.get(agentId);
    if (state && state.connectionKey !== connectionKey) {
      await cleanupMCPClient(agentId);
      state = undefined;
    }
    if (!state?.connected) {
      const tools = await connectAndListTools(effectiveConfig, agentId, connectionKey, source, signal, token);
      state = clientStates.get(agentId);
      if (!tools.length) return;
    }

    if (!state?.tools.length || state.connectionKey !== connectionKey || signal?.aborted) return;

    state.routes.clear();
    for (const [index, tool] of createMCPModelToolDefinitions(state.tools, state.source).entries()) {
      if (toolPolicy?.disabledTools?.includes(tool.name)) continue;
      registerModelTool(tool, { scriptCallable: true });
      state.routes.set(tool.name, state.tools[index].name);
    }
  },

  async onResponseComplete(context) {
    const { config, toolCall, addToolResult, workflowContext, hooks, requestId, yieldToSelf } = context;
    if (!config || !toolCall?.found) return;

    const signal = workflowContext.operationSignal;
    if (signal?.aborted) return;
    const agentId = workflowContext.agent.id;
    const connection = clientStates.get(agentId);
    if (!connection?.connected || connection.source !== mcpSource(config, workflowContext.agent.agentDefId)) return;
    // Two external servers may advertise the same tool name across a profile change.
    if (connection.source === 'external' && connection.connectionKey !== mcpConnectionKey('external', config)) return;
    const mcpToolName = connection.routes.get(toolCall.toolId);
    if (mcpToolName === undefined) return;
    const parameters = structuredClone(toolCall.parameters ?? {});
    if (context.toolConfig?.approval) {
      const formerNames = connection.source === 'tidgi' ? formerHostToolNames(mcpToolName) : [];
      if (!await approveDirectToolCall(context, parameters, formerNames)) return;
    }

    // Never transfer a pending approval to a newly connected server.
    const timeoutMs = toolTimeoutMs(config, workflowContext.agent.agentDefId);
    const result = connection === clientStates.get(agentId) && connection.routes.get(toolCall.toolId) === mcpToolName
      ? await callMCPTool(agentId, mcpToolName, parameters, signal, timeoutMs)
      : { success: false, error: 'MCP connection changed during approval.' };
    if (!result || signal?.aborted) return;

    addToolResult({
      toolName: toolCall.toolId,
      parameters,
      result: result.success ? (result.data ?? 'Success') : (result.error ?? 'Unknown error'),
      isError: !result.success,
      duration: config.toolResultDuration,
    });

    // Signal tool execution
    await hooks.toolExecuted.promise({
      workflowContext,
      toolResult: result,
      toolInfo: { toolId: toolCall.toolId, parameters, originalText: toolCall.originalText },
      requestId,
    });
    if (!signal?.aborted) yieldToSelf();
  },
});
