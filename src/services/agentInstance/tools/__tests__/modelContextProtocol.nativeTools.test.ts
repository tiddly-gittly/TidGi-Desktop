import { resolveDesktopToolPolicy } from '@services/agentDefinition/toolPolicy';
import { describe, expect, it, vi } from 'vitest';

import { createMCPModelToolDefinitions, ModelContextProtocolParameterSchema, resolveMCPHostConnection } from '../modelContextProtocol';

describe('MCP native model tools', () => {
  it('follows host port and token settings for legacy builtins and skips a disabled host', async () => {
    const settings = { mcpServerEnabled: true, mcpServerPort: 28285, mcpServerRequireToken: true, mcpServerToken: ' test-token ' };
    const preferences = { get: vi.fn(async (key: keyof typeof settings) => settings[key]) };
    const getPreferences = () => preferences as unknown as ReturnType<Parameters<typeof resolveMCPHostConnection>[2]>;
    const config = ModelContextProtocolParameterSchema.parse({ serverUrl: 'http://127.0.0.1:38385/mcp' });
    const result = await resolveMCPHostConnection(config, 'memeloop:general-assistant', getPreferences);
    expect(result).toMatchObject({ source: 'tidgi', config: { serverUrl: 'http://127.0.0.1:28285/mcp' }, token: 'test-token' });
    expect(config.serverUrl).toBe('http://127.0.0.1:38385/mcp');
    settings.mcpServerEnabled = false;
    expect(await resolveMCPHostConnection(config, 'memeloop:general-assistant', getPreferences)).toBeUndefined();
  });

  it.each([
    { definitionId: 'memeloop:general-assistant', input: { serverUrl: 'http://custom/mcp' } },
    { definitionId: 'memeloop:general-assistant', input: { serverUrl: 'http://127.0.0.1:38385/mcp', useHostServer: false } },
    { definitionId: 'memeloop:general-assistant', input: { command: 'custom-mcp', serverUrl: 'http://127.0.0.1:38385/mcp' } },
    { definitionId: 'custom', input: { serverUrl: 'http://127.0.0.1:38385/mcp' } },
  ])('does not override explicit external MCP configuration $input for $definitionId', async ({ definitionId, input }) => {
    const config = ModelContextProtocolParameterSchema.parse(input);
    const getPreferences = vi.fn();
    expect(await resolveMCPHostConnection(config, definitionId, getPreferences)).toEqual({ source: 'external', config });
    expect(getPreferences).not.toHaveBeenCalled();
  });

  it('does not let the desktop default override an endpoint supplied by a Persona or a conversation', async () => {
    const vendor = { options: { mcpClient: { serverUrl: 'http://127.0.0.1:28285/mcp' } } };
    const getPreferences = vi.fn();
    for (const policy of [resolveDesktopToolPolicy(vendor), resolveDesktopToolPolicy({}, vendor)]) {
      const config = ModelContextProtocolParameterSchema.parse(policy.options?.mcpClient);
      const connection = await resolveMCPHostConnection(config, 'memeloop:general-assistant', getPreferences);
      expect(connection).toMatchObject({ source: 'external', config: vendor.options.mcpClient });
    }
    expect(getPreferences).not.toHaveBeenCalled();
    expect(resolveDesktopToolPolicy().options?.mcpClient.useHostServer).toBe(true);
  });

  it('reserves tidgi- for the resolved host and never interprets vendor names as prefixes or aliases', () => {
    const tools = ['ui-snapshot', 'ui_snapshot', 'tidgi-ui-snapshot', 'mcp-server-Read_v2'].map(name => ({ name }));
    expect(createMCPModelToolDefinitions(tools).map(tool => tool.name)).toEqual([
      'mcp-server-ui-snapshot',
      'mcp-server-ui_snapshot',
      'mcp-server-tidgi-ui-snapshot',
      'mcp-server-mcp-server-Read_v2',
    ]);
    expect(createMCPModelToolDefinitions(tools, 'tidgi').map(tool => tool.name)).toEqual(tools.map(tool => `tidgi-${tool.name}`));
  });

  it('namespaces MCP tools without rewriting the external identifier or schema', () => {
    expect(createMCPModelToolDefinitions([{
      name: 'read_file',
      description: 'Read a file',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    }])).toEqual([{
      name: 'mcp-server-read_file',
      description: 'Read a file',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    }]);
  });

  it('rejects a non-object schema before it reaches a provider request', () => {
    expect(() =>
      createMCPModelToolDefinitions([{
        name: 'invalid',
        inputSchema: [] as unknown as Record<string, unknown>,
      }])
    ).toThrow('MCP tool input schema must be a JSON object');
  });
});
