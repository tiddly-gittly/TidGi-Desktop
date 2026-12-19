import { ListItemText } from '@/components/ListItem';
import TuneIcon from '@mui/icons-material/Tune';
import { Alert, Button, List } from '@mui/material';
import { modelOptionsForAssignment } from '@services/externalAPI/modelAssignments';
import { defaultModelFields } from '@services/preferences/definitions/defaultModels';
import type { ICustomSectionProps } from '@services/preferences/definitions/types';
import type { AgentModelConfig, ModelAssignments } from 'memeloop';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ListItemVertical, Paper, SectionTitle } from '../../PreferenceComponents';
import { AIModelParametersDialog } from '../ExternalAPI/components/AIModelParametersDialog';
import { ModelSelector } from '../ExternalAPI/components/ModelSelector';
import { useAIConfigManagement } from '../ExternalAPI/useAIConfigManagement';

export function DefaultModels({ sectionRef }: ICustomSectionProps): React.JSX.Element {
  const { t } = useTranslation('agent');
  const {
    loading,
    config,
    accounts,
    error,
    handleFieldClear,
    handleConfigChange,
    handleModelChange,
    handleEmbeddingModelChange,
    handleSpeechModelChange,
    handleImageGenerationModelChange,
    handleTranscriptionsModelChange,
    handleFreeModelChange,
  } = useAIConfigManagement();
  const [parametersOpen, setParametersOpen] = useState(false);
  const changeModel = {
    default: handleModelChange,
    embedding: handleEmbeddingModelChange,
    speech: handleSpeechModelChange,
    imageGeneration: handleImageGenerationModelChange,
    transcriptions: handleTranscriptionsModelChange,
    free: handleFreeModelChange,
  } satisfies Record<keyof ModelAssignments, (selection: AgentModelConfig) => Promise<void>>;
  const errorMessage = error && t(
    {
      load: 'Preference.FailedToLoadAIConfig',
      clear: 'Preference.FailedToClearAIConfig',
      update: 'Preference.FailedToUpdateAIConfig',
    }[error.operation],
  );

  return (
    <>
      <SectionTitle ref={sectionRef}>{t('Preference.DefaultModels')}</SectionTitle>
      {errorMessage && <Alert severity='error' sx={{ mb: 2 }}>{errorMessage}</Alert>}
      <Paper elevation={0}>
        <List dense disablePadding>
          {loading ? <ListItemVertical>{t('Loading')}</ListItemVertical> : accounts.length === 0 ? <ListItemVertical>{t('Preference.NoProvidersAvailable')}</ListItemVertical> : (
            <>
              {defaultModelFields.map(({ key, title, testId }) => (
                <ListItemVertical key={key}>
                  <ListItemText primary={t('Preference.' + title)} secondary={t('Preference.' + title + 'Description')} />
                  <ModelSelector
                    testId={testId}
                    selectedModel={config?.[key]}
                    modelOptions={modelOptionsForAssignment(accounts, key)}
                    onChange={selection => {
                      void changeModel[key](selection).catch(() => undefined);
                    }}
                    onClear={() => {
                      void handleFieldClear(key).catch(() => undefined);
                    }}
                  />
                </ListItemVertical>
              ))}
              <ListItemVertical>
                <ListItemText primary={t('Preference.ModelParameters')} secondary={t('Preference.ModelParametersDescription')} />
                <Button
                  variant='outlined'
                  startIcon={<TuneIcon />}
                  onClick={() => {
                    setParametersOpen(true);
                  }}
                  disabled={!config}
                  sx={{ alignSelf: 'flex-start' }}
                >
                  {t('Preference.ConfigureModelParameters')}
                </Button>
              </ListItemVertical>
            </>
          )}
        </List>
      </Paper>
      <AIModelParametersDialog
        open={parametersOpen}
        onClose={() => {
          setParametersOpen(false);
        }}
        config={config}
        onSave={handleConfigChange}
      />
    </>
  );
}
