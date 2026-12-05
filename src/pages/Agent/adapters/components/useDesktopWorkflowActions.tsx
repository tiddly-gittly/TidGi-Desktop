import { type AgentChatErrorPresentation, type ComposerAction, getGoalPanelLabels, GoalDialog } from '@memeloop/react-ui/agent';
import FlagOutlinedIcon from '@mui/icons-material/FlagOutlined';
import TextFieldsIcon from '@mui/icons-material/TextFields';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, TextField } from '@mui/material';
import type { ConversationMessageListProjection, GoalClient, LoopScriptCapabilities, WorkflowComposerAction } from 'memeloop';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { catchError, filter, from, of, startWith, switchMap } from 'rxjs';
import { handleDesktopAgentErrorAction } from '../openAgentRunErrorSettings';

const goalClient: GoalClient = {
  get: conversationId => window.service.agentInstance.getGoal(conversationId),
  start: input => window.service.agentInstance.startGoal(input),
  pause: input => window.service.agentInstance.pauseGoal(input),
  resume: input => window.service.agentInstance.resumeGoal(input),
  complete: input => window.service.agentInstance.completeGoal(input),
};

type ResolveErrorPresentation = (error: Error | ConversationMessageListProjection) => AgentChatErrorPresentation | null;

export function useDesktopWorkflowActions(conversationId: string, definitionId: string, resolveErrorPresentation: ResolveErrorPresentation) {
  const { i18n } = useTranslation('agent');
  const [declarations, setDeclarations] = useState<readonly WorkflowComposerAction[]>([]);
  const [selection, setSelection] = useState<string>();
  const selected = declarations.find(action => action.id === selection);
  const labels = getGoalPanelLabels(i18n.language);
  const close = () => {
    setSelection(undefined);
  };

  useEffect(() => {
    const subscription = window.observables.agentDefinition.workflowChanged$.pipe(
      filter(id => id === definitionId),
      startWith(definitionId),
      switchMap(() =>
        from(window.service.agentInstance.getConversationWorkflowCapabilities(conversationId)).pipe(
          catchError((error: unknown) => {
            void window.service.native.log('warn', 'Failed to load workflow actions', { conversationId, error });
            return of<LoopScriptCapabilities>({});
          }),
        )
      ),
    ).subscribe(capabilities => {
      setDeclarations(capabilities.composerActions ?? []);
      setSelection(undefined);
    });
    return () => {
      subscription.unsubscribe();
    };
  }, [conversationId, definitionId]);

  const actions: ComposerAction[] = declarations.map(action => ({
    id: `workflow-action-${action.id}`,
    label: action.handler === 'goal' ? labels.title : action.label,
    description: action.description,
    icon: action.handler === 'goal' ? <FlagOutlinedIcon fontSize='small' /> : <TextFieldsIcon fontSize='small' />,
    run: () => {
      setSelection(action.id);
    },
  }));
  return {
    actions,
    dialog: selected?.handler === 'goal'
      ? (
        <GoalDialog
          client={goalClient}
          conversationId={conversationId}
          definitionId={definitionId}
          labels={labels}
          resolveErrorPresentation={resolveErrorPresentation}
          onErrorAction={handleDesktopAgentErrorAction}
          onClose={close}
        />
      )
      : selected && <WorkflowTextDialog action={selected} conversationId={conversationId} definitionId={definitionId} close={close} />,
  };
}

async function loadFrameworkConfig(conversationId: string, definitionId: string) {
  const conversation = await window.service.agentInstance.getAgentMetadata(conversationId);
  return conversation?.agentFrameworkConfig ?? (await window.service.agentDefinition.getAgentDef(definitionId))?.agentFrameworkConfig ??
    { prompts: [], plugins: [] };
}

function WorkflowTextDialog({ action, conversationId, definitionId, close }: {
  action: WorkflowComposerAction;
  conversationId: string;
  definitionId: string;
  close: () => void;
}) {
  const { t } = useTranslation(['agent', 'translation']);
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    const subscription = from(loadFrameworkConfig(conversationId, definitionId)).subscribe({
      next: config => {
        setDraft(config.workflowInputs?.[action.id] ?? '');
      },
      error: () => {
        setError(true);
      },
    });
    return () => {
      subscription.unsubscribe();
    };
  }, [action.id, conversationId, definitionId]);

  async function save() {
    if (draft === undefined) return;
    setSaving(true);
    setError(false);
    try {
      const config = await loadFrameworkConfig(conversationId, definitionId);
      await window.service.agentInstance.updateAgent(conversationId, {
        agentFrameworkConfig: { ...config, workflowInputs: { ...config.workflowInputs, [action.id]: draft } },
      });
      close();
    } catch {
      setError(true);
      setSaving(false);
    }
  }

  return (
    <Dialog open onClose={saving ? undefined : close} fullWidth maxWidth='sm'>
      <DialogTitle>{action.label}</DialogTitle>
      <DialogContent>
        {error && <Alert severity='error'>{t('Chat.OperationError')}</Alert>}
        <TextField
          autoFocus
          fullWidth
          multiline
          minRows={4}
          margin='dense'
          label={action.fieldLabel ?? action.label}
          helperText={action.description}
          value={draft ?? ''}
          disabled={draft === undefined || saving}
          onChange={event => {
            setDraft(event.target.value);
          }}
        />
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={saving}>{t('Cancel', { ns: 'translation' })}</Button>
        <Button onClick={() => void save()} disabled={draft === undefined || saving}>{t('Save', { ns: 'translation' })}</Button>
      </DialogActions>
    </Dialog>
  );
}
