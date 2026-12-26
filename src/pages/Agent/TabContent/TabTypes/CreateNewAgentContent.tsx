import { Alert, Box, Button, Container, Step, StepLabel, Stepper, TextField, Typography } from '@mui/material';
import { styled } from '@mui/material/styles';
import type { RJSFSchema } from '@rjsf/utils';
import type { AgentDefinition } from 'memeloop';
import { nanoid } from 'nanoid';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DesktopAgentChatTab } from '../../adapters';
import { useConversationToolGroups } from '../../adapters/hooks/useConversationToolGroups';
import { PromptEditor } from '../../components/PromptEditor';
import { TemplateSearch } from '../../components/Search/TemplateSearch';
import { personaConfig } from '../../personaConfig';
import { useTabStore } from '../../store/tabStore';
import { ICreateNewAgentTab, TabState, TabType } from '../../types/tab';
import { createAgentDefinitionSaveQueue } from './agentDefinitionSaveQueue';

interface CreateNewAgentContentProps {
  tab: ICreateNewAgentTab;
}

const Container_ = styled(Container)`
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  max-width: none !important;
  padding: 32px;
  overflow-y: auto;
  background-color: ${props => props.theme.palette.background.default};
`;

const StepSection = styled(Box)`
  margin-bottom: 32px;
  padding: 24px;
  border-radius: 8px;
  background-color: ${props => props.theme.palette.background.paper};
  border: 1px solid ${props => props.theme.palette.divider};
`;

const StepContainer = styled(Box)`
  min-height: 400px;
  display: flex;
  flex-direction: column;
`;

const ActionBar = styled(Box)`
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 0;
  margin-top: auto;
`;

const STEPS = ['SetupAgent', 'EditPrompt', 'ImmediateUse'] as const;

export const CreateNewAgentContent: React.FC<CreateNewAgentContentProps> = ({ tab }) => {
  const { t } = useTranslation('agent');
  const { updateTabData, addTab, closeTab } = useTabStore();

  const [currentStep, setCurrentStep] = useState(tab.currentStep ?? 0);
  const [agentName, setAgentName] = useState('');
  const [selectedTemplate, setSelectedTemplate] = useState<AgentDefinition | null>(null);
  const [temporaryAgentDefinition, setTemporaryAgentDefinition] = useState<AgentDefinition | null>(null);
  const [previewAgentId, setPreviewAgentId] = useState<string | null>(null);
  const previewTools = useConversationToolGroups(previewAgentId ?? undefined, temporaryAgentDefinition?.id ?? '');
  const [isLoading, setIsLoading] = useState(false);
  const [templateError, setTemplateError] = useState(false);
  const [promptSchema, setPromptSchema] = useState<RJSFSchema | null>(null);
  const latestTemporaryAgentDefinitionReference = useRef<AgentDefinition | null>(null);
  const temporaryAgentDefinitionIdReference = useRef<string | null>(tab.agentDefId ?? null);
  const previewAgentIdReference = useRef<string | null>(null);
  const unmounted = useRef(false);
  const [agentDefinitionSaveQueue] = useState(() => createAgentDefinitionSaveQueue(async definition => await window.service.agentDefinition.updateAgentDef(definition)));

  useEffect(() => {
    temporaryAgentDefinitionIdReference.current = temporaryAgentDefinition?.id ?? tab.agentDefId ?? null;
  }, [tab.agentDefId, temporaryAgentDefinition?.id]);

  // Restore state from backend when component mounts
  useEffect(() => {
    const restoreState = async () => {
      if (tab.agentDefId && window.service?.agentDefinition?.getAgentDef) {
        try {
          setIsLoading(true);

          // Load the temporary agent definition
          const agentDefinition = await window.service.agentDefinition.getAgentDef(tab.agentDefId);
          if (agentDefinition) {
            latestTemporaryAgentDefinitionReference.current = agentDefinition;
            setTemporaryAgentDefinition(agentDefinition);
            setAgentName(agentDefinition.name ?? '');

            // If there's a template agent def ID, load it as selected template
            if (tab.templateAgentDefId) {
              const templateDefinition = await window.service.agentDefinition.getAgentDef(tab.templateAgentDefId);
              if (templateDefinition) {
                setSelectedTemplate(templateDefinition);
              }
            }
          }
        } catch (error) {
          console.error('Failed to restore CreateNewAgent state:', error);
        } finally {
          setIsLoading(false);
        }
      }
    };

    void restoreState();
  }, [tab.agentDefId, tab.templateAgentDefId]);

  // Load schema when temporaryAgentDefinition is available
  const definitionId = temporaryAgentDefinition?.id;
  useEffect(() => {
    const loadSchema = async () => {
      if (definitionId) {
        try {
          const schema = await window.service.agentInstance.getPersonaContributionsSchema();
          setPromptSchema(schema);
        } catch (error) {
          console.error('Failed to load persona schema:', error);
          setPromptSchema({});
        }
      }
    };

    void loadSchema();
  }, [definitionId]);

  // The registry is conversation-scoped. Share one volatile preview across
  // editing and testing; handleNext flushes definition edits before chat opens.
  const previewDefinitionId = currentStep === 1 || currentStep === 2 ? definitionId : undefined;
  useEffect(() => {
    if (!previewDefinitionId) return;
    let cancelled = false;
    const createPreviewAgent = async () => {
      try {
        setIsLoading(true);
        const preview = await window.service.agentInstance.createAgent(previewDefinitionId, { preview: true });
        if (cancelled) {
          await window.service.agentInstance.discardVolatileAgentPreview({
            agentId: preview.id,
            ...(unmounted.current && previewDefinitionId.startsWith('temp-') ? { temporaryDefinitionId: previewDefinitionId } : {}),
          });
          return;
        }
        previewAgentIdReference.current = preview.id;
        setPreviewAgentId(preview.id);
      } catch (error) {
        void window.service.native.log('error', 'CreateNewAgentContent: Failed to create preview agent', { error });
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    void createPreviewAgent();
    return () => {
      cancelled = true;
    };
  }, [previewDefinitionId]);

  // Auto-save to the backend after edits settle. Cancelling the previous timer
  // prevents an older definition from overwriting a newer prompt configuration.
  useEffect(() => {
    if (!temporaryAgentDefinition?.id) {
      return;
    }

    const definitionToSave = temporaryAgentDefinition;
    const saveTimer = setTimeout(() => {
      void agentDefinitionSaveQueue.save(definitionToSave).catch((error: unknown) => {
        console.error('Failed to auto-save agent definition:', error);
      });
    }, 1000);

    return () => {
      clearTimeout(saveTimer);
    };
  }, [agentDefinitionSaveQueue, temporaryAgentDefinition]);

  // Only initialize from tab on mount, don't sync back
  // The component is the source of truth for currentStep during its lifecycle
  useEffect(() => {
    if (tab.currentStep !== undefined) {
      setCurrentStep(tab.currentStep);
    }
  }, []); // Only run once on mount

  // Cleanup when component unmounts or tab closes
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      // Cleanup temporary agent definition and preview agent when tab closes.
      // Delete preview agent instance BEFORE definition to avoid FK constraint failures.
      const cleanup = async () => {
        await agentDefinitionSaveQueue.waitForIdle();
        const currentPreviewAgentId = previewAgentIdReference.current;
        const currentTemporaryAgentDefinitionId = temporaryAgentDefinitionIdReference.current;

        if (currentPreviewAgentId || currentTemporaryAgentDefinitionId?.startsWith('temp-')) {
          try {
            await window.service.agentInstance.discardVolatileAgentPreview({
              ...(currentPreviewAgentId ? { agentId: currentPreviewAgentId } : {}),
              ...(currentTemporaryAgentDefinitionId?.startsWith('temp-')
                ? { temporaryDefinitionId: currentTemporaryAgentDefinitionId }
                : {}),
            });
          } catch (error) {
            console.error('Failed to cleanup volatile agent preview:', error);
          }
        }
      };
      void cleanup();
    };
  }, [agentDefinitionSaveQueue]);

  const handleNext = async () => {
    if (currentStep < STEPS.length - 1) {
      // PromptConfigForm is controlled: its onChange handler updates this ref
      // synchronously, so advancing never depends on RJSF's private DOM shape.
      const latestTemporaryAgentDefinition = latestTemporaryAgentDefinitionReference.current;
      if (latestTemporaryAgentDefinition?.id) {
        try {
          await agentDefinitionSaveQueue.save(latestTemporaryAgentDefinition);
        } catch (error) {
          console.error('❌ Failed to force save agent definition:', error);
        }
      }

      const nextStep = currentStep + 1;
      setCurrentStep(nextStep);
      updateTabData(tab.id, { currentStep: nextStep });
    }
  };

  const handleBack = () => {
    if (currentStep > 0) {
      const previousStep = currentStep - 1;
      if (previousStep === 0 && previewAgentId) {
        previewAgentIdReference.current = null;
        setPreviewAgentId(null);
        void window.service.agentInstance.discardVolatileAgentPreview({ agentId: previewAgentId }).catch((error: unknown) => {
          void window.service.native.log('error', 'Failed to discard the template preview', { error });
        });
      }
      setCurrentStep(previousStep);
      updateTabData(tab.id, { currentStep: previousStep });
    }
  };

  const handleTemplateSelect = useCallback(async (template: AgentDefinition) => {
    if (isLoading) return;
    try {
      setIsLoading(true);
      setTemplateError(false);

      // Create temporary agent definition based on template
      const temporaryId = `temp-${nanoid()}`;
      const newAgentDefinition: AgentDefinition = {
        ...template,
        id: temporaryId,
        name: agentName || `${template.name} (Copy)`,
      };

      const createdDefinition = await window.service.agentDefinition.createAgentDef(newAgentDefinition);
      setSelectedTemplate(template);
      latestTemporaryAgentDefinitionReference.current = createdDefinition;
      setTemporaryAgentDefinition(createdDefinition);

      // Update agent name
      if (!agentName) {
        setAgentName(createdDefinition.name || newAgentDefinition.name || '');
      }

      // Update tab data
      updateTabData(tab.id, {
        agentDefId: createdDefinition.id,
        templateAgentDefId: template.id,
      });
    } catch (error) {
      setTemplateError(true);
      console.error('Failed to create temporary agent definition:', error);
    } finally {
      setIsLoading(false);
    }
  }, [agentName, isLoading, tab.id, updateTabData]);

  const handleAgentDefinitionChange = (updatedDefinition: AgentDefinition) => {
    // Immediately update React state
    latestTemporaryAgentDefinitionReference.current = updatedDefinition;
    setTemporaryAgentDefinition(updatedDefinition);
  };

  const handleSaveAndUse = async () => {
    try {
      if (temporaryAgentDefinition) {
        // Remove 'temp-' prefix to make it permanent
        const permanentId = temporaryAgentDefinition.id?.replace('temp-', '') || nanoid();
        const permanentDefinition = {
          ...temporaryAgentDefinition,
          id: permanentId,
        };

        // Save as permanent agent definition
        await window.service.agentDefinition.createAgentDef(permanentDefinition);

        // Create chat tab
        await addTab(TabType.CHAT, {
          title: permanentDefinition.name || 'New Agent',
          agentDefId: permanentId,
        });

        // Close this create agent tab
        closeTab(tab.id);
      }
    } catch (error) {
      console.error('Failed to save and use agent:', error);
    }
  };

  const canProceed = () => {
    switch (STEPS[currentStep]) {
      case 'SetupAgent':
        return !isLoading && !templateError && !!temporaryAgentDefinition && !!selectedTemplate && agentName.trim().length > 0;
      case 'EditPrompt':
        return temporaryAgentDefinition !== null;
      case 'ImmediateUse':
        return temporaryAgentDefinition !== null;
      default:
        return false;
    }
  };

  const renderStepContent = () => {
    void window.service.native.log('debug', 'renderStepContent: ', { step: STEPS[currentStep] });
    switch (STEPS[currentStep]) {
      case 'SetupAgent':
        return (
          <StepContainer>
            <Typography variant='h6' gutterBottom>
              {t('CreateAgent.SetupAgent')}
            </Typography>
            <Typography
              variant='body2'
              gutterBottom
              sx={{
                color: 'text.secondary',
              }}
            >
              {t('CreateAgent.SetupAgentDescription')}
            </Typography>
            {/* Agent Name Input - placed above template search */}
            <Box sx={{ marginTop: 2, marginBottom: 3 }}>
              <TextField
                fullWidth
                label={t('CreateAgent.AgentName')}
                value={agentName}
                onChange={(event) => {
                  setAgentName(event.target.value);
                }}
                margin='normal'
                variant='outlined'
                placeholder={selectedTemplate ? `${selectedTemplate.name} (Copy)` : t('CreateAgent.AgentNamePlaceholder')}
                helperText={t('CreateAgent.AgentNameHelper')}
                data-testid='agent-name-input'
                slotProps={{
                  htmlInput: {
                    'data-testid': 'agent-name-input-field',
                  },
                }}
              />
            </Box>
            {/* Template Selection */}
            <Box sx={{ marginBottom: 2 }}>
              <Typography variant='subtitle1' gutterBottom>
                {t('CreateAgent.SelectTemplate')}
              </Typography>
              <Typography
                variant='body2'
                gutterBottom
                sx={{
                  color: 'text.secondary',
                }}
              >
                {t('CreateAgent.SelectTemplateDescription')}
              </Typography>
              <TemplateSearch
                placeholder={t('CreateAgent.SearchTemplates')}
                onTemplateSelect={handleTemplateSelect}
                testId='template-search-input'
              />
              {templateError && <Alert severity='error'>{t('Preference.FailedToUpdatePersonaConfig')}</Alert>}
              {selectedTemplate && (
                <Box sx={{ marginTop: 2, padding: 2, border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
                  <Typography variant='subtitle2'>{t('CreateAgent.SelectedTemplate')}: {selectedTemplate.name}</Typography>
                  {selectedTemplate.description && (
                    <Typography
                      variant='body2'
                      sx={{
                        color: 'text.secondary',
                      }}
                    >
                      {selectedTemplate.description}
                    </Typography>
                  )}
                </Box>
              )}
            </Box>
          </StepContainer>
        );

      case 'EditPrompt':
        return (
          <StepContainer>
            <Typography variant='h6' gutterBottom data-testid='edit-prompt-title'>
              {t('CreateAgent.EditPrompt')}
            </Typography>
            <Typography
              variant='body2'
              gutterBottom
              sx={{
                color: 'text.secondary',
              }}
            >
              {t('CreateAgent.EditPromptDescription')}
            </Typography>
            {temporaryAgentDefinition && promptSchema
              ? (
                <Box sx={{ mt: 2, height: 400, overflow: 'auto' }} data-testid='prompt-config-form'>
                  <PromptEditor
                    schema={promptSchema}
                    config={personaConfig(temporaryAgentDefinition)}
                    toolCatalog={previewTools ?? undefined}
                    onChange={updatedConfig => {
                      const latestDefinition = latestTemporaryAgentDefinitionReference.current ?? temporaryAgentDefinition;
                      handleAgentDefinitionChange({
                        ...latestDefinition,
                        ...updatedConfig,
                      });
                    }}
                  />
                </Box>
              )
              : (
                <Typography
                  variant='body2'
                  sx={{
                    color: 'text.secondary',
                  }}
                >
                  {t('CreateAgent.NoTemplateSelected')}
                </Typography>
              )}
          </StepContainer>
        );

      case 'ImmediateUse':
        return (
          <StepContainer>
            <Typography variant='h6' gutterBottom>
              {t('CreateAgent.ImmediateUse')}
            </Typography>
            <Typography
              variant='body2'
              gutterBottom
              sx={{
                color: 'text.secondary',
              }}
            >
              {t('CreateAgent.ImmediateUseDescription')}
            </Typography>
            {temporaryAgentDefinition && previewAgentId
              ? (
                <Box sx={{ flex: 1, border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden' }}>
                  <DesktopAgentChatTab
                    tab={{
                      id: `preview-${previewAgentId}`,
                      type: TabType.CHAT,
                      title: `${temporaryAgentDefinition.name} ${t('CreateAgent.Preview')}`,
                      agentId: previewAgentId,
                      state: TabState.ACTIVE,
                      isPinned: false,
                      createdAt: Date.now(),
                      updatedAt: Date.now(),
                    }}
                  />
                </Box>
              )
              : (
                <Typography
                  variant='body2'
                  sx={{
                    color: 'text.secondary',
                  }}
                >
                  {isLoading ? t('CreateAgent.CreatingPreview') : t('CreateAgent.NoTemplateSelected')}
                </Typography>
              )}
          </StepContainer>
        );

      default:
        return (
          <StepContainer>
            <Typography variant='h6' gutterBottom>
              Unknown Step: {STEPS[currentStep]}
            </Typography>
            <Typography variant='body2'>
              Current step index: {currentStep}, Step name: {STEPS[currentStep]}
            </Typography>
          </StepContainer>
        );
    }
  };

  return (
    <Container_>
      <Typography variant='h4' gutterBottom>
        {t('CreateAgent.Title')}
      </Typography>

      <Stepper activeStep={currentStep} alternativeLabel sx={{ mb: 4 }}>
        {STEPS.map((step) => (
          <Step key={step}>
            <StepLabel>{t(`CreateAgent.${step}`)}</StepLabel>
          </Step>
        ))}
      </Stepper>

      <StepSection>
        {renderStepContent()}
      </StepSection>

      <ActionBar>
        <Button
          disabled={currentStep === 0}
          onClick={handleBack}
        >
          {t('CreateAgent.Back')}
        </Button>

        <Box>
          {currentStep === STEPS.length - 1
            ? (
              <Button
                variant='contained'
                onClick={handleSaveAndUse}
                disabled={!temporaryAgentDefinition}
                data-testid='save-and-use-button'
              >
                {t('CreateAgent.SaveAndUse')}
              </Button>
            )
            : (
              <Button
                variant='contained'
                onClick={handleNext}
                disabled={!canProceed()}
                data-testid='next-button'
              >
                {t('CreateAgent.Next')}
              </Button>
            )}
        </Box>
      </ActionBar>
    </Container_>
  );
};

export default CreateNewAgentContent;
