import { CHAT_WIKI_REFRESH_INTERVAL_MS } from '@/constants/agent';
import AccountTreeOutlinedIcon from '@mui/icons-material/AccountTreeOutlined';
import Alert from '@mui/material/Alert';
import type { WorkflowChoice } from '@services/agentDefinition/interface';
import { defaultWorkflowId } from '@services/agentInstance/workflowSettings';
import { isEqual } from 'lodash';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { auditTime, catchError, distinctUntilChanged, EMPTY, filter, from, merge, of, startWith, switchMap } from 'rxjs';
import { workflowDisplayName } from '../workflowLabels';
import { ComposerSelector } from './ComposerSelector';

/** Multiple personas can share a script. Keep the active binding and its original IPC key. */
function distinctWorkflows(choices: WorkflowChoice[], definitionId: string) {
  const byScript = new Map<string, WorkflowChoice>();
  for (const choice of choices) {
    const key = choice.builtinId ?? choice.key;
    const previous = byScript.get(key);
    if (!previous || choice.current || (!previous.current && choice.definitionId === definitionId)) {
      byScript.set(key, choice);
    }
  }
  return [...byScript.values()];
}

/** A remote host cannot inherit a local executable approval. Keep the notice outside the selector ring. */
export function SuspendedWikiWorkflowNotice({ conversationId, definitionId }: { conversationId: string; definitionId: string }) {
  const { t } = useTranslation('agent');
  const [suspended, setSuspended] = useState(false);
  useEffect(() => {
    const subscription = window.observables.agentDefinition.workflowChanged$.pipe(
      startWith(definitionId),
      switchMap(() => from(window.service.agentDefinition.hasLocalWikiWorkflow(conversationId, definitionId)).pipe(catchError(() => of(false)))),
    ).subscribe(setSuspended);
    return () => {
      subscription.unsubscribe();
    };
  }, [conversationId, definitionId]);
  return suspended ? <Alert severity='info' data-testid='wiki-workflow-suspended'>{t('Workflow.RemoteSuspended')}</Alert> : null;
}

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
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    setCatalog(undefined);
    if (!definitionId) return;
    const wikiChanges = workspaceId && window.observables.wiki
      ? window.observables.wiki.getWikiChangeObserver$(workspaceId).pipe(
        filter(changes => Object.values(changes).some(change => change.composerChanged)),
        auditTime(CHAT_WIKI_REFRESH_INTERVAL_MS),
        catchError(() => EMPTY),
      )
      : EMPTY;
    const subscription = merge(window.observables.agentDefinition.workflowChanged$, wikiChanges).pipe(
      startWith(definitionId),
      switchMap(() =>
        from(window.service.agentDefinition.getWorkflowChoices(conversationId, definitionId)).pipe(
          catchError((error: unknown) => {
            void window.service.native.log('warn', 'Failed to list conversation workflows', { error });
            return of<WorkflowChoice[]>([]);
          }),
        )
      ),
      // Unrelated Wiki edits must not reset an in-progress search.
      distinctUntilChanged<WorkflowChoice[]>(isEqual),
    ).subscribe(options => {
      setCatalog({ scope, options: distinctWorkflows(options, definitionId) });
    });
    return () => {
      subscription.unsubscribe();
    };
  }, [conversationId, definitionId, scope, workspaceId, revision]);

  const options = catalog?.scope === scope ? catalog.options : [];
  const current = options.find(choice => choice.current) ?? options.find(choice => choice.definitionId === definitionId);
  // Omit the entire stage, including its wheel column, when there is no choice.
  if (!definitionId || !current || options.length < 2) return null;
  return (
    <ComposerSelector<WorkflowChoice>
      key='workflow'
      icon={<AccountTreeOutlinedIcon />}
      label={t('Workflow.Label')}
      title={failed ? t('Workflow.SwitchFailed') : current.unavailable ? t('Workflow.Unavailable') : t('Workflow.Help')}
      testId='conversation-workflow-select'
      options={options}
      value={current}
      getOptionKey={choice => choice.key}
      getOptionDisabled={choice => !!choice.unavailable}
      getOptionLabel={choice => {
        if (choice.unavailable && !choice.wiki) return choice.key === 'out-of-scope' ? t('Workflow.OutOfScope') : t('Workflow.Unavailable');
        const name = choice.scriptName && workflowDisplayName(choice.scriptName);
        if (choice.wiki) {
          const label = [name, choice.wiki.version, choice.wiki.workspaceName].filter(Boolean).join(' · ');
          return choice.unavailable ? `${label} · ${t('Workflow.Unavailable')}` : `${label} · ${t('Workflow.LocalOnly')}`;
        }
        return choice.builtinId === defaultWorkflowId ? t('Workflow.Default') : name || choice.assistant;
      }}
      disableClearable
      disabled={disabled || saving}
      error={failed || current.unavailable}
      onChoose={choice => {
        if (!choice || choice.unavailable || choice.key === current.key || pending.current || disabled) return;
        pending.current = true;
        setSaving(true);
        setFailed(false);
        const select = async () => {
          const request = {
            conversationId,
            tabId,
            workspaceId: workspaceId ?? '',
            expectedDefinitionId: definitionId,
            currentKey: current.key,
            targetKey: choice.key,
          };
          if (choice.wiki || (choice.restoreBase && current.wiki)) {
            await window.service.agentDefinition.selectWikiWorkflow(request);
          } else if (current.key === 'out-of-scope') {
            // Recovery for an old, workspace-bound identity that cannot run here.
            await window.service.agentBrowser.switchChatAssistant({
              tabId,
              expectedConversationId: conversationId,
              expectedDefinitionId: definitionId,
              definitionId: choice.definitionId,
              workflow: { scope, currentKey: current.key, targetKey: choice.key },
            });
          } else {
            await window.service.agentDefinition.selectWorkflow({ ...request, workspaceName, targetDefinitionId: choice.definitionId });
          }
        };
        void select().catch((error: unknown) => {
          setFailed(true);
          setRevision(value => value + 1);
          void window.service.native.log('error', 'Failed to switch conversation workflow', { error });
        }).finally(() => {
          pending.current = false;
          setSaving(false);
        });
      }}
    />
  );
}
