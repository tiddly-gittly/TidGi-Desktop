import type { DesktopAgentConfig } from '@services/agentInstance/interface';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { usePersonaConfigManagement } from '../usePersonaConfigManagement';

const initialConfig: DesktopAgentConfig = { contributions: { prompts: [] } };

describe('usePersonaConfigManagement', () => {
  let getAgentDef: ReturnType<typeof vi.fn>;
  let updateAgentDef: ReturnType<typeof vi.fn>;
  let getPersonaContributionsSchema: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    getAgentDef = vi.fn().mockResolvedValue({
      id: 'definition-1',
      workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
      ...initialConfig,
    });
    updateAgentDef = vi.fn().mockResolvedValue(undefined);
    getPersonaContributionsSchema = vi.fn().mockResolvedValue({ type: 'object' });
    Object.defineProperty(window.service, 'agentDefinition', {
      value: { getAgentDef, updateAgentDef },
      writable: true,
    });
    Object.defineProperty(window.service, 'agentInstance', {
      value: { getPersonaContributionsSchema },
      writable: true,
    });
  });

  it('rolls back local persona edits and exposes an update failure when persistence rejects', async () => {
    updateAgentDef.mockRejectedValueOnce(new Error('backend rejected persona edits'));
    const { result } = renderHook(() => usePersonaConfigManagement({ agentDefId: 'definition-1' }));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    const changedConfig: DesktopAgentConfig = {
      contributions: { prompts: [{ id: 'prompt-1', text: 'changed' }] },
    };
    await act(async () => {
      await expect(result.current.handleConfigChange(changedConfig)).rejects.toThrow('backend rejected persona edits');
    });

    expect(updateAgentDef).toHaveBeenCalledWith({ id: 'definition-1', ...changedConfig });
    expect(result.current.config).toEqual(initialConfig);
    expect(result.current.error).toMatchObject({
      operation: 'update',
      error: expect.any(Error),
    });
  });

  it('does not silently succeed without an agent target', async () => {
    const { result } = renderHook(() => usePersonaConfigManagement());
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
      toolPolicy: { allowedTools: ['conversation_send', 'updateConversationIdentity', 'wikiSearch'], disabledTools: ['wikiSearch'] },
      ...initialConfig,
    });
    Object.assign(window.service.agentInstance, {
      getAgentMetadata: vi.fn(async () => ({
        agentDefId: 'definition-1',
        contributions: { prompts: [{ id: 'system', text: 'Local' }] },
        toolPolicy: { disabledTools: ['updateConversationIdentity', 'custom-tool'] },
        workflowInputs: { brief: 'Local brief' },
      })),
    });
    const { result } = renderHook(() => usePersonaConfigManagement({ agentId: 'chat', agentDefId: 'definition-1' }));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(getAgentDef).toHaveBeenCalledWith('definition-1', 'chat');
    expect(result.current.definition?.toolPolicy).toEqual({
      allowedTools: ['conversation_send', 'updateConversationIdentity', 'wikiSearch'],
      disabledTools: ['wikiSearch'],
    });
    expect(result.current.config).toStrictEqual({
      contributions: { prompts: [{ id: 'system', text: 'Local' }] },
      toolPolicy: { disabledTools: ['updateConversationIdentity', 'custom-tool'] },
      workflowInputs: { brief: 'Local brief' },
    });
    expect(result.current.compactAndPersistConfig).toBeUndefined();
  });

  it('only patches changed siblings, leaving inherited prompts and independently saved workflow inputs alone', async () => {
    const updateAgent = vi.fn();
    const workflowInputs = { brief: 'original' };
    Object.assign(window.service.agentInstance, {
      getAgentMetadata: async () => ({ agentDefId: 'definition-1', workflowInputs }),
      updateAgent,
    });
    const { result } = renderHook(() => usePersonaConfigManagement({ agentId: 'chat' }));
    await waitFor(() => {
      expect(result.current.config).toStrictEqual({ workflowInputs });
    });
    const toolPolicy = { disabledTools: ['wikiSearch'] };
    await act(async () => {
      await result.current.handleConfigChange({ ...result.current.config, toolPolicy });
    });
    expect(updateAgent).toHaveBeenCalledWith('chat', { toolPolicy });
    await act(async () => {
      await result.current.handleConfigChange({ ...result.current.config, contributions: { prompts: [] } });
    });
    expect(updateAgent).toHaveBeenLastCalledWith('chat', { contributions: { prompts: [] } });
  });

  it('only invokes the guarded handoff IPC for compact-and-apply, and leaves prior state intact on failure', async () => {
    const updateAgent = vi.fn();
    const compactAndUpdateAgentConfig = vi.fn().mockRejectedValue(new Error('context still pending'));
    Object.assign(window.service.agentInstance, {
      getAgentMetadata: async () => ({ agentDefId: 'definition-1' }),
      updateAgent,
      compactAndUpdateAgentConfig,
    });
    const { result } = renderHook(() => usePersonaConfigManagement({ agentId: 'chat', agentDefId: 'definition-1' }));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    const draft = { contributions: { prompts: [{ id: 'new' }] } };
    await expect(result.current.compactAndPersistConfig!(draft)).rejects.toThrow('context still pending');
    expect(compactAndUpdateAgentConfig).toHaveBeenCalledWith('chat', 'definition-1', draft);
    expect(updateAgent).not.toHaveBeenCalled();
    expect(updateAgentDef).not.toHaveBeenCalled();
    expect(result.current.config).toStrictEqual({});
    expect(result.current.definition?.contributions).toEqual(initialConfig.contributions);
  });
});
