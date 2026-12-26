import { type AgentChatErrorPresentation, type ComposerAction, getGoalPanelLabels, GoalDialog } from '@memeloop/react-ui/agent';
import FlagOutlinedIcon from '@mui/icons-material/FlagOutlined';
import TextFieldsIcon from '@mui/icons-material/TextFields';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, TextField } from '@mui/material';
import type { DesktopConversationWorkflow } from '@services/agentInstance/workflowSettings';
import type { ConversationMessageListProjection, GoalClient, WorkflowComposerAction } from 'memeloop';
import { createAgentDeviceRpcClient } from 'memeloop/device-network';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { catchError, filter, from, of, startWith, switchMap } from 'rxjs';
import { createSecureBrowserUuid } from '../createSecureBrowserUuid';
import { handleDesktopAgentErrorAction } from '../openAgentRunErrorSettings';

const goalClient: GoalClient = {
  get: conversationId => window.service.agentInstance.getGoal(conversationId),
  start: input => window.service.agentInstance.startGoal(input),
  pause: input => window.service.agentInstance.pauseGoal(input),
  resume: input => window.service.agentInstance.resumeGoal(input),
  complete: input => window.service.agentInstance.completeGoal(input),
};

type ResolveErrorPresentation = (error: Error | ConversationMessageListProjection) => AgentChatErrorPresentation | null;

type ActionCopy = Partial<Pick<WorkflowComposerAction, 'label' | 'description' | 'fieldLabel'>>;
type LocalizableAction = WorkflowComposerAction & { translations?: Readonly<Record<string, ActionCopy>> };

async function loadWorkflow(conversationId: string, peerId?: string): Promise<DesktopConversationWorkflow> {
  if (!peerId) return window.service.agentInstance.getConversationWorkflowCapabilities(conversationId);
  const remote = await createAgentDeviceRpcClient({
    peerId,
    createRequestId: createSecureBrowserUuid,
    sendRpc: (target, method, parameters, options) => window.service.deviceNetwork.sendRpc(target, method, parameters, options),
  }).getConversationWorkflowCapabilities({ conversationId });
  return remote ?? {};
}

export function useDesktopWorkflowActions(
  conversationId: string,
  definitionId: string,
  resolveErrorPresentation: ResolveErrorPresentation,
  peerId?: string,
  workspace?: { id: string; name: string },
) {
  const { i18n } = useTranslation('agent');
  const [workflow, setWorkflow] = useState<DesktopConversationWorkflow>({});
  const labels = getGoalPanelLabels(i18n.language);
  const declarations = (workflow.composerActions ?? []).map((action: LocalizableAction) => {
    const copy = i18n.languages?.map(locale => action.translations?.[locale]).find(Boolean);
    const goal = action.handler === 'goal';
    return {
      ...action,
      label: goal && !action.translations ? labels.title : action.label,
      description: action.description ?? (goal ? labels.description : undefined),
      ...copy,
    };
  });
  const [selection, setSelection] = useState<string>();
  const selected = declarations.find(action => action.id === selection);
  const close = () => {
    setSelection(undefined);
  };

  useEffect(() => {
    setWorkflow({});
    const subscription = window.observables.agentDefinition.workflowChanged$.pipe(
      filter(id => id === definitionId),
      startWith(definitionId),
      switchMap(() =>
        from(loadWorkflow(conversationId, peerId)).pipe(
          catchError((error: unknown) => {
            void window.service.native.log('warn', 'Failed to load workflow actions', { conversationId, error });
            return of<DesktopConversationWorkflow>({});
          }),
        )
      ),
    ).subscribe(capabilities => {
      setWorkflow(capabilities);
      setSelection(undefined);
    });
    return () => {
      subscription.unsubscribe();
    };
  }, [conversationId, definitionId, peerId, workspace?.id, workspace?.name]);

  const actions: ComposerAction[] = declarations.map(action => ({
    id: `workflow-action-${action.id}`,
    label: action.label,
    description: action.description,
    icon: action.handler === 'goal' ? <FlagOutlinedIcon fontSize='small' /> : <TextFieldsIcon fontSize='small' />,
    run: () => {
      setSelection(action.id);
    },
  }));
  return {
    workflow,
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

async function loadWorkflowInputs(conversationId: string, definitionId: string) {
  const conversation = await window.service.agentInstance.getAgentMetadata(conversationId);
  if (conversation?.agentDefId !== definitionId) throw new Error('Conversation persona changed');
  return conversation.workflowInputs;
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
    const subscription = from((async () => {
      const inputs = await loadWorkflowInputs(conversationId, definitionId);
      return inputs?.[action.id] ?? (await window.service.agentDefinition.getAgentDef(definitionId, conversationId))?.workflowInputs?.[action.id] ?? '';
    })()).subscribe({
      next: value => {
        setDraft(value);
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
      const inputs = await loadWorkflowInputs(conversationId, definitionId);
      await window.service.agentInstance.updateAgent(conversationId, {
        workflowInputs: { ...inputs, [action.id]: draft },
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
