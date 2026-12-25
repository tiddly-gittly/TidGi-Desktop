import { ListItemText } from '@/components/ListItem';
import { desktopSendModes, workflowDisplayName } from '@/pages/Agent/adapters/workflowLabels';
import { catalogModel } from '@/windows/Preferences/sections/ExternalAPI/useAIConfigManagement';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Autocomplete,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  ListItemButton,
  MenuItem,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import { defaultWorkflowId, defaultWorkflowSendMode, type DesktopWorkflow, writableKnowledgeWorkspace } from '@services/agentInstance/workflowSettings';
import type { IPreferences } from '@services/preferences/interface';
import type { IWorkspace } from '@services/workspaces/interface';
import type { WorkflowSetting, WorkflowSettings } from 'memeloop';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

async function loadWorkflows() {
  const [workflows, values, workspaces, models, accounts] = await Promise.all([
    window.service.agentInstance.listAgentWorkflows(),
    window.service.preference.get('agentWorkflowSettings'),
    window.service.workspace.getWorkspacesAsList().catch((): IWorkspace[] => []),
    window.service.externalAPI.getAIConfig().catch(() => undefined),
    window.service.externalAPI.getProviderAccounts().catch(() => []),
  ]);
  const writable = workspaces.filter(writableKnowledgeWorkspace);
  const smallModel = models?.free ?? models?.default;
  const account = accounts.find(item => item.providerId === smallModel?.providerId);
  const modelName = catalogModel(account, smallModel?.modelId)?.name;
  const groups = workflows.flatMap(workflow => {
    const fields = Object.entries(workflow.settings ?? {}).filter(([id, setting]) =>
      id !== 'defaultSendMode' && id !== 'knowledgeWorkspaceId' &&
      (setting.type !== 'select' || setting.options?.length) &&
      (!setting.requires || (setting.requires === 'knowledge.readWrite' && workflow.knowledgeAvailable &&
        (writable.length > 0 || values[workflow.workflowId]?.noteHandoff === true)))
    );
    return fields.length || (workflow.sendModes?.length ?? 0) > 1 ? [{ ...workflow, fields }] : [];
  });
  return { groups, values, workspaces: writable, smallModel, usesDefaultModel: !models?.free, modelName };
}

export function AgentWorkflowPreferences() {
  const { t } = useTranslation('agent');
  const [open, setOpen] = useState(false);
  return (
    <>
      <ListItemButton
        data-testid='agent-workflow-preferences'
        onClick={() => {
          setOpen(true);
        }}
      >
        <ListItemText primary={t('Workflow.Title')} secondary={t('Workflow.Description')} />
        <ChevronRightIcon color='action' />
      </ListItemButton>
      {open && (
        <WorkflowDialog
          close={() => {
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

function WorkflowDialog({ close }: { close: () => void }) {
  const { t } = useTranslation(['agent', 'translation']);
  const [data, setData] = useState<Awaited<ReturnType<typeof loadWorkflows>>>();
  const [values, setValues] = useState<IPreferences['agentWorkflowSettings']>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    void loadWorkflows().then(result => {
      if (!active) return;
      setData(result);
      setValues(result.values);
    }).catch(() => {
      if (active) setError(true);
    });
    return () => {
      active = false;
    };
  }, []);
  async function save() {
    setSaving(true);
    try {
      await window.service.preference.set('agentWorkflowSettings', values);
      close();
    } catch {
      setError(true);
      setSaving(false);
    }
  }
  return (
    <Dialog open onClose={saving ? undefined : close} fullWidth maxWidth='sm'>
      <DialogTitle>{t('Workflow.Title')}</DialogTitle>
      <form
        onSubmit={event => {
          event.preventDefault();
          void save();
        }}
      >
        <DialogContent dividers>
          {error && <Alert severity='error'>{t('Chat.OperationError')}</Alert>}
          {!data && !error && <CircularProgress size={24} />}
          {data?.groups.length === 0 && <Typography>{t('Agent.Attachment.NoOptions')}</Typography>}
          {data?.groups.map(workflow => (
            <WorkflowFields
              key={workflow.workflowId}
              data={data}
              workflow={workflow}
              values={values[workflow.workflowId] ?? {}}
              change={changes => {
                setValues(previous => ({
                  ...previous,
                  [workflow.workflowId]: { ...previous[workflow.workflowId], ...changes },
                }));
              }}
            />
          ))}
        </DialogContent>
        <DialogActions>
          <Button disabled={saving} onClick={close}>{t('Cancel', { ns: 'translation' })}</Button>
          <Button type='submit' disabled={!data?.groups.length || saving}>{t('Save', { ns: 'translation' })}</Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}

function WorkflowFields({ data, workflow, values, change }: {
  data: Awaited<ReturnType<typeof loadWorkflows>>;
  workflow: DesktopWorkflow & { fields: [string, WorkflowSetting][] };
  values: WorkflowSettings;
  change: (changes: WorkflowSettings) => void;
}) {
  const { t } = useTranslation('agent');
  const builtin = workflow.workflowId === defaultWorkflowId;
  const modes = desktopSendModes(workflow.sendModes, workflow.workflowId, t) ?? [];
  const labels: Record<string, string> = {
    threshold: t('Workflow.Threshold'),
    manualModel: t('Workflow.ManualModel'),
    noteHandoff: t('Workflow.NoteHandoff'),
  };
  const { smallModel, modelName, usesDefaultModel, workspaces } = data;
  const modelRole = usesDefaultModel ? t('Workflow.DefaultModelFallback') : t('Workflow.TitleModel');
  const titleModel = smallModel ? [modelRole, modelName].filter(Boolean).join(' · ') : t('Workflow.TitleModelUnavailable');
  const workspace = workspaces.find(item => item.id === values.knowledgeWorkspaceId);
  const assistantNames = [...new Set(workflow.agents)].join(' · ');
  const title = builtin ? t('Workflow.Default') : workflow.agents.includes(workflow.name) ? assistantNames : workflowDisplayName(workflow.name);
  function field(id: string, setting: WorkflowSetting) {
    const value = values[id] ?? setting.default;
    const label = (builtin && labels[id]) || setting.label;
    if (setting.type === 'boolean') {
      const handoff = id === 'noteHandoff' && setting.requires === 'knowledge.readWrite';
      return (
        <Stack key={id} spacing={1}>
          <FormControlLabel
            label={label}
            control={
              <Switch
                checked={value === true}
                onChange={event => {
                  change({ [id]: event.target.checked });
                }}
              />
            }
          />
          {handoff && value === true && (
            <Autocomplete
              options={workspaces}
              autoHighlight
              value={workspace ?? null}
              getOptionKey={item => item.id}
              getOptionLabel={item => {
                const duplicate = workspaces.some(other => other.id !== item.id && other.name === item.name);
                return [item.name, duplicate && item.wikiFolderLocation, item.gitUrl ? t('Workflow.Synced') : t('Workflow.Local')].filter(Boolean).join(' · ');
              }}
              isOptionEqualToValue={(option, value) => option.id === value.id}
              onChange={(_event, option) => {
                change({ knowledgeWorkspaceId: option?.id ?? '' });
              }}
              noOptionsText={t('Agent.Attachment.NoOptions')}
              openText={t('translation:Open')}
              closeText={t('ContextMenu.Close')}
              renderInput={parameters => <TextField {...parameters} required label={t('Workflow.Workspace')} helperText={t('Workflow.WorkspaceHint')} />}
            />
          )}
        </Stack>
      );
    }
    if (setting.type === 'number') {
      const percent = setting.format === 'percent';
      return (
        <TextField
          key={id}
          label={percent ? `${label} (%)` : label}
          type='number'
          required
          defaultValue={typeof value === 'number' ? (percent ? Number((value * 100).toFixed(6)) : value) : ''}
          slotProps={{ htmlInput: { step: 'any', ...(percent && { min: 0.000001, max: 100 }) } }}
          onChange={event => {
            if (event.target.value) change({ [id]: Number(event.target.value) / (percent ? 100 : 1) });
          }}
        />
      );
    }
    const options = setting.options ?? (setting.type === 'model' ? [{ id: 'free', label: titleModel }, { id: 'current', label: t('Workflow.CurrentModel') }] : []);
    return (
      <TextField
        key={id}
        select
        label={label}
        value={options.find(item => item.id === value)?.id ?? ''}
        onChange={event => {
          change({ [id]: event.target.value });
        }}
      >
        {options.map(item => (
          <MenuItem key={item.id} value={item.id}>
            {builtin && id === 'manualModel' ? (item.id === 'free' ? titleModel : t('Workflow.CurrentModel')) : item.label}
          </MenuItem>
        ))}
      </TextField>
    );
  }
  return (
    <Accordion defaultExpanded={builtin}>
      <AccordionSummary expandIcon={<ExpandMoreIcon />}>
        <Stack>
          <Typography>{title}</Typography>
          {title !== assistantNames && <Typography variant='caption'>{assistantNames}</Typography>}
        </Stack>
      </AccordionSummary>
      <AccordionDetails>
        <Stack spacing={2}>
          {modes.length > 1 && (
            <TextField
              select
              data-testid='workflow-default-mode'
              label={t('Workflow.DefaultSendMode')}
              value={defaultWorkflowSendMode(workflow, values)}
              onChange={event => {
                change({ defaultSendMode: event.target.value });
              }}
            >
              {modes.map(mode => <MenuItem key={mode.id} value={mode.id}>{mode.label}</MenuItem>)}
            </TextField>
          )}
          {workflow.fields.map(([id, setting]) => field(id, setting))}
        </Stack>
      </AccordionDetails>
    </Accordion>
  );
}
