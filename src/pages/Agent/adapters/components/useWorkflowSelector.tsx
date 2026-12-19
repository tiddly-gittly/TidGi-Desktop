import AccountTreeOutlinedIcon from '@mui/icons-material/AccountTreeOutlined';
import type { WorkflowChoice } from '@services/agentDefinition/interface';
import { defaultWorkflowId } from '@services/agentInstance/workflowSettings';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { catchError, from, of, startWith, switchMap } from 'rxjs';
import { ComposerSelector } from './ComposerSelector';

export function useWorkflowSelector(input: {
  tabId: string;
  conversationId: string;
  definitionId?: string;
  workspaceId?: string;
  workspaceName?: string;
  disabled: boolean;
}) {
  const { t } = useTranslation('agent');
  const { tabId, conversationId, definitionId, workspaceId, workspaceName, disabled } = input;
  const scope = useMemo(() => ({ workspaceId, workspaceName }), [workspaceId, workspaceName]);
  const [catalog, setCatalog] = useState<{ scope: typeof scope; options: WorkflowChoice[] }>();
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setCatalog(undefined);
    setFailed(false);
    if (!definitionId) return;
    const subscription = window.observables.agentDefinition.workflowChanged$.pipe(
      startWith(definitionId),
      switchMap(() =>
        from(window.service.agentDefinition.getWorkflowChoices(conversationId, definitionId)).pipe(
          catchError((error: unknown) => {
            void window.service.native.log('warn', 'Failed to list conversation workflows', { error });
            return of<WorkflowChoice[]>([]);
          }),
        )
      ),
    ).subscribe(options => {
      setCatalog({ scope, options });
    });
    return () => {
      subscription.unsubscribe();
    };
  }, [conversationId, definitionId, scope]);

  const options = catalog?.scope === scope ? catalog.options : [];
  const current = options.find(choice => choice.definitionId === definitionId);
  // Omit the entire stage, including its wheel column, when there is no choice.
  if (!current || options.length < 2) return null;
  return (
    <ComposerSelector<WorkflowChoice>
      key='workflow'
      icon={<AccountTreeOutlinedIcon />}
      label={t('Workflow.Label')}
      title={current.unavailable ? t('Workflow.OutOfScope') : t('Prompt.AssistantSwitchHelp')}
      testId='conversation-workflow-select'
      options={options}
      value={current}
      getOptionKey={choice => choice.key}
      getOptionDisabled={choice => !!choice.unavailable}
      getOptionLabel={choice => {
        if (choice.unavailable) return t('Workflow.OutOfScope');
        const script = choice.builtinId === defaultWorkflowId ? t('Workflow.Default') : choice.scriptName;
        return script ? `${script} · ${choice.assistant}` : choice.assistant;
      }}
      disableClearable
      disabled={disabled || saving}
      error={failed || current.unavailable}
      onChoose={choice => {
        if (!choice || choice.unavailable || choice.key === current.key || pending.current || disabled) return;
        pending.current = true;
        setSaving(true);
        setFailed(false);
        void window.service.agentBrowser.switchChatAssistant({
          tabId,
          expectedConversationId: conversationId,
          expectedDefinitionId: current.definitionId,
          definitionId: choice.definitionId,
          workflow: { scope, currentKey: current.key, targetKey: choice.key },
        }).catch((error: unknown) => {
          setFailed(true);
          void window.service.native.log('error', 'Failed to switch conversation workflow', { error });
        }).finally(() => {
          pending.current = false;
          setSaving(false);
        });
      }}
    />
  );
}
