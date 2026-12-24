import { catalogModel, type ScopedAIConfigManagementResult, selectedAccount } from '@/windows/Preferences/sections/ExternalAPI/useAIConfigManagement';
import AutoAwesomeOutlinedIcon from '@mui/icons-material/AutoAwesomeOutlined';
import { Box, Typography } from '@mui/material';
import { type AgentModelConfig, type ModelShortcuts, prioritizeModels, type ProviderModelRoute, sameModelSelection } from 'memeloop';
import type { SharedModelAccount } from 'memeloop/device-network';
import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ComposerSelector } from './ComposerSelector';

interface ModelSelectorProps {
  configManagement: ScopedAIConfigManagementResult;
  disabled?: boolean;
  shortcuts?: ModelShortcuts;
}

interface ModelOption {
  /** Canonical value persisted unchanged when this option is selected. */
  value: AgentModelConfig;
  account?: SharedModelAccount;
  route?: ProviderModelRoute;
  accountLabel?: string;
  unavailable?: boolean;
}

function modelName(option: ModelOption): string {
  const { modelId } = option.value;
  const model = catalogModel(option.account, modelId);
  const name = model?.name?.trim();
  if (name && name !== modelId && name !== model?.id) return name;
  const path = name || modelId;
  return path.split('/').at(-1) || path;
}

function modelDisplayName(option: ModelOption, name = catalogModel(option.account, option.value.modelId)?.name || option.value.modelId): string {
  const providerName = option.account?.catalogProvider?.name ?? option.value.providerId;
  return `${providerName} - ${name}`;
}

export const CompactModelSelector: React.FC<ModelSelectorProps> = ({ configManagement, disabled, shortcuts }) => {
  const { t } = useTranslation('agent');
  const { accounts, handleModelChange, config } = configManagement;
  const [query, setQuery] = useState<string>();
  const deviceName = (option: ModelOption) => option.account?.ownerDisplayName || t('translation:Unknown');
  const busy = disabled || configManagement.loading || configManagement.saving;
  const { modelOptions, selectedModel } = useMemo(() => {
    const modelOptions: ModelOption[] = accounts.filter(account => account.enabled !== false).flatMap(account =>
      account.models.map(route => ({ account, route, value: { ownerPeerId: account.ownerPeerId, providerId: account.providerId, modelId: route.modelId } }))
    );
    const byLabel = Map.groupBy(modelOptions, option => JSON.stringify([option.value.ownerPeerId, modelDisplayName(option, modelName(option))]));
    for (const group of byLabel.values()) {
      if (group.length < 2) continue;
      for (const option of group) option.accountLabel = option.value.providerId;
    }
    let selectedModel = modelOptions.find(option => sameModelSelection(option.value, config ?? undefined));
    // Keep the stored selection visible until the user explicitly selects a replacement.
    if (config && !selectedModel) {
      const account = selectedAccount(accounts, config);
      selectedModel = { value: config, account, route: account?.models.find(route => route.modelId === config.modelId), unavailable: true };
      modelOptions.unshift(selectedModel);
    }
    return { modelOptions: prioritizeModels(modelOptions, shortcuts, option => option.value), selectedModel };
  }, [accounts, config, shortcuts]);
  const unavailable = Boolean(selectedModel?.unavailable && !configManagement.directoryLoading);

  return (
    <ComposerSelector<ModelOption>
      icon={<AutoAwesomeOutlinedIcon />}
      label={t('ModelSelector.SelectModel')}
      testId='model-selector-button'
      inputTestId='model-selector-search'
      error={unavailable}
      loading={configManagement.directoryLoading}
      disableClearable
      disabled={busy}
      options={modelOptions}
      value={selectedModel ?? null}
      inputValue={query ?? (selectedModel ? modelName(selectedModel) : '')}
      onInputChange={(event, text, reason) => {
        // An asynchronous directory refresh replaces option objects, not the user's search.
        if (reason === 'input') setQuery(text);
        if (event && (reason === 'blur' || reason === 'selectOption')) setQuery(undefined);
      }}
      onClose={(_event, reason) => {
        if (reason === 'escape') setQuery(undefined);
      }}
      onOpen={configManagement.refreshSharedAccounts}
      getOptionKey={option => JSON.stringify([option.value.ownerPeerId, option.value.providerId, option.value.modelId])}
      getOptionLabel={modelName}
      getOptionDisabled={option => option.unavailable === true}
      describeOption={option => `${modelDisplayName(option, modelName(option))} · ${deviceName(option)}${option.accountLabel ? ` · ${option.accountLabel}` : ''}`}
      title={unavailable
        ? t('agent.run.error.modelNotFound', { modelId: config?.modelId, providerId: config?.providerId })
        : selectedModel
        ? `${modelDisplayName(selectedModel)} · ${deviceName(selectedModel)}`
        : t('ModelSelector.NoModelSelected')}
      onChoose={option => {
        if (!option || busy || option.unavailable || sameModelSelection(option.value, config ?? undefined)) return;
        void handleModelChange(option.value).catch(() => undefined);
      }}
      filterOptions={(options, state) => {
        const query = state.inputValue.toLowerCase();
        return options.filter(option =>
          [
            modelDisplayName(option),
            option.value.providerId,
            option.account?.ownerDisplayName,
            option.account?.catalogProvider?.name,
            option.value.modelId,
            option.route?.wireModelId,
            catalogModel(option.account, option.value.modelId)?.name,
          ].some(value => value?.toLowerCase().includes(query))
        );
      }}
      renderOption={({ key, ...props }, option) => (
        <Box
          component='li'
          key={key}
          {...props}
          data-testid={`model-selector-option-${option.value.providerId}-${option.value.modelId}`}
          sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start !important' }}
        >
          <Typography variant='body2'>{modelDisplayName(option, modelName(option))}</Typography>
          <Typography variant='caption' sx={{ color: 'text.secondary', overflowWrap: 'anywhere' }}>
            {deviceName(option)}
            {option.accountLabel && ` · ${option.accountLabel}`}
          </Typography>
        </Box>
      )}
      slotProps={{
        popper: { modifiers: [{ name: 'offset', options: { offset: [0, 10] } }], sx: { minWidth: 320, maxWidth: 'calc(100vw - 32px)' } },
        listbox: { sx: { maxHeight: 280 }, 'data-testid': 'model-selector-listbox' } as React.HTMLAttributes<HTMLUListElement>,
      }}
    />
  );
};
