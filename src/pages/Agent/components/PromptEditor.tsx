import { PromptConfigForm, type PromptConfigFormProps, PromptTreeEditor } from '@memeloop/react-ui/agent/prompts';
import { Box, Checkbox, FormControlLabel, FormGroup, Typography } from '@mui/material';
import { arePromptConfigsEquivalent } from '@services/agentDefinition/promptConfigComparison';
import type { DesktopAgentConfig, DesktopToolCatalog } from '@services/agentInstance/interface';
import type { AgentDefinition } from 'memeloop';
import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { visiblePromptTrees } from '../personaConfig';
import { promptFormSchema, promptToolGroups, togglePromptTool } from '../promptEditorConfig';
import { getPromptEditorLabels } from '../promptEditorLabels';

interface EditorProps extends Pick<PromptConfigFormProps, 'schema' | 'disabled' | 'formFieldsToScrollTo' | 'onFieldReveal'> {
  config: DesktopAgentConfig;
  definition?: AgentDefinition;
  toolCatalog?: DesktopToolCatalog | null;
  onChange: (config: DesktopAgentConfig) => void;
}

function PromptTools({ config, definition, toolCatalog, disabled, onChange, formFieldsToScrollTo, onFieldReveal }: EditorProps) {
  const { t } = useTranslation('agent');
  const names = t('Prompt.ToolNames', { returnObjects: true });
  const toolName = (id: string) => {
    if (typeof names !== 'object' || !names || !Object.hasOwn(names, id)) return id;
    const label = (names as Record<string, unknown>)[id];
    return typeof label === 'string' ? label : id;
  };
  const groups = promptToolGroups(config, definition, toolCatalog);
  const focusedId = formFieldsToScrollTo?.[0] === 'toolPolicy' && formFieldsToScrollTo[1] === 'options' ? formFieldsToScrollTo[2] : undefined;
  const selectedInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectedInput.current && formFieldsToScrollTo) {
      selectedInput.current.focus();
      onFieldReveal?.(formFieldsToScrollTo);
    }
  }, [focusedId, formFieldsToScrollTo, onFieldReveal, toolCatalog]);
  if (toolCatalog === null) return null;
  if (toolCatalog?.remote && !groups.length) {
    return <Typography variant='body2' color='text.secondary' sx={{ mb: 2 }}>{t('Prompt.ToolGroupsUnavailable')}</Typography>;
  }
  if (!groups.length) return null;
  return (
    <Box sx={{ mb: 2 }}>
      <Typography variant='subtitle2'>{t('Prompt.ToolGroups')}</Typography>
      <Typography variant='body2' color='text.secondary'>{t('Prompt.ToolGroupsHelp')}</Typography>
      <FormGroup
        aria-label={t('Prompt.ToolGroups')}
        sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 180px), 1fr))', mt: 0.5 }}
      >
        {groups.map(({ id, calls, locked, checked, partial, enableOnClick }) => (
          <FormControlLabel
            key={id}
            label={toolName(id)}
            title={id}
            sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
            control={
              <Checkbox
                size='small'
                value={id}
                disableRipple
                disabled={disabled || locked}
                checked={checked}
                indeterminate={partial}
                slotProps={{ input: { ref: id === focusedId ? selectedInput : undefined, 'aria-checked': partial ? 'mixed' : undefined } }}
                onChange={() => {
                  onChange(togglePromptTool(config, id, enableOnClick, calls));
                }}
              />
            }
          />
        ))}
      </FormGroup>
    </Box>
  );
}

const nodeWidgets = { text: { 'ui:widget': 'textarea' } };
const promptWidgets = { prompts: { items: { ...nodeWidgets, children: { items: nodeWidgets } } } };

export function PromptEditor({ config, schema, onChange, ...props }: EditorProps) {
  const { t } = useTranslation('agent');
  const formSchema = useMemo(() => promptFormSchema(schema ?? {}, t('Prompt.Prompt')), [schema, t]);
  const { prompts, promptTrees } = visiblePromptTrees(config, props.definition);
  const labels = getPromptEditorLabels(t);
  const data = useMemo(() => ({ prompts: prompts ?? [] }), [prompts]);
  const changeMain = (next: typeof data.prompts) => {
    if (arePromptConfigsEquivalent({ prompts: next }, data)) return;
    onChange({ ...config, contributions: { ...config.contributions, prompts: next } });
  };
  const source = { formFieldsToScrollTo: props.formFieldsToScrollTo, onFieldReveal: props.onFieldReveal, disabled: props.disabled };
  return (
    <>
      <PromptTools {...props} config={config} onChange={onChange} />
      {formSchema.properties
        ? (
          <PromptConfigForm
            {...source}
            schema={formSchema}
            uiSchema={promptWidgets}
            formData={data}
            onChange={value => {
              if (value.prompts) changeMain(value.prompts);
            }}
            validationErrorMessage={t('Prompt.ValidationErrors')}
            promptEditorLabels={labels}
          />
        )
        : (
          <PromptTreeEditor
            {...source}
            contributions={data}
            labels={labels.tree}
            onChange={value => {
              if (value.prompts) changeMain(value.prompts);
            }}
          />
        )}
      {Object.entries(promptTrees ?? {}).map(([slot, nodes]) => (
        <Box key={slot} sx={{ mt: 2 }} data-prompt-slot={slot}>
          <PromptTreeEditor
            {...source}
            contributions={{ promptTrees: { [slot]: nodes } }}
            slot={slot}
            labels={{ ...labels.tree, prompts: t('PromptConfig.Slot', { slot }) }}
            onChange={value => {
              const next = value.promptTrees?.[slot];
              if (!next || arePromptConfigsEquivalent({ prompts: nodes }, { prompts: next })) return;
              onChange({
                ...config,
                contributions: { ...config.contributions, promptTrees: { ...config.contributions?.promptTrees, [slot]: next } },
              });
            }}
          />
        </Box>
      ))}
    </>
  );
}
