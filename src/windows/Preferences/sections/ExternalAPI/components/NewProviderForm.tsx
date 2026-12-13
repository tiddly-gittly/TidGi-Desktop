import { Autocomplete, Box, Button, createFilterOptions, FormControl, InputLabel, MenuItem, Select, TextField, Typography } from '@mui/material';
import type { ModelCatalogProvider } from 'memeloop';
import React from 'react';
import { useTranslation } from 'react-i18next';

interface NewProviderFormProps {
  formState: { providerId: string; providerType: string; baseUrl: string };
  providerTypes: string[];
  availableCatalogProviders: ModelCatalogProvider[];
  selectedCatalogProviderId: string;
  onCatalogProviderSelect: (providerId: string) => void;
  onChange: (updates: Partial<{ providerId: string; providerType: string; baseUrl: string }>) => void;
  onSubmit: () => void;
}

const filterPresets = createFilterOptions<ModelCatalogProvider>({
  stringify: provider => `${provider.name} ${provider.id}`,
});

export function NewProviderForm({
  formState,
  providerTypes,
  availableCatalogProviders,
  selectedCatalogProviderId,
  onCatalogProviderSelect,
  onChange,
  onSubmit,
}: NewProviderFormProps) {
  const { t } = useTranslation('agent');
  const showBaseUrl = formState.providerType === 'openai-compatible' || formState.providerType === 'ollama';
  return (
    <Box sx={{ mt: 2, mb: 3, p: 2, border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
      <Typography variant='h6' sx={{ mb: 2 }}>{t('Preference.AddNewProvider')}</Typography>
      <Autocomplete
        fullWidth
        autoHighlight
        options={availableCatalogProviders}
        value={availableCatalogProviders.find(provider => provider.id === selectedCatalogProviderId) ?? null}
        getOptionKey={provider => provider.id}
        getOptionLabel={provider => provider.name}
        filterOptions={filterPresets}
        onChange={(_event, provider) => {
          onCatalogProviderSelect(provider?.id ?? '');
        }}
        renderInput={parameters => (
          <TextField
            {...parameters}
            data-testid='new-provider-preset-select'
            label={t('Preference.SelectDefaultProvider')}
            placeholder={t('Preference.CustomProvider')}
            margin='normal'
          />
        )}
      />
      <TextField
        label={t('Preference.ProviderName')}
        value={formState.providerId}
        onChange={event => {
          onChange({ providerId: event.target.value });
        }}
        fullWidth
        margin='normal'
        disabled={selectedCatalogProviderId !== ''}
        placeholder='my-ai-provider'
        slotProps={{ htmlInput: { 'data-testid': 'new-provider-name-input' } }}
      />
      <FormControl fullWidth margin='normal'>
        <InputLabel id='provider-type-label'>{t('Preference.ProviderType')}</InputLabel>
        <Select
          data-testid='new-provider-type-select'
          labelId='provider-type-label'
          value={formState.providerType}
          onChange={event => {
            onChange({ providerType: event.target.value });
          }}
          label={t('Preference.ProviderType')}
        >
          {providerTypes.map(providerType => <MenuItem key={providerType} value={providerType}>{providerType}</MenuItem>)}
        </Select>
      </FormControl>
      {showBaseUrl && (
        <TextField
          label={t('Preference.BaseURL')}
          value={formState.baseUrl}
          onChange={event => {
            onChange({ baseUrl: event.target.value });
          }}
          fullWidth
          margin='normal'
          placeholder={formState.providerType === 'ollama'
            ? 'http://localhost:11434'
            : 'https://api.example.com/v1'}
          helperText={formState.providerType === 'openai-compatible'
            ? t('Preference.OpenAICompatibleBaseURLDescription')
            : undefined}
          slotProps={{ htmlInput: { 'data-testid': 'new-provider-base-url-input' } }}
        />
      )}
      <Button variant='contained' onClick={onSubmit} fullWidth sx={{ mt: 2 }} data-testid='add-provider-submit-button'>
        {t('Preference.AddProvider')}
      </Button>
    </Box>
  );
}
