import { listDesktopExecutionModels } from '@/pages/Agent/adapters/DesktopAgentExecutionCoordinator';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { AgentModelConfig, ModelAssignments, ProviderAccountConfig } from 'memeloop';
import { BehaviorSubject } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useAIConfigManagement } from '../useAIConfigManagement';

vi.mock('@/pages/Agent/adapters/DesktopAgentExecutionCoordinator', () => ({ listDesktopExecutionModels: vi.fn() }));

const assignments: ModelAssignments = {
  default: {
    providerId: 'openai-main',
    modelId: 'reasoning',
    parameters: {
      temperature: 0.7,
      topP: 0.95,
      maxOutputTokens: 4096,
      reasoningEffort: 'high',
    },
  },
};

const accounts: ProviderAccountConfig[] = [{
  providerId: 'openai-main',
  providerType: 'openai',
  enabled: true,
  secretRef: 'ai-provider/openai-main',
  models: [
    { modelId: 'reasoning', wireModelId: 'gpt-5.6', apiMode: 'responses' },
    { modelId: 'fast', wireModelId: 'gpt-5.6-mini', apiMode: 'responses' },
  ],
}];

describe('useAIConfigManagement', () => {
  let configSubject: BehaviorSubject<ModelAssignments>;
  let accountsSubject: BehaviorSubject<ProviderAccountConfig[]>;
  let getAIConfig: ReturnType<typeof vi.fn<() => Promise<ModelAssignments>>>;
  let getProviderAccounts: ReturnType<typeof vi.fn<() => Promise<ProviderAccountConfig[]>>>;
  let updateDefaultAIConfig: ReturnType<typeof vi.fn<(config: ModelAssignments) => Promise<void>>>;
  let deleteFieldFromDefaultAIConfig: ReturnType<typeof vi.fn<(field: keyof ModelAssignments) => Promise<void>>>;
  let log: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    configSubject = new BehaviorSubject(assignments);
    accountsSubject = new BehaviorSubject(accounts);
    getAIConfig = vi.fn().mockResolvedValue(assignments);
    getProviderAccounts = vi.fn().mockResolvedValue(accounts);
    updateDefaultAIConfig = vi.fn().mockResolvedValue(undefined);
    deleteFieldFromDefaultAIConfig = vi.fn().mockResolvedValue(undefined);
    log = vi.fn();

    Object.defineProperties(window.service.externalAPI, {
      getAIConfig: { value: getAIConfig, writable: true },
      getProviderAccounts: { value: getProviderAccounts, writable: true },
      updateDefaultAIConfig: { value: updateDefaultAIConfig, writable: true },
      deleteFieldFromDefaultAIConfig: { value: deleteFieldFromDefaultAIConfig, writable: true },
    });
    Object.defineProperty(window.observables, 'externalAPI', {
      value: {
        defaultConfig$: configSubject,
        providerAccounts$: accountsSubject,
      },
      writable: true,
    });
    Object.defineProperty(window.service.native, 'log', { value: log, writable: true });
  });

  it('loads and observes exact provider accounts and model assignments', async () => {
    const { result } = renderHook(() => useAIConfigManagement());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.config).toEqual(assignments);
    expect(result.current.accounts).toEqual(accounts);
    expect(getAIConfig).toHaveBeenCalledOnce();
    expect(getProviderAccounts).toHaveBeenCalledOnce();

    const updatedAccounts: ProviderAccountConfig[] = [{
      providerId: '提供方2',
      providerType: 'openai-compatible',
      baseUrl: 'https://models.example.test/v1',
      models: [{ modelId: 'logical', wireModelId: 'vendor/model-v2', apiMode: 'chat-completions' }],
    }];
    act(() => {
      accountsSubject.next(updatedAccounts);
    });
    await waitFor(() => {
      expect(result.current.accounts).toEqual(updatedAccounts);
    });
    expect(result.current.accounts[0]?.providerId).toBe('提供方2');
  });

  it('preserves parameters while changing only the canonical default selection', async () => {
    const { result } = renderHook(() => useAIConfigManagement());
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    const selection: AgentModelConfig = { providerId: 'openai-main', modelId: 'fast' };
    await act(async () => result.current.handleModelChange(selection));

    const expected: ModelAssignments = {
      default: {
        ...selection,
        parameters: assignments.default?.parameters,
      },
    };
    expect(result.current.config).toEqual(expected);
    expect(updateDefaultAIConfig).toHaveBeenCalledWith(expected);
  });

  it('rolls back a rejected model update and exposes an update failure', async () => {
    updateDefaultAIConfig.mockRejectedValueOnce(new Error('backend rejected model update'));
    const { result } = renderHook(() => useAIConfigManagement());
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      await expect(result.current.handleModelChange({ providerId: 'openai-main', modelId: 'fast' }))
        .rejects.toThrow('backend rejected model update');
    });

    expect(result.current.config).toEqual(assignments);
    expect(result.current.error).toMatchObject({
      operation: 'update',
      error: expect.any(Error),
    });
  });

  it('rolls back a rejected model clear and exposes a clear failure', async () => {
    deleteFieldFromDefaultAIConfig.mockRejectedValueOnce(new Error('backend rejected model clear'));
    const { result } = renderHook(() => useAIConfigManagement());
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      await expect(result.current.handleFieldClear('default')).rejects.toThrow('backend rejected model clear');
    });

    expect(result.current.config).toEqual(assignments);
    expect(result.current.error).toMatchObject({
      operation: 'clear',
      error: expect.any(Error),
    });
    expect(updateDefaultAIConfig).not.toHaveBeenCalled();
  });

  it('persists and reloads an instance override as one canonical AgentModelConfig', async () => {
    let persistedModelConfig: AgentModelConfig | undefined = {
      providerId: 'openai-main',
      modelId: 'reasoning',
      parameters: { temperature: 0.3, reasoningEffort: 'medium' },
    };
    const updateAgent = vi.fn(async (_agentId: string, update: { modelConfig?: AgentModelConfig }) => {
      persistedModelConfig = update.modelConfig;
    });
    Object.defineProperty(window.service, 'agentInstance', {
      value: {
        getAgentMetadata: vi.fn(async () => ({
          id: 'conversation-1',
          agentDefId: 'definition-1',
          modelConfig: persistedModelConfig,
        })),
        updateAgent,
      },
      writable: true,
    });

    const { result, unmount } = renderHook(() => useAIConfigManagement({ agentId: 'conversation-1' }));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => result.current.handleModelChange({ providerId: 'openai-main', modelId: 'fast' }));
    expect(updateAgent).toHaveBeenCalledWith('conversation-1', {
      modelConfig: {
        ownerPeerId: 'test-peer-id',
        providerId: 'openai-main',
        modelId: 'fast',
        parameters: { temperature: 0.3, reasoningEffort: 'medium' },
      },
    });

    unmount();
    const reloaded = renderHook(() => useAIConfigManagement({ agentId: 'conversation-1' }));
    await waitFor(() => {
      expect(reloaded.result.current.loading).toBe(false);
    });
    expect(reloaded.result.current.config).toEqual({
      ownerPeerId: 'test-peer-id',
      providerId: 'openai-main',
      modelId: 'fast',
      parameters: { temperature: 0.3, reasoningEffort: 'medium' },
    });
    expect('handleEmbeddingModelChange' in reloaded.result.current).toBe(false);
  });

  it('does not let global observable updates overwrite an instance selection', async () => {
    Object.defineProperty(window.service, 'agentInstance', {
      value: {
        getAgentMetadata: vi.fn().mockResolvedValue({
          id: 'conversation-1',
          modelConfig: { providerId: 'openai-main', modelId: 'reasoning' },
        }),
      },
      writable: true,
    });
    const { result } = renderHook(() => useAIConfigManagement({ agentId: 'conversation-1' }));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    act(() => {
      configSubject.next({ default: { providerId: 'openai-main', modelId: 'fast' } });
    });
    expect(result.current.config?.modelId).toBe('reasoning');
  });

  it.each(['resolve', 'reject'] as const)('refreshes a synced override after a concurrent local save (%s)', async outcome => {
    const initial = { ...assignments.default!, ownerPeerId: 'mac' };
    let persisted = initial;
    const save = Promise.withResolvers<undefined>();
    const getAgentMetadata = vi.fn(async () => ({ modelConfig: persisted }));
    Object.defineProperty(window.service, 'agentInstance', {
      value: { getAgentMetadata, updateAgent: vi.fn(() => save.promise) },
      writable: true,
    });
    const { result, rerender } = renderHook((snapshotModel: AgentModelConfig) => useAIConfigManagement({ agentId: 'chat', snapshotModel }), {
      initialProps: initial,
    });
    await waitFor(() => {
      expect(result.current.config).toEqual(initial);
    });
    persisted = { ...initial, ownerPeerId: 'windows' };
    rerender(persisted);
    await waitFor(() => {
      expect(result.current.config).toEqual(persisted);
    });
    let completion!: Promise<void>;
    act(() => {
      completion = result.current.handleParametersChange({ temperature: 0.1 }).catch(() => undefined);
    });
    persisted = { ...persisted, parameters: { temperature: 0.5 } };
    rerender(persisted);
    expect(result.current.config?.parameters?.temperature).toBe(0.1);
    await act(async () => {
      if (outcome === 'reject') save.reject(new Error('failed'));
      else save.resolve(undefined);
      await completion;
    });
    await waitFor(() => {
      expect(result.current.config).toEqual(persisted);
    });
    expect(result.current.saving).toBe(false);
  });

  it('follows inherited defaults until parameters are saved to the current conversation', async () => {
    let persisted: AgentModelConfig | undefined;
    const updateAgent = vi.fn(async (_id: string, update: { modelConfig: AgentModelConfig }) => {
      persisted = update.modelConfig;
    });
    Object.defineProperty(window.service, 'agentInstance', {
      value: { getAgentMetadata: vi.fn(async () => ({ id: 'conversation-1', modelConfig: persisted })), updateAgent },
      writable: true,
    });
    const { result, unmount } = renderHook(() => useAIConfigManagement({ agentId: 'conversation-1' }));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    act(() => {
      configSubject.next({ default: { ...assignments.default!, modelId: 'fast' } });
    });
    expect(result.current.config?.modelId).toBe('fast');
    await act(async () =>
      result.current.handleParametersChange({
        ...result.current.config?.parameters,
        reasoningEffort: 'low',
      })
    );
    expect(updateAgent).toHaveBeenCalledWith('conversation-1', {
      modelConfig: { ...assignments.default, ownerPeerId: 'test-peer-id', modelId: 'fast', parameters: { ...assignments.default?.parameters, reasoningEffort: 'low' } },
    });
    expect(updateDefaultAIConfig).not.toHaveBeenCalled();
    act(() => {
      configSubject.next(assignments);
    });
    expect(result.current.config?.modelId).toBe('fast');
    unmount();
    const reloaded = renderHook(() => useAIConfigManagement({ agentId: 'conversation-1' }));
    await waitFor(() => {
      expect(reloaded.result.current.loading).toBe(false);
    });
    expect(reloaded.result.current.config).toEqual(persisted);
  });

  it('ignores an older conversation load after switching conversations', async () => {
    let resolveFirst!: (value: { modelConfig: AgentModelConfig }) => void;
    const first = new Promise<{ modelConfig: AgentModelConfig }>(resolve => {
      resolveFirst = resolve;
    });
    const secondConfig: AgentModelConfig = { providerId: 'openai-main', modelId: 'fast' };
    const getAgentMetadata = vi.fn((id: string) => id === 'first' ? first : Promise.resolve({ modelConfig: secondConfig }));
    Object.defineProperty(window.service, 'agentInstance', { value: { getAgentMetadata }, writable: true });
    const { result, rerender } = renderHook(({ id }) => useAIConfigManagement({ agentId: id }), { initialProps: { id: 'first' } });
    await waitFor(() => {
      expect(getAgentMetadata).toHaveBeenCalledWith('first');
    });
    rerender({ id: 'second' });
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    await act(async () => {
      resolveFirst({ modelConfig: assignments.default! });
    });
    expect(result.current.config).toEqual({ ...secondConfig, ownerPeerId: 'test-peer-id' });
  });

  it('drops incompatible settings on model change while preserving unrelated parameters', async () => {
    const catalogAccounts: ProviderAccountConfig[] = [{
      ...accounts[0],
      catalogProvider: {
        id: 'custom',
        name: 'Custom',
        env: [],
        models: [{
          id: 'fast',
          name: 'Fast',
          attachment: false,
          reasoning: true,
          toolCall: true,
          reasoningEfforts: ['low'],
          temperature: false,
          limit: { output: 1024 },
        }],
      },
    }];
    accountsSubject.next(catalogAccounts);
    const updateAgent = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.service, 'agentInstance', {
      value: { getAgentMetadata: vi.fn().mockResolvedValue({ modelConfig: assignments.default }), updateAgent },
      writable: true,
    });
    const { result } = renderHook(() => useAIConfigManagement({ agentId: 'conversation-1' }));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    await act(async () => result.current.handleModelChange({ providerId: 'openai-main', modelId: 'fast' }));
    expect(updateAgent).toHaveBeenCalledWith('conversation-1', {
      modelConfig: { ownerPeerId: 'test-peer-id', providerId: 'openai-main', modelId: 'fast', parameters: { topP: 0.95 } },
    });
  });

  it('uses only the selected device’s parameter limits and retains the owner when editing', async () => {
    const remote = {
      ...accounts[0],
      secretRef: undefined,
      ownerPeerId: 'windows',
      ownerDisplayName: 'Windows',
      catalogProvider: {
        id: 'custom',
        name: 'Custom',
        env: [],
        models: [{ id: 'gpt-5.6', name: 'Reasoning', attachment: false, reasoning: true, toolCall: true, temperature: false }],
      },
    };
    vi.mocked(window.service.deviceNetwork.listSharedModelAccounts).mockResolvedValueOnce([remote]);
    const updateAgent = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.service, 'agentInstance', {
      value: { getAgentMetadata: vi.fn().mockResolvedValue({ modelConfig: assignments.default }), updateAgent },
      writable: true,
    });
    const { result } = renderHook(() => useAIConfigManagement({ agentId: 'conversation-1' }));
    await waitFor(() => {
      expect(result.current.accounts.map(account => account.ownerPeerId)).toEqual(['test-peer-id', 'windows']);
    });
    const selection = { providerId: 'openai-main', modelId: 'reasoning', ownerPeerId: 'windows' };
    await act(async () => result.current.handleModelChange(selection));
    expect(result.current.config?.parameters?.temperature).toBeUndefined();
    await act(async () => result.current.handleParametersChange({ maxOutputTokens: 512 }));
    expect(updateAgent).toHaveBeenLastCalledWith('conversation-1', { modelConfig: { ...selection, parameters: { maxOutputTokens: 512 } } });
  });

  it.each([true, false])('retries a missing execution model once before reporting availability (recovered: %s)', async recovered => {
    const remote = { ...accounts[0], secretRef: undefined, ownerPeerId: 'windows', ownerDisplayName: 'Windows' };
    const list = vi.mocked(listDesktopExecutionModels).mockResolvedValueOnce([]).mockResolvedValueOnce(recovered ? [remote] : []);
    const modelConfig = { ...assignments.default!, ownerPeerId: 'windows' };
    Object.defineProperty(window.service, 'agentInstance', {
      value: { getAgentMetadata: vi.fn().mockResolvedValue({ modelConfig }) },
      writable: true,
    });
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useAIConfigManagement({ agentId: 'chat', agentDefId: 'def', executionPeerId: 'windows', devices: [] }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.directoryLoading).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(result.current.directoryLoading).toBe(false);
      expect(result.current.accounts).toEqual(recovered ? [remote] : []);
      expect(result.current.config).toEqual(modelConfig);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows only the execution host’s directory and cancels earlier targets without replacing the local default', async () => {
    const remote = { ...accounts[0], secretRef: undefined, ownerPeerId: 'windows', ownerDisplayName: 'Windows' };
    const first = Promise.withResolvers<typeof remote[]>();
    const list = vi.mocked(listDesktopExecutionModels);
    list.mockReturnValueOnce(first.promise).mockResolvedValueOnce([remote]).mockRejectedValueOnce(new Error('offline'));
    Object.defineProperty(window.service, 'agentInstance', {
      value: { getAgentMetadata: vi.fn().mockResolvedValue({ id: 'chat' }) },
      writable: true,
    });
    const { result, rerender } = renderHook((executionPeerId: string | undefined) => useAIConfigManagement({ agentId: 'chat', agentDefId: 'definition', executionPeerId }), {
      initialProps: 'old-host',
    });
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.accounts).toEqual([]);
    expect(list).toHaveBeenCalledWith('old-host', 'chat', 'definition', expect.any(AbortSignal));
    rerender('mwc');
    expect(list.mock.calls[0][3].aborted).toBe(true);
    await waitFor(() => {
      expect(result.current.accounts).toEqual([remote]);
    });
    await act(async () => {
      first.resolve([]);
    });
    expect(result.current.accounts).toEqual([remote]);
    expect(result.current.config?.ownerPeerId).toBe('test-peer-id');
    rerender('offline');
    expect(result.current.accounts).toEqual([]);
    await waitFor(() => {
      expect(result.current.directoryLoading).toBe(false);
    });
    expect(result.current.accounts).toEqual([]);
    rerender(undefined);
    await waitFor(() => {
      expect(result.current.directoryLoading).toBe(false);
    });
    expect(result.current.accounts.map(account => account.ownerPeerId)).toEqual(['test-peer-id']);
  });

  it('does not roll back another conversation when an earlier save fails', async () => {
    let rejectSave!: (error: Error) => void;
    const pendingSave = new Promise<void>((_resolve, reject) => {
      rejectSave = reject;
    });
    const updateAgent = vi.fn(() => pendingSave);
    Object.defineProperty(window.service, 'agentInstance', {
      value: {
        getAgentMetadata: vi.fn(async (id: string) => ({
          modelConfig: { providerId: 'openai-main', modelId: id === 'first' ? 'reasoning' : 'fast' },
        })),
        updateAgent,
      },
      writable: true,
    });
    const { result, rerender } = renderHook(({ id }) => useAIConfigManagement({ agentId: id }), { initialProps: { id: 'first' } });
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    let completion!: Promise<void>;
    act(() => {
      completion = result.current.handleParametersChange({ reasoningEffort: 'low' }).catch(() => undefined);
    });
    rerender({ id: 'second' });
    await waitFor(() => {
      expect(result.current.config?.modelId).toBe('fast');
    });
    await act(async () => {
      rejectSave(new Error('old save failed'));
      await completion;
    });
    expect(result.current.config?.modelId).toBe('fast');
    expect(result.current.error).toBeUndefined();
    expect(updateAgent).toHaveBeenCalledWith('first', expect.anything());
  });

  it('unsubscribes both observables on unmount', async () => {
    const configSubscribe = vi.spyOn(configSubject, 'subscribe');
    const accountsSubscribe = vi.spyOn(accountsSubject, 'subscribe');
    const { unmount } = renderHook(() => useAIConfigManagement());
    await waitFor(() => {
      expect(configSubscribe).toHaveBeenCalledOnce();
    });

    const configSubscription = configSubscribe.mock.results[0]?.value;
    const accountsSubscription = accountsSubscribe.mock.results[0]?.value;
    const configUnsubscribe = vi.spyOn(configSubscription, 'unsubscribe');
    const accountsUnsubscribe = vi.spyOn(accountsSubscription, 'unsubscribe');
    unmount();

    expect(configUnsubscribe).toHaveBeenCalledOnce();
    expect(accountsUnsubscribe).toHaveBeenCalledOnce();
  });

  it('logs initialization failures and leaves loading state', async () => {
    getAIConfig.mockRejectedValueOnce(new Error('Failed to load'));
    const { result } = renderHook(() => useAIConfigManagement());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(log).toHaveBeenCalledWith(
      'error',
      'Failed to load AI configuration',
      expect.objectContaining({ function: 'useAIConfigManagement.fetchConfig' }),
    );
  });
});
