import { personaConfig } from '@/pages/Agent/personaConfig';
import type { DesktopAgentConfig } from '@services/agentInstance/interface';
import { isEqual } from 'lodash';
import type { AgentDefinition } from 'memeloop';
import React, { useCallback, useEffect, useRef, useState } from 'react';

interface usePersonaConfigManagementProps {
  agentDefId?: string;
  agentId?: string;
}

export type DesktopAgentConfigOperation = 'load' | 'update' | 'clear';

export interface DesktopAgentConfigFailure {
  operation: DesktopAgentConfigOperation;
  error: Error;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

interface UsePersonaConfigManagementResult {
  loading: boolean;
  config: DesktopAgentConfig | undefined;
  definition?: AgentDefinition;
  /** The last failed operation. The UI maps the operation to a localized message. */
  error?: DesktopAgentConfigFailure;
  clearError?: () => void;
  /** Last applied configuration, separate from the editor's unsaved draft. */
  setConfig: React.Dispatch<React.SetStateAction<DesktopAgentConfig | undefined>>;
  schema?: Record<string, unknown>;
  /** Persist without exposing a draft as applied while the write is pending. */
  persistConfig: (newConfig: DesktopAgentConfig) => Promise<void>;
  /** Available only when the host can commit the old-context handoff before applying the draft. */
  compactAndPersistConfig?: (newConfig: DesktopAgentConfig) => Promise<void>;
  /** Commit before publishing the applied state. */
  handleConfigChange: (newConfig: DesktopAgentConfig) => Promise<void>;
}

export const usePersonaConfigManagement = ({ agentDefId, agentId }: usePersonaConfigManagementProps = {}): UsePersonaConfigManagementResult => {
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState<DesktopAgentConfig | undefined>(undefined);
  const [definition, setDefinition] = useState<AgentDefinition>();
  const [schema, setSchema] = useState<Record<string, unknown> | undefined>(undefined);
  const [error, setError] = useState<DesktopAgentConfigFailure>();
  const persistedConfigReference = useRef<DesktopAgentConfig | undefined>(undefined);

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
        let rawConfig: DesktopAgentConfig | undefined;
        let agentDefinition: AgentDefinition | undefined;

        if (agentId) {
          const agentInstance = await window.service.agentInstance.getAgentMetadata(agentId);
          if (agentInstance?.agentDefId) {
            agentDefinition = await window.service.agentDefinition.getAgentDef(agentInstance.agentDefId, agentId);
            rawConfig = personaConfig(agentInstance);
          }
        } else if (agentDefId) {
          agentDefinition = await window.service.agentDefinition.getAgentDef(agentDefId);
          if (agentDefinition) rawConfig = personaConfig(agentDefinition);
        }

        if (!active) return;
        if (rawConfig) {
          try {
            const personaSchema = await window.service.agentInstance.getPersonaContributionsSchema();
            if (!active) return;
            setSchema(personaSchema);
          } catch (error) {
            if (!active) return;
            const normalizedError = toError(error);
            setError({ operation: 'load', error: normalizedError });
            void window.service.native.log('error', 'Failed to load persona schema', {
              function: 'usePersonaConfigManagement.fetchConfig',
              error: normalizedError,
            });
          }
        }

        setDefinition(agentDefinition);
        setConfig(rawConfig);
        persistedConfigReference.current = rawConfig;
        setLoading(false);
      } catch (error) {
        if (!active) return;
        const normalizedError = toError(error);
        setConfig(undefined);
        persistedConfigReference.current = undefined;
        setError({ operation: 'load', error: normalizedError });
        void window.service.native.log('error', 'Failed to load persona configuration', {
          function: 'usePersonaConfigManagement.fetchConfig',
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

  const persistConfig = useCallback(async (newConfig: DesktopAgentConfig) => {
    const previousConfig = persistedConfigReference.current;
    setError(undefined);
    try {
      const changes = changedFields(previousConfig, newConfig);
      if (agentId) {
        await window.service.agentInstance.updateAgent(agentId, changes);
      } else if (agentDefId) {
        await window.service.agentDefinition.updateAgentDef({ id: agentDefId, ...changes });
      } else {
        throw new Error('An agent ID or definition ID is required to update persona configuration');
      }
      persistedConfigReference.current = newConfig;
    } catch (error) {
      const normalizedError = toError(error);
      setConfig(previousConfig);
      setError({ operation: 'update', error: normalizedError });
      void window.service.native.log('error', 'Failed to update persona configuration', {
        function: 'usePersonaConfigManagement.persistConfig',
        error: normalizedError,
      });
      throw normalizedError;
    }
  }, [agentId, agentDefId]);

  const handleConfigChange = useCallback(async (newConfig: DesktopAgentConfig) => {
    await persistConfig(newConfig);
    setConfig(newConfig);
  }, [persistConfig]);

  const clearError = useCallback(() => {
    setError(undefined);
  }, []);

  const host = window.service.agentInstance;
  const compactAndPersistConfig = agentId && agentDefId && typeof host.compactAndUpdateAgentConfig === 'function'
    ? async (newConfig: DesktopAgentConfig) => {
      await host.compactAndUpdateAgentConfig(agentId, agentDefId, changedFields(persistedConfigReference.current, newConfig));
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

/** A prompt draft must not overwrite inputs saved by a composer action while the editor was open. */
function changedFields(previous: DesktopAgentConfig | undefined, next: DesktopAgentConfig): DesktopAgentConfig {
  return {
    ...(!isEqual(previous?.contributions, next.contributions) && { contributions: next.contributions }),
    ...(!isEqual(previous?.toolPolicy, next.toolPolicy) && { toolPolicy: next.toolPolicy }),
    ...(!isEqual(previous?.workflowInputs, next.workflowInputs) && { workflowInputs: next.workflowInputs }),
  };
}
