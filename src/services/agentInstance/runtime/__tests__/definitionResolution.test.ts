import type { AgentDefinition, AgentFrameworkConfig, AgentRuntimeView } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';

import { AgentDefinitionService } from '@services/agentDefinition';
import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import { AgentInstanceService } from '../../index';
import type { IAgentInstanceService } from '../../interface';
import { createDesktopAgentDefinitionResolver, resolveDesktopAgentDefinition } from '../runtime';

type DefinitionServiceOverrides = Pick<IAgentDefinitionService, 'getAgentDef'>;
type InstanceServiceOverrides = Pick<IAgentInstanceService, 'getAgentMetadata'>;

function createDefinitionService(overrides: Partial<DefinitionServiceOverrides>): IAgentDefinitionService {
  const service = new AgentDefinitionService();
  Object.assign(service, overrides);
  return service;
}

function createInstanceService(overrides: Partial<InstanceServiceOverrides>): IAgentInstanceService {
  const service = new AgentInstanceService();
  Object.assign(service, overrides);
  return service;
}

describe('resolveDesktopAgentDefinition', () => {
  it('applies workflow prompts once when converting an authored profile for the desktop store', async () => {
    const contributions = { prompts: [{ id: 's', text: 'Workflow prompt' }] };
    const definition = await resolveDesktopAgentDefinition({
      agentId: 'chat',
      definitionId: 'profile',
      agentDefinitionService: createDefinitionService({
        getAgentDef: async () => ({
          id: 'profile',
          version: '1',
          name: 'Profile',
          description: 'Test',
          systemPrompt: 'stale',
          tools: [],
          contributions,
        }),
      }),
      agentInstanceService: createInstanceService({ getAgentMetadata: async () => agentInstance({ id: 'chat', agentDefId: 'profile' }) }),
    });
    expect(definition).not.toHaveProperty('contributions');
    expect(definition?.agentFrameworkConfig?.prompts).toEqual(contributions.prompts);
  });

  it('re-reads the latest persisted instance prompt config for the next Core turn', async () => {
    const definitionId = 'definition-1';
    const agentId = 'conversation-1';
    let persistedConfig: AgentFrameworkConfig = {
      prompts: [{ id: 'system', role: 'system', text: 'first persisted prompt' }],
      plugins: [],
    };
    const definition: AgentDefinition = {
      id: definitionId,
      name: 'Assistant',
      description: 'Base definition',
      systemPrompt: '',
      tools: [],
      agentFrameworkConfig: {
        prompts: [{ id: 'system', role: 'system', text: 'definition fallback' }],
        plugins: [],
      },
      version: '1',
    };
    const getAgentDef = vi.fn(async () => definition);
    const getAgentMetadata = vi.fn(async () =>
      agentInstance({
        id: agentId,
        agentDefId: definitionId,
        agentFrameworkConfig: persistedConfig,
      })
    );
    const services = {
      agentId,
      definitionId,
      agentDefinitionService: createDefinitionService({ getAgentDef }),
      agentInstanceService: createInstanceService({ getAgentMetadata }),
    };

    const firstTurnDefinition = await resolveDesktopAgentDefinition(services);
    persistedConfig = {
      prompts: [{ id: 'system', role: 'system', text: 'second persisted prompt' }],
      plugins: [],
    };
    const secondTurnDefinition = await resolveDesktopAgentDefinition({ ...services, messageFormat: 'wikitext' });

    expect(firstTurnDefinition?.agentFrameworkConfig?.prompts[0]?.text).toBe('first persisted prompt');
    expect(secondTurnDefinition?.agentFrameworkConfig?.prompts[0]?.text).toBe('second persisted prompt');
    expect(secondTurnDefinition?.agentFrameworkConfig?.prompts[1]).toMatchObject({ id: 'tidgi-message-format', role: 'system', source: [] });
    expect(persistedConfig.prompts).toHaveLength(1);
    expect(getAgentDef).toHaveBeenCalledTimes(2);
    expect(getAgentMetadata).toHaveBeenCalledTimes(2);
  });

  it('does not leak overrides from a conversation bound to another definition', async () => {
    const definition: AgentDefinition = {
      id: 'definition-1',
      name: 'Assistant',
      description: 'Base definition',
      systemPrompt: '',
      tools: [],
      agentFrameworkConfig: {
        prompts: [{ id: 'system', role: 'system', text: 'definition prompt' }],
        plugins: [],
      },
      version: '1',
    };

    const resolved = await resolveDesktopAgentDefinition({
      agentId: 'conversation-1',
      definitionId: definition.id,
      agentDefinitionService: createDefinitionService({
        getAgentDef: vi.fn(async () => definition),
      }),
      agentInstanceService: createInstanceService({
        getAgentMetadata: vi.fn(async () =>
          agentInstance({
            agentDefId: 'different-definition',
            agentFrameworkConfig: {
              prompts: [{ id: 'system', role: 'system', text: 'wrong prompt' }],
              plugins: [],
            },
          })
        ),
      }),
    });

    expect(resolved?.agentFrameworkConfig?.prompts[0]?.text).toBe('definition prompt');
  });

  it('keeps an explicit persisted tool disablement in the effective next-turn configuration', async () => {
    const definition = {
      id: 'definition-1',
      name: 'Assistant',
      description: 'Base definition',
      systemPrompt: '',
      tools: ['todoWrite', 'tiddlywiki-plugin', 'mcpClient'],
      plugins: [{ id: 'builtin:todo-write' }, { id: 'builtin:mcp-client' }],
      version: '1',
      agentFrameworkConfig: {
        prompts: [],
        plugins: [
          { id: 'wiki-search-editor', toolId: 'wikiSearch', enabled: false },
          { id: 'old-guide', toolId: 'tiddlywikiPlugin', enabled: true },
          { id: 'todo-editor', toolId: 'todoWrite', enabled: false, todoWriteParam: { todoInjectionTargetId: 'custom-plan' } },
        ],
      },
      agentTools: [
        { toolId: 'wikiSearch', enabled: true, parameters: { wikiSearchParam: { sourceType: 'desktop' } } },
        { toolId: 'todoWrite', enabled: true },
        { toolId: 'tiddlywikiPlugin', enabled: true },
      ],
    };

    const savedDefinition = structuredClone(definition);
    const resolved = await resolveDesktopAgentDefinition({
      agentId: 'conversation-1',
      definitionId: definition.id,
      agentDefinitionService: createDefinitionService({
        getAgentDef: vi.fn(async () => definition),
      }),
      agentInstanceService: createInstanceService({
        getAgentMetadata: vi.fn(async () => agentInstance({ agentDefId: definition.id })),
      }),
    });

    expect(resolved?.agentFrameworkConfig?.plugins?.find(plugin => plugin.toolId === 'wikiSearch')).toMatchObject({
      enabled: false,
      wikiSearchParam: { sourceType: 'desktop' },
    });
    expect(resolved?.agentTools).toEqual([]);
    expect(resolved?.tools).toEqual(['mcpClient']);
    expect(resolved).toMatchObject({ plugins: [{ id: 'builtin:mcp-client' }] });
    expect(resolved?.agentFrameworkConfig?.plugins?.find(plugin => plugin.toolId === 'todoWrite')).toBeUndefined();
    expect(resolved?.agentFrameworkConfig?.plugins?.find(plugin => plugin.toolId === 'tiddlywikiPlugin')).toBeUndefined();
    expect(definition).toEqual(savedDefinition);
  });

  it('uses the per-turn conversation identity supplied by a shared Core runtime', async () => {
    const definition: AgentDefinition = {
      id: 'definition-1',
      name: 'Assistant',
      description: 'Base definition',
      systemPrompt: '',
      tools: [],
      version: '1',
    };
    const getAgentMetadata = vi.fn(async (agentId: string) => agentInstance({ id: agentId }));
    const resolver = createDesktopAgentDefinitionResolver({
      fallbackAgentId: '__memeloop_runtime__',
      agentDefinitionService: createDefinitionService({
        getAgentDef: vi.fn(async () => definition),
      }),
      agentInstanceService: createInstanceService({ getAgentMetadata }),
    });

    await resolver(definition.id, { conversationId: 'real-conversation' });

    expect(getAgentMetadata).toHaveBeenCalledWith('real-conversation');
  });
});

function agentInstance(overrides: Partial<AgentRuntimeView>): AgentRuntimeView {
  return {
    id: 'conversation-1',
    agentDefId: 'definition-1',
    name: 'Conversation',
    status: { state: 'working', modified: new Date(0) },
    created: new Date(0),
    closed: false,
    volatile: false,
    preview: false,
    ...overrides,
  };
}

describe('image tool model assignment availability', () => {
  it('preserves image declarations for Core request capability resolution', async () => {
    const definition: AgentDefinition = {
      id: 'definition',
      name: 'Assistant',
      description: '',
      systemPrompt: '',
      version: '1',
      tools: ['generateImage', 'updateAvatar'],
      agentFrameworkConfig: { prompts: [], plugins: [{ id: 'image', toolId: 'generateImage' }] },
    };
    const resolve = createDesktopAgentDefinitionResolver({
      fallbackAgentId: 'conversation',
      agentDefinitionService: createDefinitionService({ getAgentDef: vi.fn(async () => definition) }),
      agentInstanceService: createInstanceService({ getAgentMetadata: vi.fn(async () => undefined) }),
    });
    const resolved = await resolve('definition');
    expect(resolved?.tools).toEqual(['generateImage', 'updateAvatar']);
    expect(resolved?.agentFrameworkConfig?.plugins).toEqual([{ id: 'image', toolId: 'generateImage' }]);
    expect(definition.tools).toEqual(['generateImage', 'updateAvatar']);
  });
});
