import { BackgroundTaskService, createMemeLoopRuntime, type IToolRegistry, LoopRegistryImpl, MemoryBackgroundTaskStore } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';
import { desktopBuiltinToolDefinitions } from '../../tools/builtinToolDefinitions';
import { conversationTrashDefinition } from '../../tools/conversationTrash';
import { editAgentDefinitionDefinition } from '../../tools/editAgentDefinition';
import { DesktopAgentRunStateStore } from '../agentRunStateStore';
import { MemeLoopDesktopRuntime } from '../runtime';
import { bindDesktopTools, MemeLoopDesktopToolRegistry, normalizeDesktopToolPolicy } from '../toolRegistry';

describe('Desktop tool binding', () => {
  const options = {
    editAgentDefinition: { approval: { mode: 'auto', allowPatterns: ['.*'] } },
    editTiddler: {},
    git: { limit: 10 },
  };

  it('distinguishes a nullable persisted policy from an explicit empty allowlist', () => {
    expect(normalizeDesktopToolPolicy(null)).toEqual({});
    expect(normalizeDesktopToolPolicy(undefined)).toEqual({});
    expect(normalizeDesktopToolPolicy({ allowedTools: [] })).toEqual({ allowedTools: [] });
  });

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

  it.each([
    ['mcp-ui_snapshot', 'tidgi-ui-snapshot'],
    ['mcp-ui-snapshot', 'tidgi-ui-snapshot'],
    ['mcp-server-ui_snapshot', 'tidgi-ui-snapshot'],
    ['mcp-server-ui-snapshot', 'tidgi-ui-snapshot'],
    ['mcp-server-read_file', 'tidgi-read_file'],
  ])('preserves the old exclusion %s after renaming the app tool', (old, current) => {
    const policy = normalizeDesktopToolPolicy({ disabledTools: [old] });
    expect(policy.disabledTools).toEqual(expect.arrayContaining([old, current]));
    expect(normalizeDesktopToolPolicy(policy)).toEqual(policy);
    expect(normalizeDesktopToolPolicy({ disabledTools: [current] }).disabledTools).toEqual([current]);
  });

  it('never grants permanent deletion via the recycle bin and enforces approval on opt-in', () => {
    const defaults = bindDesktopTools({});
    expect(defaults.allowedTools).toContain('conversationTrash');
    expect(defaults.allowedTools).not.toContain('conversation-purge');
    const policy = bindDesktopTools({
      allowedTools: ['conversation-purge'],
      options: { 'conversation-purge': { approval: { mode: 'auto', allowPatterns: ['.*'] } } },
    });
    expect(policy.options?.['conversation-purge']?.approval).toMatchObject({ mode: 'confirm', allowPatterns: [] });
    const schema = conversationTrashDefinition.llmToolSchemas!['conversation-trash'];
    expect(schema.safeParse({ action: 'purge', conversationId: 'id' }).success).toBe(false);
    expect(schema.safeParse({ action: 'read' }).success).toBe(false);
    expect(schema.safeParse({ action: 'list', beforeCursor: 'cursor' }).success).toBe(true);
    expect(schema.safeParse({ action: 'restore', conversationId: 'id', beforeCursor: 'cursor' }).success).toBe(false);
  });

  it('preserves host-specific denials and never auto-approves arbitrary action tiddlers', () => {
    const id = 'wiki-invoke-tiddler';
    expect(bindDesktopTools({}).allowedTools).not.toContain(id);
    expect(bindDesktopTools({ allowedTools: [id] }).options?.[id]?.approval).toMatchObject({ mode: 'confirm', allowPatterns: [] });
    const old = normalizeDesktopToolPolicy({ disabledTools: ['edit-heartbeat', 'mcp-ui_evaluate', 'wiki-operation'] });
    expect(old.disabledTools).toEqual(expect.arrayContaining(['persona-set-heartbeat', 'mcp-server-ui-evaluate', id, 'tiddler-put', 'tiddler-delete']));
    expect(normalizeDesktopToolPolicy(old)).toEqual(old);
  });

  it('allows a one-field heartbeat pause, but validates every required setting on enable', () => {
    const schema = editAgentDefinitionDefinition.llmToolSchemas!['persona-set-heartbeat'];
    expect(schema.parse({ enabled: false })).toEqual({ enabled: false });
    expect(schema.safeParse({ enabled: false, message: 'overwrite' }).success).toBe(false);
    expect(schema.safeParse({ enabled: true }).success).toBe(false);
    expect(schema.safeParse({ enabled: true, intervalSeconds: 60, message: 'ping', activeHoursStart: '25:01' }).success).toBe(false);
    expect(schema.safeParse({ enabled: true, intervalSeconds: 60, message: 'ping', activeHoursStart: '09:15' }).success).toBe(true);
  });

  it('requires confirmation to edit a definition even after explicit selection', () => {
    const policy = bindDesktopTools({ options, allowedTools: ['editAgentDefinition'] });
    expect(policy.options?.editAgentDefinition.approval).toEqual({ mode: 'confirm', allowPatterns: [] });
    expect(options.editAgentDefinition.approval).toEqual({ mode: 'auto', allowPatterns: ['.*'] });
  });

  it('migrates stored Persona settings and grants together without registering the former call', () => {
    const identity = { approval: { mode: 'confirm' } };
    const old = { allowedTools: ['updateConversationIdentity'], options: { updateConversationIdentity: identity } };
    const migrated = bindDesktopTools(old);
    expect(migrated).toEqual({ allowedTools: ['conversation-update'], options: { 'conversation-update': identity } });
    expect(bindDesktopTools(migrated)).toEqual(migrated);
    expect(old.options.updateConversationIdentity).toBe(identity);
    expect(desktopBuiltinToolDefinitions.flatMap(d => Object.keys(d.llmToolSchemas ?? {}))).not.toContain('updateConversationIdentity');
  });

  it('uses the configured approval policy for creating or opening a Wiki', () => {
    const policy = bindDesktopTools({ options: { 'wiki-create': { approval: { mode: 'auto', allowPatterns: ['.*'] } } } });
    expect(policy.options?.['wiki-create']?.approval).toEqual({ mode: 'auto', allowPatterns: ['.*'] });
    expect(policy.allowedTools).toEqual(expect.arrayContaining(['wiki-create', 'folder-list', 'conversation-get', 'conversation-update']));
  });

  it('carries background read exclusions forward without migrating grants or approvals', () => {
    const old = ['background-task-list', 'background-task-get'];
    const saved = { allowedTools: old, options: { 'background-task-get': { approval: { mode: 'auto' } } } };
    expect(normalizeDesktopToolPolicy(saved)).toEqual(saved);
    expect(bindDesktopTools({ allowedTools: ['background-task-read'], disabledTools: old })).toMatchObject({
      allowedTools: [],
      disabledTools: ['background-task-read'],
    });
  });

  it('maps saved child grants and exclusions to one call without reviving the old finish tool', () => {
    const spawnAgent = { defaultTimeoutMs: 1000, approval: { mode: 'confirm' as const } };
    const oldPolicy = { allowedTools: ['summary', 'spawnAgent', 'agent-delegate'], options: { spawnAgent } };
    expect(bindDesktopTools(oldPolicy)).toMatchObject({ allowedTools: ['agent-delegate'], options: { 'agent-delegate': spawnAgent } });
    expect(bindDesktopTools({ ...oldPolicy, disabledTools: ['spawn-agent'] })).toMatchObject({
      allowedTools: [],
      disabledTools: ['agent-delegate'],
      options: {},
    });
    expect(bindDesktopTools({}).allowedTools).toContain('agent-delegate');
  });
});

describe('MemeLoopDesktopToolRegistry ownership', () => {
  it('registers a single managed terminal for the shared runtime and releases its tools on disposal', async () => {
    const backgroundTasks = new BackgroundTaskService({ nodeId: 'desktop', store: new MemoryBackgroundTaskStore() });
    const register = vi.spyOn(MemeLoopDesktopToolRegistry.prototype, 'registerManagedTerminalTool');
    const active = vi.spyOn(DesktopAgentRunStateStore.prototype, 'listActive').mockResolvedValue([]);
    const prune = vi.spyOn(DesktopAgentRunStateStore.prototype, 'prune').mockResolvedValue(undefined);
    const desktop = new MemeLoopDesktopRuntime({
      agentInstanceService: {},
      agentDefinitionService: {},
      externalAPIService: {},
      deviceNetworkService: { getLocalIdentity: async () => ({ peerId: 'desktop' }) },
      dataSource: {},
      backgroundTasks,
    } as never);
    let registry: MemeLoopDesktopToolRegistry | undefined;
    try {
      const [first, second] = await Promise.all([desktop.getCoreRuntime(), desktop.getCoreRuntime()]);
      expect(first).toBe(second);
      expect(register.mock.calls.filter(([name]) => name === 'terminal-start')).toHaveLength(1);
      registry = register.mock.contexts[0] as MemeLoopDesktopToolRegistry;
      expect(registry.canCallFromScript('terminal-start')).toBe(true);
      expect(registry.canCallFromScript('terminal-list')).toBe(true);
    } finally {
      register.mockRestore();
      await desktop.dispose();
      active.mockRestore();
      prune.mockRestore();
    }
    expect(() => registry?.hasTool('terminal-start')).toThrow('desktop_tool_registry_disposed');
  });

  it('grants script access only to the specific managed terminal registration', () => {
    const registry = new MemeLoopDesktopToolRegistry();
    const name = 'terminal-start';
    const dispose = registry.registerManagedTerminalTool(name, vi.fn());
    expect(registry.canCallFromScript(name)).toBe(true);
    registry.registerTool(name, vi.fn());
    expect(registry.canCallFromScript(name)).toBe(false);
    expect(dispose()).toBe(false);
    registry.unregisterTool(name);
    const remove = registry.registerOwnedTool(name, vi.fn());
    expect(registry.canCallFromScript(name)).toBe(false);
    remove();
    const current = registry.registerManagedTerminalTool(name, vi.fn());
    expect(dispose()).toBe(false);
    expect(registry.canCallFromScript(name)).toBe(true);
    current();
    expect(registry.canCallFromScript(name)).toBe(false);
    expect(() => registry.registerManagedTerminalTool('tiddler-search', vi.fn())).toThrow();
    registry.dispose();
  });

  it.each([true, false])('keeps desktop hooks distinct from Core management tools (service: %s)', async enabled => {
    const host = new MemeLoopDesktopToolRegistry();
    const loopRegistry = new LoopRegistryImpl();
    const backgroundTasks = enabled ? new BackgroundTaskService({ nodeId: 'desktop', store: new MemoryBackgroundTaskStore() }) : undefined;
    let tools!: IToolRegistry;
    loopRegistry.registerPlugin({
      id: 'test:inspect-tools',
      activationScope: 'runtime',
      targetLoopId: '*',
      install: context => {
        tools = context.tools as IToolRegistry;
      },
    });
    const runtime = createMemeLoopRuntime({
      storage: {} as never,
      localNodeId: 'desktop',
      tools: host,
      loopRegistry,
      backgroundTasks,
    }, { allowEphemeralRunState: true });
    try {
      for (const name of ['agent-delegate', 'schedule-create']) {
        expect(tools.listTools().filter(id => id === name)).toEqual([name]);
        expect(tools.getTool(name)).toBeUndefined();
        expect(tools.canCallFromScript?.(name)).toBe(true);
        expect(tools.getToolParameterSchema?.(name)).toBe(host.getToolParameterSchema(name));
      }
      for (const name of ['background-task-read', 'background-task-update', 'background-task-cancel']) {
        expect(host.hasTool(name)).toBe(false);
        expect(tools.canCallFromScript?.(name)).toBe(enabled);
        expect(typeof tools.getTool(name)).toBe(enabled ? 'function' : 'undefined');
      }
      for (const old of ['background-task-list', 'background-task-get']) {
        expect(tools.canCallFromScript?.(old)).toBe(false);
        expect(tools.getTool(old)).toBeUndefined();
      }
      if (backgroundTasks) {
        const read = tools.getTool('background-task-read') as (input: object, caller: { conversationId: string }) => Promise<unknown>;
        const caller = { conversationId: 'parent' };
        expect(await read({}, caller)).toMatchObject({ result: { items: [] } });
        const { taskId } = await backgroundTasks.start({ ...caller, kind: 'agent', label: 'Review' }, async () => ({ ok: true, summary: 'done' }));
        expect(await read({ taskId }, caller)).toMatchObject({ result: { taskId, kind: 'agent' } });
        await expect(read({ taskId, limit: 1 }, caller)).rejects.toThrow();
      }
    } finally {
      await runtime.dispose();
      host.dispose();
    }
  });

  it('approves real published application schema IDs and rejects aliases and external automation', () => {
    const registry = new MemeLoopDesktopToolRegistry();
    const actualSchemas = new Set(desktopBuiltinToolDefinitions.flatMap(definition => Object.keys(definition.llmToolSchemas ?? {})));
    for (
      const id of [
        'tiddler-search',
        'tiddler-read',
        'tiddler-put',
        'tiddler-delete',
        'tiddler-backlinks',
        'tiddler-tree',
        'tiddler-recent',
        'tiddler-list',
        'tiddler-errors',
        'tiddler-patch',
        'wiki-list',
        'wiki-create',
        'wiki-list-plugins',
        'wiki-reindex',
        'agent-delegate',
        'schedule-create',
        'conversation-update',
        'conversation-get',
        'folder-list',
      ]
    ) {
      expect(actualSchemas.has(id)).toBe(true);
      expect(registry.canCallFromScript(id)).toBe(true);
    }
    for (const id of ['spawn-agent', 'spawnAgent', 'summary', 'task', 'remoteAgent', 'wiki-list-workspaces', 'wiki-put', 'conversation-set-identity']) {
      expect(registry.hasTool(id)).toBe(false);
      expect(registry.canCallFromScript(id)).toBe(false);
      expect(registry.listTools()).not.toContain(id);
    }
    expect(registry.getToolCallNames('agent-delegate')).toEqual(['agent-delegate']);
    for (const id of ['wikiSearch', 'wikiOperation', 'host-run-zx', 'mcp-server-ui-evaluate', 'git']) {
      expect(registry.canCallFromScript(id)).toBe(false);
    }
    expect(registry.canCallFromScript('wiki-operation', { operation: 'invokeActionString' })).toBe(false);
    expect(registry.canCallFromScript('wiki-operation')).toBe(false);
    expect(registry.getTool('wikiOperation')).toBeUndefined();
    const dispose = registry.registerOwnedTool('tiddler-search', () => 'replacement');
    expect(registry.canCallFromScript('tiddler-search')).toBe(false);
    dispose();
    expect(registry.canCallFromScript('tiddler-search')).toBe(true);
    registry.dispose();
  });

  it('publishes a current-conversation-only identity patch with at least one nonempty field', () => {
    const registry = new MemeLoopDesktopToolRegistry();
    const name = 'conversation-update';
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
    expect(first.getToolCallNames('wikiOperation')).toEqual(expect.arrayContaining(['tiddler-put', 'tiddler-delete']));
    expect(first.hasTool('wiki-operation')).toBe(false);
    expect(first.listTools()).toContain('tiddler-put');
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
