import { catalogModel, type ScopedAIConfigManagementResult, selectedAccount } from '@/windows/Preferences/sections/ExternalAPI/useAIConfigManagement';
import { type ComposerAction, getModelParameterFields, getReasoningEffortLabels, ModelParameterFields, updateModelParameter } from '@memeloop/react-ui/agent';
import TuneIcon from '@mui/icons-material/Tune';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle } from '@mui/material';
import type { AgentModelParameters } from 'memeloop';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ComposerSelector } from './ComposerSelector';

export function useConversationModelParameters(
  configManagement: ScopedAIConfigManagementResult,
  disabled: boolean,
) {
  const { t, i18n } = useTranslation('agent');
  const [parametersOpen, setParametersOpen] = useState(false);
  const [parameters, setParameters] = useState<AgentModelParameters>({});
  const { accounts, config } = configManagement;
  const busy = disabled || configManagement.loading || configManagement.saving;
  const account = selectedAccount(accounts, config);
  const provider = account?.catalogProvider;
  const selectedCatalogModel = catalogModel(account, config?.modelId);
  const parameterContext = JSON.stringify([config?.ownerPeerId, config?.providerId, config?.modelId]);
  const currentParameterContext = useRef(parameterContext);
  currentParameterContext.current = parameterContext;
  useEffect(() => {
    setParametersOpen(false);
  }, [parameterContext]);

  const fields = getModelParameterFields(selectedCatalogModel, provider);
  const effortLabels = getReasoningEffortLabels(i18n.language);
  const action: ComposerAction | undefined = config && fields.length > 0
    ? {
      id: 'conversation-model-parameters',
      label: t('Preference.ModelParameters'),
      icon: <TuneIcon fontSize='small' />,
      disabled: busy,
      run: () => {
        configManagement.clearError?.();
        setParameters({ ...config.parameters });
        setParametersOpen(true);
      },
    }
    : undefined;
  return {
    action,
    selectors: config
      ? fields.filter(field => field.key === 'reasoningEffort').map(field => (
        <ComposerSelector<keyof typeof effortLabels | 'default'>
          key={field.key}
          testId='conversation-reasoning-effort'
          icon={<TuneIcon />}
          label={t('Preference.ReasoningEffort')}
          disabled={busy}
          disableClearable
          options={['default' as const, ...field.options]}
          value={config.parameters?.reasoningEffort ?? 'default'}
          getOptionKey={option => option}
          getOptionLabel={option => option === 'default' ? t('Preference.ModelDefault') : effortLabels[option]}
          onChoose={option => {
            if (!option) return;
            const next = updateModelParameter(config.parameters ?? {}, field, option === 'default' ? '' : option);
            void configManagement.handleParametersChange(next).catch(() => undefined);
          }}
        />
      ))
      : [],
    dialog: parametersOpen && action
      ? (
        <Dialog
          data-testid='conversation-model-parameters-dialog'
          open={parametersOpen}
          onClose={() => {
            if (!configManagement.saving) setParametersOpen(false);
          }}
          fullWidth
          maxWidth='xs'
        >
          <DialogTitle>{t('Preference.ModelParameters')} — {selectedCatalogModel?.name ?? config?.modelId}</DialogTitle>
          <DialogContent>
            {configManagement.error && <Alert severity='error'>{t('Preference.FailedToSaveModelParameters')}</Alert>}
            <Box sx={{ pt: 1 }}>
              <ModelParameterFields
                model={selectedCatalogModel}
                provider={provider}
                value={parameters}
                onChange={setParameters}
                disabled={busy}
                reasoningEffortLabels={effortLabels}
                labels={{
                  reasoningEffort: t('Preference.ReasoningEffort'),
                  temperature: t('Preference.Temperature'),
                  maxOutputTokens: t('Preference.MaxOutputTokens'),
                  defaultValue: t('Preference.ModelDefault'),
                  unavailable: t('Preference.NoModelParameters'),
                }}
              />
            </Box>
          </DialogContent>
          <DialogActions>
            <Button
              disabled={configManagement.saving}
              onClick={() => {
                setParametersOpen(false);
              }}
            >
              {t('Cancel', { ns: 'translation' })}
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                const context = parameterContext;
                void configManagement.handleParametersChange(parameters).then(() => {
                  if (currentParameterContext.current === context) setParametersOpen(false);
                }).catch(() => undefined);
              }}
            >
              {t('Save', { ns: 'translation' })}
            </Button>
          </DialogActions>
        </Dialog>
      )
      : undefined,
  };
}
