import { mergeDesktopAgentToolsIntoFrameworkConfig } from '@services/agentDefinition/frameworkConfig';
import type { AgentDefinition, AgentFrameworkConfig } from 'memeloop';
import React, { useCallback, useEffect, useRef, useState } from 'react';

interface useAgentFrameworkConfigManagementProps {
  agentDefId?: string;
  agentId?: string;
}

export type AgentFrameworkConfigOperation = 'load' | 'update' | 'clear';

export interface AgentFrameworkConfigFailure {
  operation: AgentFrameworkConfigOperation;
  error: Error;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

interface UseAgentFrameworkConfigManagementResult {
  loading: boolean;
  config: AgentFrameworkConfig | undefined;
  definition?: AgentDefinition;
  /** The last failed operation. The UI maps the operation to a localized message. */
  error?: AgentFrameworkConfigFailure;
  clearError?: () => void;
  /** Last applied configuration, separate from the editor's unsaved draft. */
  setConfig: React.Dispatch<React.SetStateAction<AgentFrameworkConfig | undefined>>;
  schema?: Record<string, unknown>;
  /** Persist without exposing a draft as applied while the write is pending. */
  persistConfig: (newConfig: AgentFrameworkConfig) => Promise<void>;
  /** Available only when the host can commit the old-context handoff before applying the draft. */
  compactAndPersistConfig?: (newConfig: AgentFrameworkConfig) => Promise<void>;
  /** 同时更新本地并持久化（用于保存按钮等单次提交场景） */
  handleConfigChange: (newConfig: AgentFrameworkConfig) => Promise<void>;
}

export const useAgentFrameworkConfigManagement = ({ agentDefId, agentId }: useAgentFrameworkConfigManagementProps = {}): UseAgentFrameworkConfigManagementResult => {
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState<AgentFrameworkConfig | undefined>(undefined);
  const [definition, setDefinition] = useState<AgentDefinition>();
  const [schema, setSchema] = useState<Record<string, unknown> | undefined>(undefined);
  const [error, setError] = useState<AgentFrameworkConfigFailure>();
  const persistedConfigReference = useRef<AgentFrameworkConfig | undefined>(undefined);

  useEffect(() => {
    let active = true;
    const fetchConfig = async () => {
      try {
        setLoading(true);
        setError(undefined);
        setConfig(undefined);
        setDefinition(undefined);
        persistedConfigReference.current = undefined;
        setSchema(undefined);
        let rawConfig: AgentFrameworkConfig | undefined;
        let agentDefinition: AgentDefinition | undefined;
        let conversationDisabledTools: string[] | undefined;

        if (agentId) {
          const agentInstance = await window.service.agentInstance.getAgentMetadata(agentId);
          conversationDisabledTools = agentInstance?.disabledTools;
          if (agentInstance?.agentDefId) {
            agentDefinition = await window.service.agentDefinition.getAgentDef(agentInstance.agentDefId, agentId);
          }
          rawConfig = agentInstance?.agentFrameworkConfig ?? agentDefinition?.agentFrameworkConfig;
        } else if (agentDefId) {
          agentDefinition = await window.service.agentDefinition.getAgentDef(agentDefId);
          rawConfig = agentDefinition?.agentFrameworkConfig;
        }

        if (!active) return;
        const loopId = agentDefinition?.loopId ?? (agentDefinition || rawConfig ? 'agent-tool-loop' : undefined);
        if (loopId) {
          try {
            const frameworkSchema = await window.service.agentInstance.getFrameworkConfigSchema(loopId);
            if (!active) return;
            setSchema(frameworkSchema);
          } catch (error) {
            if (!active) return;
            const normalizedError = toError(error);
            setError({ operation: 'load', error: normalizedError });
            void window.service.native.log('error', 'Failed to load framework schema', {
              function: 'useAgentFrameworkConfigManagement.fetchConfig',
              error: normalizedError,
            });
          }
        }

        const finalConfig = rawConfig !== undefined || agentDefinition
          ? mergeDesktopAgentToolsIntoFrameworkConfig(rawConfig, agentDefinition?.agentTools, conversationDisabledTools)
          : undefined;
        if (finalConfig && !rawConfig?.prompts && agentDefinition?.systemPrompt?.trim()) {
          finalConfig.prompts = [{ id: 'system', role: 'system', text: agentDefinition.systemPrompt }];
        }
        setDefinition(agentDefinition);
        setConfig(finalConfig);
        persistedConfigReference.current = finalConfig;
        setLoading(false);
      } catch (error) {
        if (!active) return;
        const normalizedError = toError(error);
        setConfig(undefined);
        persistedConfigReference.current = undefined;
        setError({ operation: 'load', error: normalizedError });
        void window.service.native.log('error', 'Failed to load framework configuration', {
          function: 'useAgentFrameworkConfigManagement.fetchConfig',
          error: normalizedError,
        });
        setLoading(false);
      }
    };

    void fetchConfig();
    return () => {
      active = false;
    };
  }, [agentDefId, agentId]);

  const persistConfig = useCallback(async (newConfig: AgentFrameworkConfig) => {
    const previousConfig = persistedConfigReference.current;
    setError(undefined);
    try {
      if (agentId) {
        await window.service.agentInstance.updateAgent(agentId, {
          agentFrameworkConfig: newConfig,
        });
      } else if (agentDefId) {
        const agentDefinition = await window.service.agentDefinition.getAgentDef(agentDefId);
        if (agentDefinition) {
          await window.service.agentDefinition.updateAgentDef({
            ...agentDefinition,
            agentFrameworkConfig: newConfig,
          });
        } else {
          throw new Error(`Agent definition not found: ${agentDefId}`);
        }
      } else {
        throw new Error('An agent ID or definition ID is required to update framework configuration');
      }
      persistedConfigReference.current = newConfig;
    } catch (error) {
      const normalizedError = toError(error);
      setConfig(previousConfig);
      setError({ operation: 'update', error: normalizedError });
      void window.service.native.log('error', 'Failed to update framework configuration', {
        function: 'useAgentFrameworkConfigManagement.persistConfig',
        error: normalizedError,
      });
      throw normalizedError;
    }
  }, [agentId, agentDefId]);

  const handleConfigChange = useCallback(async (newConfig: AgentFrameworkConfig) => {
    await persistConfig(newConfig);
    setConfig(newConfig);
  }, [persistConfig]);

  const clearError = useCallback(() => {
    setError(undefined);
  }, []);

  const host = window.service.agentInstance;
  const compactAndPersistConfig = agentId && agentDefId && typeof host.compactAndUpdateAgentConfig === 'function'
    ? async (newConfig: AgentFrameworkConfig) => {
      await host.compactAndUpdateAgentConfig(agentId, agentDefId, newConfig);
      persistedConfigReference.current = newConfig;
    }
    : undefined;

  return {
    loading,
    config,
    definition,
    error,
    clearError,
    setConfig,
    schema,
    persistConfig,
    compactAndPersistConfig,
    handleConfigChange,
  };
};
