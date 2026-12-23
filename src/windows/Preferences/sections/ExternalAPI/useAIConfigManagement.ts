import { listDesktopExecutionModels } from '@/pages/Agent/adapters/DesktopAgentExecutionCoordinator';
import { hasUsableProviderCredentialReference } from '@/services/externalAPI/providerCredentials';
import { getModelParameterFields } from '@memeloop/react-ui/agent/core';
import { type AgentModelConfig, type AgentModelParameters, type ModelAssignments, type ProviderAccountConfig, sameModelSelection } from 'memeloop';
import type { SharedModelAccount } from 'memeloop/device-network';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type ScopedAIConfigManagementProps =
  | { agentId: string; agentDefId: string; snapshotModel?: AgentModelConfig; executionPeerId?: string }
  | { agentId: string; agentDefId?: string; snapshotModel?: AgentModelConfig; executionPeerId?: undefined }
  | { agentDefId: string; agentId?: undefined; snapshotModel?: undefined; executionPeerId?: undefined };

type UseAIConfigManagementProps = ScopedAIConfigManagementProps | {
  agentDefId?: undefined;
  agentId?: undefined;
  snapshotModel?: undefined;
  executionPeerId?: undefined;
};

export type AIConfigOperation = 'load' | 'update' | 'clear';

export interface AIConfigFailure {
  operation: AIConfigOperation;
  error: Error;
}

interface AIConfigManagementBase {
  loading: boolean;
  /** The last failed operation. The UI maps the operation to a localized message. */
  error?: AIConfigFailure;
  clearError?: () => void;
  accounts: ProviderAccountConfig[];
  setAccounts: React.Dispatch<React.SetStateAction<ProviderAccountConfig[]>>;
  saving: boolean;
  handleParametersChange: (parameters: AgentModelParameters) => Promise<void>;
}

interface GlobalAIConfigManagementResult extends AIConfigManagementBase {
  config: ModelAssignments | null;
  handleModelChange: (selection: AgentModelConfig) => Promise<void>;
  handleEmbeddingModelChange: (selection: AgentModelConfig) => Promise<void>;
  handleSpeechModelChange: (selection: AgentModelConfig) => Promise<void>;
  handleImageGenerationModelChange: (selection: AgentModelConfig) => Promise<void>;
  handleTranscriptionsModelChange: (selection: AgentModelConfig) => Promise<void>;
  handleFreeModelChange: (selection: AgentModelConfig) => Promise<void>;
  handleConfigChange: (newConfig: ModelAssignments) => Promise<void>;
  handleFieldClear: (key: keyof ModelAssignments) => Promise<void>;
}

/** The renderer API for a definition or instance model override. */
export interface ScopedAIConfigManagementResult extends AIConfigManagementBase {
  accounts: SharedModelAccount[];
  directoryLoading: boolean;
  refreshSharedAccounts: () => void;
  config: AgentModelConfig | null;
  handleModelChange: (selection: AgentModelConfig) => Promise<void>;
}

export function selectedAccount(accounts: SharedModelAccount[], config: AgentModelConfig | null) {
  return accounts.find(account => account.ownerPeerId === config?.ownerPeerId && account.providerId === config?.providerId);
}

export function catalogModel(account: ProviderAccountConfig | undefined, modelId: string | undefined) {
  const route = account?.models.find(route => route.modelId === modelId);
  return account?.catalogProvider?.models.find(model => model.id === modelId) ??
    account?.catalogProvider?.models.find(model => model.id === route?.wireModelId);
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

async function loadScopedModel(agentId?: string, definitionId?: string) {
  if (agentId) {
    const agent = await window.service.agentInstance.getAgentMetadata(agentId);
    if (agent?.modelConfig) return agent.modelConfig;
    definitionId = agent?.agentDefId;
  }
  return definitionId ? (await window.service.agentDefinition.getAgentDef(definitionId))?.modelConfig : undefined;
}

export function useAIConfigManagement(): GlobalAIConfigManagementResult;
export function useAIConfigManagement(props: ScopedAIConfigManagementProps): ScopedAIConfigManagementResult;
export function useAIConfigManagement(props: UseAIConfigManagementProps): GlobalAIConfigManagementResult | ScopedAIConfigManagementResult;
export function useAIConfigManagement(
  { agentDefId, agentId, snapshotModel, executionPeerId }: UseAIConfigManagementProps = {},
): GlobalAIConfigManagementResult | ScopedAIConfigManagementResult {
  const isScoped = agentId !== undefined || agentDefId !== undefined;
  const [loading, setLoading] = useState(true);
  const [globalConfig, setGlobalConfig] = useState<ModelAssignments | null>(null);
  const [scopedConfig, setScopedConfig] = useState<AgentModelConfig | null>(null);
  const [accounts, setAccounts] = useState<ProviderAccountConfig[]>([]);
  const [localOwner, setLocalOwner] = useState<Pick<SharedModelAccount, 'ownerPeerId' | 'ownerDisplayName'>>();
  const [directory, setDirectory] = useState<{ key: string; accounts: readonly SharedModelAccount[] }>();
  const directoryKey = JSON.stringify([executionPeerId, agentId, agentDefId]);
  const modelAccounts = useMemo(() => [
    ...(!executionPeerId && localOwner ? accounts.filter(hasUsableProviderCredentialReference).map(account => ({ ...account, ...localOwner })) : []),
    ...(directory?.key === directoryKey ? directory.accounts : []),
  ], [accounts, localOwner, executionPeerId, directory, directoryKey]);
  const [refreshId, setRefreshId] = useState(0);
  const refreshSharedAccounts = useCallback(() => {
    setRefreshId(id => id + 1);
  }, []);
  useEffect(() => {
    if (!isScoped) return;
    const controller = new AbortController();
    const request = executionPeerId
      ? listDesktopExecutionModels(executionPeerId, agentId, agentDefId, controller.signal)
      : window.service.deviceNetwork.listSharedModelAccounts();
    void request.catch(() => []).then(accounts => {
      if (!controller.signal.aborted) setDirectory({ key: directoryKey, accounts });
    });
    return () => {
      controller.abort();
    };
  }, [isScoped, executionPeerId, agentId, agentDefId, directoryKey, refreshId]);
  const [error, setError] = useState<AIConfigFailure>();
  const [saving, setSaving] = useState(false);
  const scopeKey = `${agentId ?? ''}:${agentDefId ?? ''}`;
  const currentScope = useRef(scopeKey);
  currentScope.current = scopeKey;
  const mutation = useRef(0);
  const snapshotKey = JSON.stringify(snapshotModel);
  const loadedSnapshot = useRef(snapshotKey);

  // An open tab can receive a new model while a local edit is pending. Re-read
  // the committed override after that edit settles, including on rollback.
  useEffect(() => {
    if (!agentId || loading || saving || loadedSnapshot.current === snapshotKey) return;
    let cancelled = false;
    const operation = mutation.current;
    void loadScopedModel(agentId).then(model => {
      if (cancelled || mutation.current !== operation) return;
      loadedSnapshot.current = snapshotKey;
      setScopedConfig(model ?? null);
    }, (error: unknown) => {
      if (!cancelled) setError({ operation: 'load', error: toError(error) });
    });
    return () => {
      cancelled = true;
    };
  }, [agentId, loading, saving, snapshotKey]);

  useEffect(() => {
    let cancelled = false;
    let receivedGlobalUpdate = false;
    let receivedAccountsUpdate = false;
    mutation.current += 1;
    setScopedConfig(null);
    setSaving(false);
    const fetchConfig = async () => {
      try {
        setLoading(true);
        setError(undefined);
        const [globalConfig, agentModelConfig, providerAccounts, device] = await Promise.all([
          window.service.externalAPI.getAIConfig(),
          loadScopedModel(agentId, agentDefId),
          window.service.externalAPI.getProviderAccounts(),
          isScoped ? window.service.deviceNetwork.getLocalIdentity() : undefined,
        ]);
        if (cancelled) return;
        if (device) setLocalOwner({ ownerPeerId: device.peerId, ownerDisplayName: device.deviceName });
        setScopedConfig(agentModelConfig ?? null);
        if (!receivedGlobalUpdate) setGlobalConfig(globalConfig);
        if (!receivedAccountsUpdate) setAccounts(providerAccounts);

        setLoading(false);
      } catch (error) {
        if (cancelled) return;
        const normalizedError = toError(error);
        setGlobalConfig(null);
        setScopedConfig(null);
        setError({ operation: 'load', error: normalizedError });
        void window.service.native.log('error', 'Failed to load AI configuration', {
          function: 'useAIConfigManagement.fetchConfig',
          error: normalizedError,
        });
        setLoading(false);
      }
    };

    void fetchConfig();

    // Subscribe to config changes from backend
    const configSubscription = window.observables.externalAPI.defaultConfig$.subscribe(updatedConfig => {
      receivedGlobalUpdate = true;
      setGlobalConfig(updatedConfig);
    });

    const providerAccountsSubscription = window.observables.externalAPI.providerAccounts$.subscribe(updatedAccounts => {
      receivedAccountsUpdate = true;
      setAccounts(updatedAccounts);
    });

    return () => {
      cancelled = true;
      configSubscription.unsubscribe();
      providerAccountsSubscription.unsubscribe();
    };
  }, [agentDefId, agentId, isScoped]);

  const updateScopedConfig = useCallback(async (updatedConfig: AgentModelConfig) => {
    if (agentId) {
      await window.service.agentInstance.updateAgent(agentId, { modelConfig: updatedConfig });
    } else if (agentDefId) {
      await window.service.agentDefinition.updateAgentDef({
        id: agentDefId,
        modelConfig: updatedConfig,
      });
    }
  }, [agentId, agentDefId]);

  const updateGlobalSelection = useCallback(async (
    key: keyof ModelAssignments,
    selection: AgentModelConfig,
  ) => {
    if (!globalConfig) return;
    const previousConfig = globalConfig;
    const updatedConfig: ModelAssignments = { ...globalConfig, [key]: selection };
    setGlobalConfig(updatedConfig);
    setError(undefined);
    try {
      await window.service.externalAPI.updateDefaultAIConfig(updatedConfig);
    } catch (error) {
      const normalizedError = toError(error);
      setGlobalConfig(previousConfig);
      setError({ operation: 'update', error: normalizedError });
      void window.service.native.log('error', 'Failed to update model assignment', {
        function: 'useAIConfigManagement.updateSelection',
        key,
        error: normalizedError,
      });
      throw normalizedError;
    }
  }, [globalConfig]);

  const handleGlobalModelChange = useCallback(async (selection: AgentModelConfig) => {
    await updateGlobalSelection('default', {
      ...selection,
      ...(globalConfig?.default?.parameters === undefined
        ? {}
        : { parameters: globalConfig.default.parameters }),
    });
  }, [globalConfig?.default?.parameters, updateGlobalSelection]);
  const inheritedConfig = scopedConfig ?? globalConfig?.default;
  const effectiveConfig = inheritedConfig && !inheritedConfig.ownerPeerId
    ? { ...inheritedConfig, ownerPeerId: localOwner?.ownerPeerId }
    : inheritedConfig;
  const handleScopedModelChange = useCallback(async (selection: AgentModelConfig) => {
    const operation = ++mutation.current;
    const previousConfig = scopedConfig;
    const ownerPeerId = selection.ownerPeerId ?? localOwner?.ownerPeerId;
    const parameters = selection.parameters ?? effectiveConfig?.parameters;
    const updatedConfig: AgentModelConfig = {
      providerId: selection.providerId,
      modelId: selection.modelId,
      ...(ownerPeerId !== undefined && { ownerPeerId }),
      ...(parameters !== undefined && { parameters }),
    };
    const account = selectedAccount(modelAccounts, updatedConfig);
    const model = catalogModel(account, updatedConfig.modelId);
    const modelChanged = !sameModelSelection(effectiveConfig, updatedConfig);
    if (modelChanged && model && updatedConfig.parameters) {
      updatedConfig.parameters = { ...updatedConfig.parameters };
      const effort = getModelParameterFields(model, account?.catalogProvider).find(field => field.key === 'reasoningEffort');
      if (updatedConfig.parameters.reasoningEffort && !effort?.options.includes(updatedConfig.parameters.reasoningEffort)) delete updatedConfig.parameters.reasoningEffort;
      if (model.temperature === false) delete updatedConfig.parameters.temperature;
      if (model.limit?.output && (updatedConfig.parameters.maxOutputTokens ?? 0) > model.limit.output) {
        delete updatedConfig.parameters.maxOutputTokens;
      }
    }
    setScopedConfig(updatedConfig);
    setError(undefined);
    setSaving(true);
    try {
      await updateScopedConfig(updatedConfig);
    } catch (error) {
      const normalizedError = toError(error);
      if (currentScope.current === scopeKey && mutation.current === operation) {
        setScopedConfig(previousConfig);
        setError({ operation: 'update', error: normalizedError });
      }
      void window.service.native.log('error', 'Failed to update model assignment', {
        function: 'useAIConfigManagement.handleScopedModelChange',
        error: normalizedError,
      });
      throw normalizedError;
    } finally {
      if (currentScope.current === scopeKey && mutation.current === operation) setSaving(false);
    }
  }, [scopedConfig, effectiveConfig, localOwner, modelAccounts, scopeKey, updateScopedConfig]);
  const handleParametersChange = useCallback(async (parameters: AgentModelParameters) => {
    const config = isScoped ? scopedConfig ?? globalConfig?.default : globalConfig?.default;
    if (!config) return;
    if (isScoped) {
      await handleScopedModelChange({ ...config, parameters });
    } else {
      await updateGlobalSelection('default', { ...config, parameters });
    }
  }, [isScoped, scopedConfig, globalConfig?.default, handleScopedModelChange, updateGlobalSelection]);
  const handleEmbeddingModelChange = useCallback(
    (selection: AgentModelConfig) => updateGlobalSelection('embedding', selection),
    [updateGlobalSelection],
  );
  const handleSpeechModelChange = useCallback(
    (selection: AgentModelConfig) => updateGlobalSelection('speech', selection),
    [updateGlobalSelection],
  );
  const handleImageGenerationModelChange = useCallback(
    (selection: AgentModelConfig) => updateGlobalSelection('imageGeneration', selection),
    [updateGlobalSelection],
  );
  const handleTranscriptionsModelChange = useCallback(
    (selection: AgentModelConfig) => updateGlobalSelection('transcriptions', selection),
    [updateGlobalSelection],
  );
  const handleFreeModelChange = useCallback(
    (selection: AgentModelConfig) => updateGlobalSelection('free', selection),
    [updateGlobalSelection],
  );

  const handleConfigChange = useCallback(async (newConfig: ModelAssignments) => {
    const previousConfig = globalConfig;
    setGlobalConfig(newConfig);
    setError(undefined);
    try {
      await window.service.externalAPI.updateDefaultAIConfig(newConfig);
    } catch (error) {
      const normalizedError = toError(error);
      if (previousConfig !== undefined) setGlobalConfig(previousConfig);
      setError({ operation: 'update', error: normalizedError });
      void window.service.native.log('error', 'Failed to update configuration', {
        function: 'useAIConfigManagement.handleConfigChange',
        error: normalizedError,
      });
      throw normalizedError;
    }
  }, [globalConfig]);

  const handleFieldClear = useCallback(async (key: keyof ModelAssignments) => {
    if (!globalConfig) return;
    const previousConfig = globalConfig;
    const updatedConfig = { ...globalConfig };
    delete updatedConfig[key];
    setError(undefined);
    try {
      await window.service.externalAPI.deleteFieldFromDefaultAIConfig(key);
      setGlobalConfig(updatedConfig);
    } catch (error) {
      const normalizedError = toError(error);
      setGlobalConfig(previousConfig);
      setError({ operation: 'clear', error: normalizedError });
      void window.service.native.log('error', 'Failed to clear model assignment', {
        function: 'useAIConfigManagement.handleFieldClear',
        key,
        error: normalizedError,
      });
      throw normalizedError;
    }
  }, [globalConfig]);

  const clearError = useCallback(() => {
    setError(undefined);
  }, []);

  const baseResult: AIConfigManagementBase = {
    loading,
    error,
    clearError,
    accounts,
    setAccounts,
    saving,
    handleParametersChange,
  };

  if (isScoped) {
    return {
      ...baseResult,
      accounts: modelAccounts,
      directoryLoading: directory?.key !== directoryKey,
      refreshSharedAccounts,
      config: effectiveConfig ?? null,
      handleModelChange: handleScopedModelChange,
    };
  }

  return {
    ...baseResult,
    config: globalConfig,
    handleModelChange: handleGlobalModelChange,
    handleEmbeddingModelChange,
    handleSpeechModelChange,
    handleImageGenerationModelChange,
    handleTranscriptionsModelChange,
    handleFreeModelChange,
    handleConfigChange,
    handleFieldClear,
  };
}
