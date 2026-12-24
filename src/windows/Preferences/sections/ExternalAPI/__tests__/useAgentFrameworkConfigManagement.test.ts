import { act, renderHook, waitFor } from '@testing-library/react';
import type { AgentFrameworkConfig } from 'memeloop';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useAgentFrameworkConfigManagement } from '../useAgentFrameworkConfigManagement';

const initialConfig: AgentFrameworkConfig = { prompts: [], plugins: [] };

describe('useAgentFrameworkConfigManagement', () => {
  let getAgentDef: ReturnType<typeof vi.fn>;
  let updateAgentDef: ReturnType<typeof vi.fn>;
  let getFrameworkConfigSchema: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    getAgentDef = vi.fn().mockResolvedValue({
      id: 'definition-1',
      loopId: 'agent-tool-loop',
      agentFrameworkConfig: initialConfig,
    });
    updateAgentDef = vi.fn().mockResolvedValue(undefined);
    getFrameworkConfigSchema = vi.fn().mockResolvedValue({ type: 'object' });
    Object.defineProperty(window.service, 'agentDefinition', {
      value: { getAgentDef, updateAgentDef },
      writable: true,
    });
    Object.defineProperty(window.service, 'agentInstance', {
      value: { getFrameworkConfigSchema },
      writable: true,
    });
  });

  it('rolls back local framework config and exposes an update failure when persistence rejects', async () => {
    updateAgentDef.mockRejectedValueOnce(new Error('backend rejected framework config'));
    const { result } = renderHook(() => useAgentFrameworkConfigManagement({ agentDefId: 'definition-1' }));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    const changedConfig: AgentFrameworkConfig = {
      prompts: [{ id: 'prompt-1', text: 'changed' }],
      plugins: [],
    };
    await act(async () => {
      await expect(result.current.handleConfigChange(changedConfig)).rejects.toThrow('backend rejected framework config');
    });

    expect(result.current.config).toEqual(initialConfig);
    expect(result.current.error).toMatchObject({
      operation: 'update',
      error: expect.any(Error),
    });
  });

  it('does not silently succeed without an agent target', async () => {
    const { result } = renderHook(() => useAgentFrameworkConfigManagement());
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      await expect(result.current.persistConfig(initialConfig)).rejects.toThrow('agent ID or definition ID');
    });
    expect(result.current.error).toMatchObject({ operation: 'update', error: expect.any(Error) });
  });

  it('loads conversation overrides and their complete persona catalog, including disabled and declaration-only tools', async () => {
    getAgentDef.mockResolvedValue({
      id: 'definition-1',
      tools: ['conversation_send'],
      agentTools: [{ toolId: 'updateConversationIdentity' }, { toolId: 'wikiSearch', enabled: true }],
      agentFrameworkConfig: initialConfig,
    });
    Object.assign(window.service.agentInstance, {
      getAgentMetadata: vi.fn(async () => ({
        agentDefId: 'definition-1',
        agentFrameworkConfig: {
          prompts: [{ id: 'system', text: 'Local' }],
          plugins: [{ id: 'custom-id', toolId: 'wikiSearch', enabled: false }],
          disabledTools: ['updateConversationIdentity', 'custom-tool'],
        },
      })),
    });
    const { result } = renderHook(() => useAgentFrameworkConfigManagement({ agentId: 'chat', agentDefId: 'definition-1' }));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(getAgentDef).toHaveBeenCalledWith('definition-1', 'chat');
    expect(result.current.definition?.tools).toEqual(['conversation_send']);
    expect(result.current.config).toMatchObject({
      prompts: [{ id: 'system', text: 'Local' }],
      disabledTools: ['updateConversationIdentity', 'custom-tool'],
      plugins: expect.arrayContaining([
        expect.objectContaining({ toolId: 'wikiSearch', enabled: false }),
        expect.objectContaining({ toolId: 'updateConversationIdentity', enabled: false }),
      ]),
    });
    expect(result.current.compactAndPersistConfig).toBeUndefined();
  });

  it('only invokes the guarded handoff IPC for compact-and-apply, and leaves prior state intact on failure', async () => {
    const updateAgent = vi.fn();
    const compactAndUpdateAgentConfig = vi.fn().mockRejectedValue(new Error('context still pending'));
    Object.assign(window.service.agentInstance, {
      getAgentMetadata: async () => ({ agentDefId: 'definition-1' }),
      updateAgent,
      compactAndUpdateAgentConfig,
    });
    const { result } = renderHook(() => useAgentFrameworkConfigManagement({ agentId: 'chat', agentDefId: 'definition-1' }));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    const draft = { prompts: [{ id: 'new' }], plugins: [] };
    await expect(result.current.compactAndPersistConfig!(draft)).rejects.toThrow('context still pending');
    expect(compactAndUpdateAgentConfig).toHaveBeenCalledWith('chat', 'definition-1', draft);
    expect(updateAgent).not.toHaveBeenCalled();
    expect(updateAgentDef).not.toHaveBeenCalled();
    expect(result.current.config).toEqual(initialConfig);
  });
});
