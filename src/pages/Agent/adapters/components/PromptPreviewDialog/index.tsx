import { useAgentFrameworkConfigManagement } from '@/windows/Preferences/sections/ExternalAPI/useAgentFrameworkConfigManagement';
import CloseIcon from '@mui/icons-material/Close';
import FullscreenIcon from '@mui/icons-material/Fullscreen';
import FullscreenExitIcon from '@mui/icons-material/FullscreenExit';
import SaveIcon from '@mui/icons-material/Save';
import Box from '@mui/material/Box';
import Dialog from '@mui/material/Dialog';
import MuiDialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import Snackbar from '@mui/material/Snackbar';
import Switch from '@mui/material/Switch';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Tooltip from '@mui/material/Tooltip';
import type { PromptPreviewController, PromptPreviewDialogState } from 'memeloop';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { disabledPromptTools, withToolSelection } from '../../../promptEditorConfig';
import { createEditableAgentFrameworkConfig } from '../../../TabContent/TabTypes/agentDefinitionFrameworkConfig';
import { useConversationToolGroups } from '../../hooks/useConversationToolGroups';
import { EditView } from './EditView';
import { PreviewProgressBar } from './PreviewProgressBar';
import { PreviewTabsView } from './PreviewTabsView';

export interface PromptPreviewDialogProps {
  agentId: string;
  agentDefinitionId: string;
  state: PromptPreviewDialogState;
  controller: PromptPreviewController;
  open: boolean;
  onClose: () => void;
  inputText?: string;
  initialBaseMode?: 'preview' | 'edit';
  /** Render as the content of the dedicated BrowserWindow. */
  windowed?: boolean;
  onSwitchAssistant?: (definitionId: string) => Promise<void>;
  assistantSwitchDisabled?: boolean;
}

export interface PromptPreviewPaneVisibility {
  preview: boolean;
  edit: boolean;
}

/** Toggle one pane while preserving the invariant that at least one stays visible. */
export function togglePromptPreviewPane(
  visibility: PromptPreviewPaneVisibility,
  pane: keyof PromptPreviewPaneVisibility,
): PromptPreviewPaneVisibility {
  const otherPane = pane === 'preview' ? 'edit' : 'preview';
  if (visibility[pane] && !visibility[otherPane]) return visibility;
  return { ...visibility, [pane]: !visibility[pane] };
}

export const PromptPreviewDialog: React.FC<PromptPreviewDialogProps> = ({
  agentId,
  agentDefinitionId,
  state,
  controller,
  open,
  onClose,
  inputText = '',
  initialBaseMode = 'preview',
  windowed = false,
  onSwitchAssistant,
  assistantSwitchDisabled,
}) => {
  const { t } = useTranslation('agent');

  const [isFullScreen, setIsFullScreen] = useState(false);
  const [visiblePanes, setVisiblePanes] = useState(() => ({
    preview: initialBaseMode === 'preview',
    edit: initialBaseMode === 'edit',
  }));
  const [source, setSource] = useState<'next' | 'last-request'>('next');
  const historical = source === 'last-request';
  const showPreview = historical || visiblePanes.preview;
  const showEdit = !historical && visiblePanes.edit;
  const toolCatalog = useConversationToolGroups(open && showEdit ? agentId : undefined, agentDefinitionId);
  const [savedSnackbarOpen, setSavedSnackbarOpen] = useState(false);
  const [editor, setEditor] = useState({ dirty: false, busy: false });
  const [definitionError, setDefinitionError] = useState(false);
  const initialGenerationKey = useRef<string | undefined>(undefined);
  const wasOpen = useRef(open);

  const {
    loading: agentFrameworkConfigLoading,
    config: agentFrameworkConfig,
    definition,
    setConfig: setAgentFrameworkConfig,
    schema: handlerSchema,
    persistConfig: persistAgentFrameworkConfig,
    compactAndPersistConfig,
  } = useAgentFrameworkConfigManagement({
    agentDefId: agentDefinitionId,
    agentId,
  });

  // Copy only the applied prompts and tool choices, never conversation workflow inputs or approvals.
  const handleSaveToDefinition = useCallback(async () => {
    if (historical || editor.dirty || editor.busy || !agentFrameworkConfig) return;
    try {
      const agentDefinition = await window.service.agentDefinition.getAgentDef(agentDefinitionId);
      if (!agentDefinition) throw new Error('Persona not found');
      const config = withToolSelection(
        {
          ...createEditableAgentFrameworkConfig(agentDefinition),
          prompts: agentFrameworkConfig.prompts,
        },
        disabledPromptTools(agentFrameworkConfig),
        agentDefinition,
      );
      await window.service.agentDefinition.updateAgentDef({ id: agentDefinitionId, agentFrameworkConfig: config });
      setDefinitionError(false);
    } catch (error) {
      setDefinitionError(true);
      void window.service.native.log('error', 'Failed to save config to definition', { error });
    }
    setSavedSnackbarOpen(true);
  }, [agentDefinitionId, agentFrameworkConfig, historical, editor]);

  useEffect(() => {
    if (!open) {
      initialGenerationKey.current = undefined;
      setSource('next');
      return;
    }
    if (historical) {
      const key = `last-request\u0000${agentId}`;
      if (initialGenerationKey.current === key) return;
      initialGenerationKey.current = key;
      void controller.generate(agentFrameworkConfig ?? { prompts: [], plugins: [] }, agentId, undefined, 'last-request');
      return;
    }
    if (agentFrameworkConfigLoading || !agentFrameworkConfig) return;
    const generationKey = `${agentId}\u0000${agentDefinitionId}\u0000${inputText}`;
    if (initialGenerationKey.current === generationKey) return;
    initialGenerationKey.current = generationKey;
    void controller.generate(
      agentFrameworkConfig,
      agentId,
      inputText.trim().length === 0 ? undefined : inputText,
    );
  }, [agentDefinitionId, agentFrameworkConfig, agentFrameworkConfigLoading, agentId, controller, historical, inputText, open]);

  const handleToggleFullScreen = useCallback((): void => {
    setIsFullScreen(previous => !previous);
  }, []);

  // A tree selection always reveals the editor while preserving the preview.
  const { formFieldsToScrollTo } = state;
  useEffect(() => {
    if (!historical && formFieldsToScrollTo.length > 0) {
      setVisiblePanes(previous => previous.edit ? previous : { ...previous, edit: true });
    }
  }, [formFieldsToScrollTo, historical]);

  useEffect(() => {
    const justOpened = open && !wasOpen.current;
    wasOpen.current = open;
    if (justOpened) {
      setVisiblePanes({
        preview: initialBaseMode === 'preview',
        edit: initialBaseMode === 'edit',
      });
    }
  }, [initialBaseMode, open]);

  const contentFullScreen = isFullScreen || windowed;
  const close = () => {
    if (!editor.busy && (!editor.dirty || window.confirm(t('Prompt.DiscardConfirm')))) onClose();
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      maxWidth={contentFullScreen ? false : 'md'}
      fullWidth
      fullScreen={contentFullScreen}
      slotProps={{
        paper: {
          sx: {
            ...(contentFullScreen && {
              m: 0,
              width: '100%',
              height: '100%',
              maxHeight: '100%',
              maxWidth: '100%',
              borderRadius: 0,
            }),
          },
        },
      }}
    >
      <DialogTitle aria-label={t('Prompt.Preview')}>
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, width: '100%' }}>
          <ToggleButtonGroup
            exclusive
            size='small'
            color='primary'
            value={source}
            disabled={editor.busy}
            aria-label={t('Prompt.RequestSource')}
            onChange={(_, next: typeof source | null) => {
              if (!next) return;
              // Drop the previous audit and any selected editor path before changing the label.
              controller.open(initialBaseMode);
              setSource(next);
            }}
            sx={{ '& button': { textTransform: 'none' } }}
          >
            <ToggleButton value='next'>{t('Prompt.NextRequest')}</ToggleButton>
            <ToggleButton value='last-request'>{t('Prompt.LastRequest')}</ToggleButton>
          </ToggleButtonGroup>
          <Box sx={{ display: 'flex', alignItems: 'center', ml: 'auto' }}>
            {!historical && (
              <>
                <FormControlLabel
                  control={
                    <Switch
                      checked={showPreview}
                      disabled={showPreview && !showEdit}
                      onChange={() => {
                        setVisiblePanes(previous => togglePromptPreviewPane(previous, 'preview'));
                      }}
                      slotProps={{ input: { 'aria-label': t('Prompt.ShowPreview') } }}
                    />
                  }
                  label={t('Prompt.ShowPreview')}
                />
                <FormControlLabel
                  control={
                    <Switch
                      checked={showEdit}
                      disabled={showEdit && !showPreview}
                      onChange={() => {
                        setVisiblePanes(previous => togglePromptPreviewPane(previous, 'edit'));
                      }}
                      slotProps={{ input: { 'aria-label': t('Prompt.ShowEditor') } }}
                    />
                  }
                  label={t('Prompt.ShowEditor')}
                />
              </>
            )}
            {/* Save to definition button — only in edit mode */}
            {showEdit && (
              <Tooltip title={t('Preference.SaveToDefinition')}>
                <span>
                  <IconButton
                    aria-label={t('Preference.SaveToDefinition')}
                    disabled={editor.busy || editor.dirty || !agentFrameworkConfig}
                    onClick={() => {
                      void handleSaveToDefinition();
                    }}
                    sx={{ mr: 1 }}
                    data-testid='save-to-definition-button'
                  >
                    <SaveIcon />
                  </IconButton>
                </span>
              </Tooltip>
            )}
            {!windowed && (
              <IconButton
                aria-label={isFullScreen ? t('Prompt.ExitFullScreen') : t('Prompt.EnterFullScreen')}
                onClick={handleToggleFullScreen}
                sx={{ mr: 1 }}
                title={isFullScreen ? t('Prompt.ExitFullScreen') : t('Prompt.EnterFullScreen')}
              >
                {isFullScreen ? <FullscreenExitIcon /> : <FullscreenIcon />}
              </IconButton>
            )}
            <IconButton
              aria-label={t('Prompt.Close')}
              disabled={editor.busy}
              onClick={close}
            >
              <CloseIcon />
            </IconButton>
          </Box>
        </Box>
      </DialogTitle>
      <MuiDialogContent
        sx={{
          ...(contentFullScreen && {
            padding: 0,
            overflow: 'hidden',
            minHeight: 0,
          }),
        }}
      >
        <Box
          sx={{
            display: 'flex',
            flexDirection: { xs: 'column', md: 'row' },
            gap: 2,
            height: contentFullScreen ? '100%' : '70vh',
            overflow: 'auto',
          }}
        >
          {showPreview && (
            <Box
              sx={{
                flex: '1',
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                minWidth: 0,
                minHeight: 240,
              }}
            >
              <PreviewProgressBar show={state.loading && !historical} state={state} />
              <PreviewTabsView
                isFullScreen={contentFullScreen}
                state={state}
                controller={controller}
                historical={historical}
                comparisonContext={{ conversationId: agentId, config: agentFrameworkConfig, inputText }}
              />
            </Box>
          )}
          {/* Keep the draft and partial JSON intact across preview, split and history layouts. */}
          {(showEdit || editor.dirty || editor.busy) && (
            <Box
              sx={{
                flex: showPreview ? { xs: '1 0 320px', md: '0 0 50%' } : 1,
                overflow: 'hidden',
                display: showEdit ? 'flex' : 'none',
                flexDirection: 'column',
                minWidth: 0,
                minHeight: 320,
              }}
            >
              <EditView
                toolCatalog={toolCatalog}
                definition={definition}
                compactAndPersistConfig={compactAndPersistConfig}
                onEditorStateChange={setEditor}
                isFullScreen={contentFullScreen}
                inputText={inputText}
                agentId={agentId}
                state={state}
                controller={controller}
                agentFrameworkConfigLoading={agentFrameworkConfigLoading}
                agentFrameworkConfig={agentFrameworkConfig}
                setAgentFrameworkConfig={setAgentFrameworkConfig}
                handlerSchema={handlerSchema}
                persistAgentFrameworkConfig={persistAgentFrameworkConfig}
                agentDefinitionId={agentDefinitionId}
                onSwitchAssistant={onSwitchAssistant}
                assistantSwitchDisabled={assistantSwitchDisabled}
              />
            </Box>
          )}
        </Box>
      </MuiDialogContent>
      <Snackbar
        open={savedSnackbarOpen}
        autoHideDuration={2000}
        onClose={() => {
          setSavedSnackbarOpen(false);
        }}
        message={definitionError ? t('Preference.FailedToUpdateFrameworkConfig') : t('Preference.SaveToDefinitionDescription')}
      />
    </Dialog>
  );
};
