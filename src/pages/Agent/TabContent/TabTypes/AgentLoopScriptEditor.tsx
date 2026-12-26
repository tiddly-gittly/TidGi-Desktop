import { Alert, Box, Button, Stack, TextField, Typography } from '@mui/material';
import { type AgentDefinition, getBuiltinAgentAgentLoopSource, getBuiltinAgentToolLoopSource, getBuiltinPersonas, workflowHostId } from 'memeloop';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

function workflowSource({ workflow }: AgentDefinition) {
  if (workflow?.kind === 'source') return workflow.source;
  if (workflow?.kind === 'builtin') {
    return getBuiltinAgentAgentLoopSource(workflow.id) ?? getBuiltinAgentToolLoopSource(workflow.id) ?? '';
  }
  return '';
}

function workflowMetadata(definition: AgentDefinition) {
  if (workflowHostId(definition) !== 'agent-agent-loop') return definition.metadata ?? {};
  const worker = getBuiltinPersonas().find(persona => workflowHostId(persona) === 'agent-tool-loop' && persona.id !== definition.id);
  if (!worker) return definition.metadata ?? {};
  return { workers: [worker.id], reviewers: [worker.id], maxIterations: 4, ...definition.metadata };
}

interface WorkflowEditorProps {
  definition: AgentDefinition;
  onSave: (source: string, metadata: Record<string, unknown>) => Promise<void>;
}

// Only explicit saves replace the selected workflow with inline source.
export function AgentLoopScriptEditor({ definition, onSave }: WorkflowEditorProps) {
  const { t } = useTranslation('agent');
  const [source, setSource] = useState(() => workflowSource(definition));
  const [metadata, setMetadata] = useState(() => JSON.stringify(workflowMetadata(definition), null, 2));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    setSaved(false);
    let parsed: unknown;
    try {
      parsed = JSON.parse(metadata);
    } catch {
      setError(t('LoopScript.InvalidMetadata'));
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setError(t('LoopScript.InvalidMetadata'));
      return;
    }
    setError('');
    setBusy(true);
    try {
      await onSave(source, parsed as Record<string, unknown>);
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const codeInput = { input: { sx: { fontFamily: 'monospace', fontSize: '0.85rem' } } };
  return (
    <Stack spacing={2} data-testid='agent-loop-script-editor'>
      <Typography variant='h6'>{t('Workflow.Label')}</Typography>
      <Typography variant='body2' color='text.secondary'>{t('LoopScript.Description')}</Typography>
      <TextField
        label={t('LoopScript.Source')}
        multiline
        minRows={8}
        maxRows={20}
        slotProps={codeInput}
        value={source}
        disabled={busy}
        onChange={event => {
          setSource(event.target.value);
          setSaved(false);
          setError('');
        }}
      />
      <TextField
        label={t('LoopScript.Metadata')}
        multiline
        minRows={3}
        maxRows={10}
        slotProps={codeInput}
        value={metadata}
        disabled={busy}
        onChange={event => {
          setMetadata(event.target.value);
          setSaved(false);
          setError('');
        }}
      />
      {error && <Alert severity='error'>{error}</Alert>}
      {saved && <Alert severity='success' data-testid='workflow-save-success'>{t('LoopScript.Saved')}</Alert>}
      <Box>
        <Button data-testid='workflow-save' variant='contained' disabled={busy || !source.trim()} onClick={() => void save()}>
          {t('LoopScript.Save')}
        </Button>
      </Box>
    </Stack>
  );
}
