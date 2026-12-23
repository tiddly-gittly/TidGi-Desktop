import { Alert, Box, CircularProgress, styled } from '@mui/material';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import { arePromptConfigsEquivalent } from '@services/agentDefinition/promptConfigComparison';
import debounce from 'lodash/debounce';

import React, { type Dispatch, FC, lazy, type SetStateAction, Suspense, SyntheticEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { PromptConfigForm } from '@memeloop/react-ui/agent/prompts';
import type { AgentFrameworkConfig, PromptPreviewController, PromptPreviewDialogState } from 'memeloop';
import { getPromptEditorLabels } from '../../../promptEditorLabels';
import { AgentSwitcher } from '../AgentSwitcher';

// Lazy load Monaco Editor only when needed
const MonacoEditor = lazy(async () => await import('@monaco-editor/react'));

const EditorTabs = styled(Tabs)`
  margin-bottom: ${({ theme }) => theme.spacing(2)};
  border-bottom: 1px solid ${({ theme }) => theme.palette.divider};
`;

interface EditViewProps {
  agentDefinitionId?: string;
  onSwitchAssistant?: (definitionId: string) => Promise<void>;
  assistantSwitchDisabled?: boolean;
  isFullScreen: boolean;
  inputText: string;
  agentId: string;
  state: PromptPreviewDialogState;
  controller: PromptPreviewController;
  agentFrameworkConfigLoading: boolean;
  agentFrameworkConfig: AgentFrameworkConfig | undefined;
  setAgentFrameworkConfig: Dispatch<SetStateAction<AgentFrameworkConfig | undefined>>;
  handlerSchema: Record<string, unknown> | undefined;
  persistAgentFrameworkConfig: (config: AgentFrameworkConfig) => Promise<void>;
}

export const EditView: FC<EditViewProps> = ({
  agentDefinitionId,
  onSwitchAssistant,
  assistantSwitchDisabled,
  isFullScreen,
  inputText,
  agentId,
  state,
  controller,
  agentFrameworkConfigLoading,
  agentFrameworkConfig,
  setAgentFrameworkConfig,
  handlerSchema,
  persistAgentFrameworkConfig,
}) => {
  const { t } = useTranslation('agent');
  const [editorMode, setEditorMode] = useState<'form' | 'code'>('form');
  const [monacoInitialized, setMonacoInitialized] = useState(false);
  const { formFieldsToScrollTo } = state;
  const [switching, setSwitching] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const persistence = useRef<Promise<void>>(Promise.resolve());
  const active = useRef(true);

  const persistAndRefresh = useCallback((updatedConfig: AgentFrameworkConfig) => {
    const pending = persistence.current.catch(() => undefined).then(async () => {
      await persistAgentFrameworkConfig(updatedConfig);
      // A save can finish after the user has switched to a read-only request.
      if (!active.current) return;
      setSaveError(undefined);
      await controller.generate(updatedConfig, agentId, inputText.trim().length === 0 ? undefined : inputText);
    });
    persistence.current = pending;
    void pending.catch((error: unknown) => {
      setSaveError(error instanceof Error ? error.message : String(error));
      void window.service.native.log('error', 'EditView: Error auto-saving config:', { error });
    });
    return pending;
  }, [agentId, controller, inputText, persistAgentFrameworkConfig]);

  const handleFormChange = useMemo(
    () =>
      debounce(
        (updatedConfig: AgentFrameworkConfig) => {
          return persistAndRefresh(updatedConfig);
        },
        500,
        { leading: false, maxWait: 2000 },
      ),
    [persistAndRefresh],
  );
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      handleFormChange.cancel();
    };
  }, [handleFormChange]);

  const handleSwitchAssistant = async (definitionId: string) => {
    if (!onSwitchAssistant || switching || assistantSwitchDisabled) return;
    setSwitching(true);
    setSaveError(undefined);
    try {
      await handleFormChange.flush();
      await persistence.current;
      await onSwitchAssistant(definitionId);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSwitching(false);
    }
  };

  // 输入时立即更新本地 config，避免 formData 滞后导致 RJSF 输入框光标跳动；持久化由 handleFormChange 防抖执行
  const handleInputChange = useCallback((changedFormData: AgentFrameworkConfig) => {
    if (arePromptConfigsEquivalent(changedFormData, agentFrameworkConfig)) return;
    setAgentFrameworkConfig(changedFormData);
    void handleFormChange(changedFormData);
  }, [agentFrameworkConfig, setAgentFrameworkConfig, handleFormChange]);

  const handleEditorModeChange = useCallback(async (_event: SyntheticEvent, newValue: 'form' | 'code') => {
    setEditorMode(newValue);
    // Only initialize Monaco when switching to code mode
    if (newValue === 'code' && !monacoInitialized) {
      const { initMonacoEditor } = await import('@/helpers/monacoConfig');
      initMonacoEditor();
      setMonacoInitialized(true);
    }
  }, [monacoInitialized]);

  const handleEditorChange = useCallback((value: string | undefined) => {
    if (!value) return;
    try {
      const parsedConfig = JSON.parse(value) as AgentFrameworkConfig;
      setAgentFrameworkConfig(parsedConfig);
      void handleFormChange(parsedConfig);
    } catch (error) {
      void window.service.native.log('error', 'EditView: Invalid JSON in code editor:', { error });
    }
  }, [handleFormChange, setAgentFrameworkConfig]);

  return (
    <Box
      sx={{
        borderLeft: { xs: 0, md: 1 },
        borderTop: { xs: 1, md: 0 },
        borderColor: 'divider',
        pl: { xs: 0, md: 2 },
        pt: { xs: 2, md: 0 },
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        height: isFullScreen ? '100%' : '70vh',
      }}
    >
      {onSwitchAssistant && (
        <Box sx={{ mb: 2, pt: 1 }}>
          <AgentSwitcher
            currentAgentDefId={agentDefinitionId}
            disabled={assistantSwitchDisabled || switching || agentFrameworkConfigLoading}
            onSwitch={definitionId => {
              void handleSwitchAssistant(definitionId);
            }}
          />
        </Box>
      )}
      {saveError && <Alert severity='error'>{saveError}</Alert>}
      <Box sx={{ mb: 2 }}>
        <EditorTabs
          value={editorMode}
          onChange={handleEditorModeChange}
          variant='fullWidth'
          aria-label={t('Prompt.EditorModeTabs')}
        >
          <Tab
            value='form'
            label={t('Prompt.FormEditor')}
            sx={{ textTransform: 'none' }}
          />
          <Tab
            value='code'
            label={t('Prompt.CodeEditor')}
            sx={{ textTransform: 'none' }}
          />
        </EditorTabs>
      </Box>
      <Box component='fieldset' disabled={switching} sx={{ flex: 1, overflow: 'auto', border: 0, m: 0, p: 0, minWidth: 0 }}>
        {editorMode === 'form' && (
          <PromptConfigForm
            schema={handlerSchema ?? {}}
            formData={agentFrameworkConfig}
            onChange={handleInputChange}
            loading={agentFrameworkConfigLoading}
            formFieldsToScrollTo={formFieldsToScrollTo}
            promptEditorLabels={getPromptEditorLabels(t)}
            onFieldReveal={() => {
              controller.setFormFieldsToScrollTo([]);
            }}
          />
        )}
        {editorMode === 'code' && (
          <Suspense
            fallback={
              <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
                <CircularProgress />
              </Box>
            }
          >
            <MonacoEditor
              height='100%'
              defaultLanguage='json'
              value={agentFrameworkConfig ? JSON.stringify(agentFrameworkConfig, null, 2) : '{}'}
              onChange={handleEditorChange}
              options={{
                minimap: { enabled: true },
                fontSize: 14,
                wordWrap: 'on',
                automaticLayout: true,
                formatOnPaste: true,
                formatOnType: true,
                scrollBeyondLastLine: false,
              }}
            />
          </Suspense>
        )}
      </Box>
    </Box>
  );
};
