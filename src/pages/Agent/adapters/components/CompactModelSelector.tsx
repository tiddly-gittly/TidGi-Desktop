import type { ScopedAIConfigManagementResult } from '@/windows/Preferences/sections/ExternalAPI/useAIConfigManagement';
import { Autocomplete, Box, TextField, Typography } from '@mui/material';
import type { AgentModelConfig, ProviderAccountConfig, ProviderModelRoute } from 'memeloop';
import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

interface ModelSelectorProps {
  configManagement: ScopedAIConfigManagementResult;
  disabled?: boolean;
}

interface ModelOption {
  /** Canonical value persisted unchanged when this option is selected. */
  value: AgentModelConfig;
  account?: ProviderAccountConfig;
  route?: ProviderModelRoute;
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

export function catalogModel(account: ProviderAccountConfig | undefined, modelId: string | undefined) {
  const route = account?.models.find(route => route.modelId === modelId);
  return account?.catalogProvider?.models.find(model => model.id === modelId) ??
    account?.catalogProvider?.models.find(model => model.id === route?.wireModelId);
}

export const CompactModelSelector: React.FC<ModelSelectorProps> = ({ configManagement, disabled }) => {
  const { t } = useTranslation('agent');
  const { accounts, handleModelChange, config } = configManagement;
  const busy = disabled || configManagement.loading || configManagement.saving;
  const { modelOptions, selectedModel } = useMemo(() => {
    const modelOptions: ModelOption[] = accounts.filter(account => account.enabled !== false).flatMap(account =>
      account.models.map(route => ({ account, route, value: { providerId: account.providerId, modelId: route.modelId } }))
    );
    let selectedModel = config
      ? modelOptions.find(option => option.value.providerId === config.providerId && option.value.modelId === config.modelId)
      : undefined;
    // Keep the stored selection visible until the user explicitly selects a replacement.
    if (config && !selectedModel) {
      const account = accounts.find(candidate => candidate.providerId === config.providerId);
      selectedModel = { value: config, account, route: account?.models.find(route => route.modelId === config.modelId), unavailable: true };
      modelOptions.unshift(selectedModel);
    }
    return { modelOptions, selectedModel };
  }, [accounts, config]);

  return (
    <Autocomplete<ModelOption, false, boolean>
      size='small'
      autoHighlight
      disableClearable
      disabled={busy}
      options={modelOptions}
      value={selectedModel ?? null}
      getOptionKey={option => JSON.stringify([option.value.providerId, option.value.modelId])}
      getOptionLabel={modelName}
      getOptionDisabled={option => option.unavailable === true}
      isOptionEqualToValue={(option, value) => option.value.providerId === value.value.providerId && option.value.modelId === value.value.modelId}
      noOptionsText={t('Agent.Attachment.NoOptions')}
      openText={t('translation:Open')}
      closeText={t('ContextMenu.Close')}
      data-testid='model-selector-button'
      title={selectedModel ? modelDisplayName(selectedModel) : t('ModelSelector.NoModelSelected')}
      sx={{ width: 160 }}
      onChange={(_event, option) => {
        if (!option || busy || option.unavailable || (option.value.providerId === config?.providerId && option.value.modelId === config?.modelId)) return;
        void handleModelChange(option.value).catch(() => undefined);
      }}
      filterOptions={(options, state) => {
        const query = state.inputValue.toLowerCase();
        return options.filter(option =>
          [
            modelDisplayName(option),
            option.value.providerId,
            option.account?.catalogProvider?.name,
            option.value.modelId,
            option.route?.wireModelId,
            catalogModel(option.account, option.value.modelId)?.name,
          ].some(value => value?.toLowerCase().includes(query))
        );
      }}
      renderInput={parameters => <TextField {...parameters} label={t('ModelSelector.SelectModel')} data-testid='model-selector-search' />}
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
            {option.value.providerId} · {option.route?.wireModelId ?? option.value.modelId}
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
