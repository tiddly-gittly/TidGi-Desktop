import { WikiChannel } from '@/constants/channels';
import { describe, expect, it, vi } from 'vitest';
import { desktopBuiltinToolDefinitions } from '../../tools/builtinToolDefinitions';
import { bindDesktopTools, MemeLoopDesktopToolRegistry } from '../toolRegistry';

describe('Desktop tool binding', () => {
  const options = {
    editAgentDefinition: { approval: { mode: 'auto', allowPatterns: ['.*'] } },
    editTiddler: {},
    git: { limit: 10 },
  };

  it('does not infer permission from saved options, including approval rules', () => {
    const defaults = bindDesktopTools({ options });
    expect(defaults.options).toHaveProperty('git', options.git);
    expect(defaults.options).not.toHaveProperty('editAgentDefinition');
    expect(defaults.options).not.toHaveProperty('editTiddler');
    expect(bindDesktopTools({ options, allowedTools: ['git'] }).options).toEqual({ git: options.git });
    expect(bindDesktopTools({ options, allowedTools: [] }).options).toEqual({});
    expect(bindDesktopTools({ options, allowedTools: ['git'], disabledTools: ['git'] }).options).toEqual({});
  });

  it('binds dynamic discovery without treating its group ID as a native tool or changing the selection', () => {
    const allowedTools = ['mcpClient', 'workspacesList', 'otherHostTool'];
    const mcpClient = { command: 'test-mcp', approval: { mode: 'confirm' } };
    const policy = bindDesktopTools({ allowedTools, options: { mcpClient } });
    expect(policy.allowedTools).toEqual(['workspacesList', 'otherHostTool']);
    expect(policy.options).toEqual({ mcpClient, workspacesList: {} });
    expect(allowedTools).toEqual(['mcpClient', 'workspacesList', 'otherHostTool']);
    expect(bindDesktopTools({ allowedTools: [], options: { mcpClient } }).options).toEqual({});
    expect(bindDesktopTools({ disabledTools: ['mcpClient'] }).options).not.toHaveProperty('mcpClient');
    expect(bindDesktopTools({}).allowedTools).not.toContain('mcpClient');
    expect(bindDesktopTools({}).options).toHaveProperty('mcpClient');
  });

  it('requires confirmation to edit a definition even after explicit selection', () => {
    const policy = bindDesktopTools({ options, allowedTools: ['editAgentDefinition'] });
    expect(policy.options?.editAgentDefinition.approval).toEqual({ mode: 'confirm', allowPatterns: [] });
    expect(options.editAgentDefinition.approval).toEqual({ mode: 'auto', allowPatterns: ['.*'] });
  });
});

describe('MemeLoopDesktopToolRegistry ownership', () => {
  it('approves real published application schema IDs and rejects aliases and external automation', () => {
    const registry = new MemeLoopDesktopToolRegistry();
    const actualSchemas = new Set(desktopBuiltinToolDefinitions.flatMap(definition => Object.keys(definition.llmToolSchemas ?? {})));
    for (
      const id of [
        'wiki-search',
        'wiki-operation',
        'wiki-backlinks',
        'wiki-toc',
        'wiki-recent',
        'wiki-list-tiddlers',
        'wiki-get-errors',
        'edit-tiddler',
        'wiki-update-embeddings',
        'spawn-agent',
        'updateConversationIdentity',
        'workspacesList',
      ]
    ) {
      expect(actualSchemas.has(id)).toBe(true);
      expect(registry.canCallFromScript(id)).toBe(true);
    }
    for (const id of ['wikiSearch', 'wikiOperation', 'zx-script', 'mcp-ui_evaluate', 'git']) {
      expect(registry.canCallFromScript(id)).toBe(false);
    }
    expect(registry.canCallFromScript('wiki-operation', { operation: 'invokeActionString' })).toBe(false);
    expect(registry.canCallFromScript('wiki-operation', { operation: WikiChannel.addTiddler })).toBe(true);
    const dispose = registry.registerOwnedTool('wiki-search', () => 'replacement');
    expect(registry.canCallFromScript('wiki-search')).toBe(false);
    dispose();
    expect(registry.canCallFromScript('wiki-search')).toBe(true);
    registry.dispose();
  });

  it('publishes a current-conversation-only identity patch with at least one nonempty field', () => {
    const registry = new MemeLoopDesktopToolRegistry();
    const name = 'updateConversationIdentity';
    expect(registry.getToolCallNames(name)).toEqual([name]);
    const schema = registry.getToolDefinitionRegistry().getToolDefinition(name)!.llmToolSchemas![name];
    for (const input of [{}, { title: '  ' }, { shortName: '""' }, { shortName: 1 }, { title: 'Task', conversationId: 'other' }, { title: 'Task', avatar: null }]) {
      expect(() => schema.parse(input)).toThrow();
    }
    expect(schema.parse({ title: '  Title  ' })).toEqual({ title: 'Title' });
    expect(schema.parse({ shortName: '小栈' })).toEqual({ shortName: '小栈' });
    expect(schema.parse({ title: 'a'.repeat(49), shortName: 'b'.repeat(13) })).toEqual({ title: 'a'.repeat(47) + '…', shortName: 'b'.repeat(11) + '…' });
    registry.dispose();
  });

  it('isolates tool definitions per runtime and disposes without affecting peers', () => {
    const first = new MemeLoopDesktopToolRegistry();
    const second = new MemeLoopDesktopToolRegistry();

    expect(first.getPromptPlugins().size).toBe(desktopBuiltinToolDefinitions.length);
    expect(second.getPromptPlugins().size).toBe(desktopBuiltinToolDefinitions.length);
    expect(first.getPromptPlugins()).not.toBe(second.getPromptPlugins());
    expect(first.getToolDefinitionRegistry().getAllToolDefinitions().size).toBe(desktopBuiltinToolDefinitions.length);
    expect(first.hasTool('wikiOperation')).toBe(true);
    expect(first.getToolCallNames('wikiOperation')).toEqual(['wiki-operation']);
    expect(first.hasTool('wiki-operation')).toBe(true);
    expect(first.listTools()).toContain('wiki-operation');
    expect(first.listTools()).toContain('ask-question');

    first.dispose();
    first.dispose();

    expect(() => first.getPromptPlugins()).toThrow('desktop_tool_registry_disposed');
    expect(second.getPromptPlugins().size).toBe(desktopBuiltinToolDefinitions.length);
    expect(second.getToolDefinitionRegistry().getAllToolDefinitions().size).toBe(desktopBuiltinToolDefinitions.length);
    second.dispose();
  });

  it('owns runtime plugin implementations and restores the host definition after unload', () => {
    const registry = new MemeLoopDesktopToolRegistry();
    const implementation = vi.fn();
    const schema = { type: 'object' };
    const unregister = registry.registerOwnedTool('ask-question', implementation, schema, 'execute');

    expect(registry.hasTool('ask-question')).toBe(true);
    expect(registry.getTool('ask-question')).toBe(implementation);
    expect(registry.getToolParameterSchema('ask-question')).toBe(schema);
    expect(unregister()).toBe(true);
    expect(unregister()).toBe(false);
    expect(registry.hasTool('ask-question')).toBe(true);
    expect(registry.getTool('ask-question')).toBeUndefined();
    expect(registry.getToolParameterSchema('ask-question')).toBeDefined();

    registry.dispose();
  });
});
