import { Alert, Box, Button, Checkbox, CircularProgress, FormControlLabel, MenuItem, styled, TextField, Typography } from '@mui/material';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import { arePromptConfigsEquivalent } from '@services/agentDefinition/promptConfigComparison';
import type { DesktopAgentConfig, DesktopToolCatalog } from '@services/agentInstance/interface';
import { isEqual } from 'lodash';

import React, { type Dispatch, FC, lazy, type SetStateAction, Suspense, SyntheticEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentDefinition, PromptPreviewController, PromptPreviewDialogState } from 'memeloop';
import { PromptEditor } from '../../../components/PromptEditor';
import { visiblePromptTrees } from '../../../personaConfig';
import { parsePromptJson } from '../../../promptEditorConfig';
import { AgentSwitcher } from '../AgentSwitcher';

// Lazy load Monaco Editor only when needed
const MonacoEditor = lazy(async () => await import('@monaco-editor/react'));

const EditorTabs = styled(Tabs)`
  margin-bottom: ${({ theme }) => theme.spacing(2)};
  border-bottom: 1px solid ${({ theme }) => theme.palette.divider};
`;

interface EditViewProps {
  toolCatalog?: DesktopToolCatalog | null;
  definition?: AgentDefinition;
  agentDefinitionId?: string;
  onSwitchAssistant?: (definitionId: string) => Promise<void>;
  assistantSwitchDisabled?: boolean;
  isFullScreen: boolean;
  inputText: string;
  agentId: string;
  state: PromptPreviewDialogState;
  controller: PromptPreviewController;
  personaConfigLoading: boolean;
  personaConfig: DesktopAgentConfig | undefined;
  setDesktopAgentConfig: Dispatch<SetStateAction<DesktopAgentConfig | undefined>>;
  handlerSchema: Record<string, unknown> | undefined;
  persistDesktopAgentConfig: (config: DesktopAgentConfig) => Promise<void>;
  compactAndPersistConfig?: (config: DesktopAgentConfig) => Promise<void>;
  onEditorStateChange?: (state: { dirty: boolean; busy: boolean }) => void;
}

export const EditView: FC<EditViewProps> = ({
  toolCatalog,
  definition,
  agentDefinitionId,
  onSwitchAssistant,
  assistantSwitchDisabled,
  isFullScreen,
  inputText,
  agentId,
  state,
  controller,
  personaConfigLoading,
  personaConfig,
  setDesktopAgentConfig,
  handlerSchema,
  persistDesktopAgentConfig,
  compactAndPersistConfig,
  onEditorStateChange,
}) => {
  const { t } = useTranslation('agent');
  const [editorMode, setEditorMode] = useState<'form' | 'code'>('form');
  const [monacoInitialized, setMonacoInitialized] = useState(false);
  const { formFieldsToScrollTo } = state;
  const [switching, setSwitching] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [compactFirst, setCompactFirst] = useState(false);
  const [draft, setDraft] = useState<DesktopAgentConfig>();
  const [slot, setSlot] = useState('');
  const [jsonText, setJsonText] = useState<string>();
  const parsed = useMemo(() => jsonText === undefined ? undefined : parsePromptJson(jsonText), [jsonText]);
  const invalid = jsonText !== undefined && !parsed;
  const base = draft ?? personaConfig;
  const trees = visiblePromptTrees(base ?? {}, definition);
  const nodes = (slot ? trees.promptTrees?.[slot] : trees.prompts) ?? [];
  const config = base && parsed
    ? {
      ...base,
      contributions: {
        ...base.contributions,
        ...(slot ? { promptTrees: { ...base.contributions?.promptTrees, [slot]: parsed } } : { prompts: parsed }),
      },
    }
    : base;
  const promptsChanged = !invalid && !arePromptConfigsEquivalent(config?.contributions, personaConfig?.contributions);
  const dirty = invalid || promptsChanged || !isEqual(config?.toolPolicy, personaConfig?.toolPolicy);
  const shouldCompact = promptsChanged && compactFirst;
  const busy = switching || saving;
  const active = useRef(true);

  useEffect(() => {
    onEditorStateChange?.({ dirty, busy });
  }, [dirty, busy, onEditorStateChange]);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const discard = () => {
    setDraft(undefined);
    setJsonText(undefined);
    setSaveError(undefined);
    setCompactFirst(false);
  };

  const save = async () => {
    const persist = shouldCompact ? compactAndPersistConfig : persistDesktopAgentConfig;
    if (!persist || !config || !dirty || invalid || busy || assistantSwitchDisabled) return;
    setSaving(true);
    setSaveError(undefined);
    try {
      await persist(config);
      if (!active.current) return;
      setDesktopAgentConfig(config);
      discard();
      await controller.generate(config.contributions, agentId, inputText.trim() ? inputText : undefined);
    } catch (error) {
      if (active.current) setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      if (active.current) setSaving(false);
    }
  };

  const handleSwitchAssistant = async (definitionId: string) => {
    if (!onSwitchAssistant || busy || dirty || assistantSwitchDisabled) return;
    setSwitching(true);
    setSaveError(undefined);
    try {
      await onSwitchAssistant(definitionId);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSwitching(false);
    }
  };

  const handleEditorModeChange = useCallback(async (_event: SyntheticEvent, newValue: 'form' | 'code') => {
    if (invalid || busy) return;
    if (parsed) setDraft(config);
    setJsonText(undefined);
    setEditorMode(newValue);
    // Only initialize Monaco when switching to code mode
    if (newValue === 'code' && !monacoInitialized) {
      const { initMonacoEditor } = await import('@/helpers/monacoConfig');
      initMonacoEditor();
      setMonacoInitialized(true);
    }
  }, [monacoInitialized, parsed, config, invalid, busy]);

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
            disabled={assistantSwitchDisabled || busy || dirty || personaConfigLoading}
            onSwitch={definitionId => {
              void handleSwitchAssistant(definitionId);
            }}
          />
        </Box>
      )}
      {saveError && <Alert severity='error'>{saveError}</Alert>}
      {invalid && <Alert severity='error'>{t('Prompt.InvalidJson')}</Alert>}
      <Box>
        <EditorTabs
          value={editorMode}
          onChange={handleEditorModeChange}
          variant='fullWidth'
          aria-label={t('Prompt.EditorModeTabs')}
        >
          <Tab
            disabled={invalid || busy}
            value='form'
            label={t('Prompt.FormEditor')}
            sx={{ textTransform: 'none' }}
          />
          <Tab
            disabled={busy}
            value='code'
            label={t('Prompt.CodeEditor')}
            sx={{ textTransform: 'none' }}
          />
        </EditorTabs>
      </Box>
      <Box component='fieldset' disabled={busy} sx={{ flex: 1, overflow: 'auto', border: 0, m: 0, p: 0, minWidth: 0, minHeight: 0 }}>
        {personaConfigLoading && <CircularProgress />}
        {!personaConfigLoading && !config && <Alert severity='error'>{t('Preference.FailedToLoadPersonaConfig')}</Alert>}
        {editorMode === 'form' && config && (
          <PromptEditor
            schema={handlerSchema}
            config={config}
            definition={definition}
            toolCatalog={toolCatalog}
            onChange={setDraft}
            disabled={busy}
            formFieldsToScrollTo={formFieldsToScrollTo}
            onFieldReveal={() => {
              controller.setFormFieldsToScrollTo([]);
            }}
          />
        )}
        {editorMode === 'code' && Object.keys(trees.promptTrees ?? {}).length > 0 && (
          <TextField
            select
            fullWidth
            size='small'
            sx={{ my: 1 }}
            label={t('Prompt.Tree')}
            disabled={invalid || busy}
            value={slot}
            slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
            onChange={event => {
              if (parsed) setDraft(config);
              setJsonText(undefined);
              setSlot(event.target.value);
            }}
          >
            <MenuItem value=''>{t('Prompt.Prompt')}</MenuItem>
            {Object.keys(trees.promptTrees ?? {}).map(name => <MenuItem key={name} value={name}>{t('PromptConfig.Slot', { slot: name })}</MenuItem>)}
          </TextField>
        )}
        {editorMode === 'code' && config && monacoInitialized && (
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
              value={jsonText ?? JSON.stringify(nodes, null, 2)}
              onChange={value => {
                setJsonText(value ?? '');
              }}
              options={{
                readOnly: busy,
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
      <Box sx={{ py: 1, pr: 1, borderTop: 1, borderColor: 'divider' }}>
        {dirty && <Typography variant='body2' color='text.secondary'>{t('Prompt.Unsaved')}</Typography>}
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
          {promptsChanged && compactAndPersistConfig && (
            <FormControlLabel
              control={
                <Checkbox
                  size='small'
                  disabled={busy}
                  checked={compactFirst}
                  onChange={(_, value) => {
                    setCompactFirst(value);
                  }}
                />
              }
              label={t('Prompt.CompactBeforeApply')}
            />
          )}
          <Button sx={{ ml: 'auto' }} disabled={busy || !dirty} onClick={discard}>{t('Prompt.Discard')}</Button>
          <Button
            variant='contained'
            disabled={busy || invalid || !dirty || assistantSwitchDisabled || (shouldCompact && !compactAndPersistConfig)}
            onClick={() => void save()}
          >
            {saving && <CircularProgress size={16} sx={{ mr: 1 }} />}
            {t('Prompt.Apply')}
          </Button>
        </Box>
      </Box>
    </Box>
  );
};
