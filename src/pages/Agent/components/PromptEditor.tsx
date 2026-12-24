import { PromptConfigForm, type PromptConfigFormProps } from '@memeloop/react-ui/agent/prompts';
import { Box, Checkbox, FormControlLabel, FormGroup, Typography } from '@mui/material';
import { arePromptConfigsEquivalent } from '@services/agentDefinition/promptConfigComparison';
import type { DesktopToolCatalog } from '@services/agentInstance/interface';
import type { AgentDefinition } from 'memeloop';
import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { type DesktopPromptConfig, disabledPromptTools, editablePrompts, partiallyDisabledGroups, promptFormSchema, promptToolIds, togglePromptTool } from '../promptEditorConfig';
import { getPromptEditorLabels } from '../promptEditorLabels';

interface EditorProps extends Pick<PromptConfigFormProps, 'schema' | 'disabled' | 'formFieldsToScrollTo' | 'onFieldReveal'> {
  config: DesktopPromptConfig;
  definition?: AgentDefinition;
  toolCatalog?: DesktopToolCatalog | null;
  onChange: (config: DesktopPromptConfig) => void;
}

function PromptTools({ config, definition, toolCatalog, disabled, onChange, formFieldsToScrollTo, onFieldReveal }: EditorProps) {
  const { t } = useTranslation('agent');
  const names = t('Prompt.ToolNames', { returnObjects: true });
  const toolName = (id: string) => {
    if (typeof names !== 'object' || !names || !Object.hasOwn(names, id)) return id;
    const label = (names as Record<string, unknown>)[id];
    return typeof label === 'string' ? label : id;
  };
  const ids = toolCatalog?.remote ? toolCatalog.groups : promptToolIds(config, definition, toolCatalog?.groups);
  const unchecked = disabledPromptTools(config);
  const partial = partiallyDisabledGroups(unchecked);
  const selected = formFieldsToScrollTo?.[0] === 'plugins' ? formFieldsToScrollTo[1] : undefined;
  const focusedId = selected && (config.plugins.find(plugin => plugin.id === selected)?.toolId ?? selected);
  const selectedInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectedInput.current && formFieldsToScrollTo) {
      selectedInput.current.focus();
      onFieldReveal?.(formFieldsToScrollTo);
    }
  }, [focusedId, formFieldsToScrollTo, onFieldReveal]);
  if (toolCatalog === null) return null;
  if (toolCatalog?.remote && !ids.length) {
    return <Typography variant='body2' color='text.secondary' sx={{ mb: 2 }}>{t('Prompt.ToolGroupsUnavailable')}</Typography>;
  }
  if (!ids.length) return null;
  return (
    <Box sx={{ mb: 2 }}>
      <Typography variant='subtitle2'>{t('Prompt.ToolGroups')}</Typography>
      <Typography variant='body2' color='text.secondary'>{t('Prompt.ToolGroupsHelp')}</Typography>
      <FormGroup
        aria-label={t('Prompt.ToolGroups')}
        sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 180px), 1fr))', mt: 0.5 }}
      >
        {ids.map(id => (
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
                disabled={disabled}
                checked={!unchecked.has(id) && !partial.has(id)}
                indeterminate={partial.has(id)}
                slotProps={{ input: { ref: id === focusedId ? selectedInput : undefined, 'aria-checked': partial.has(id) ? 'mixed' : undefined } }}
                onChange={(_, checked) => {
                  onChange(togglePromptTool(config, id, checked, definition));
                }}
              />
            }
          />
        ))}
      </FormGroup>
    </Box>
  );
}

const nodeWidgets = { text: { 'ui:widget': 'textarea' }, tags: { 'ui:widget': 'TagsWidget' } };
const promptWidgets = { prompts: { items: { ...nodeWidgets, children: { items: nodeWidgets } } } };

export function PromptEditor({ config, schema, onChange, ...props }: EditorProps) {
  const { t } = useTranslation('agent');
  const formSchema = useMemo(() => promptFormSchema(schema ?? {}, t('Prompt.Prompt')), [schema, t]);
  const data = useMemo(() => ({ prompts: editablePrompts(config.prompts), plugins: [] }), [config.prompts]);
  return (
    <>
      <PromptTools {...props} config={config} onChange={onChange} />
      <PromptConfigForm
        schema={formSchema}
        uiSchema={promptWidgets}
        formData={data}
        disabled={props.disabled}
        onChange={({ prompts }) => {
          if (!prompts || arePromptConfigsEquivalent({ ...data, prompts }, data)) return;
          onChange({ ...config, prompts });
        }}
        formFieldsToScrollTo={props.formFieldsToScrollTo}
        onFieldReveal={props.onFieldReveal}
        noSchemaMessage={t('Prompt.SchemaNotProvided')}
        noSchemaDescription={t('Prompt.SchemaNotProvidedDescription')}
        validationErrorMessage={t('Prompt.ValidationErrors')}
        promptEditorLabels={getPromptEditorLabels(t)}
      />
    </>
  );
}
