import { Autocomplete, Box, TextField, Typography } from '@mui/material';
import { isScopedWorkflow } from '@services/agentDefinition/workflowScope';
import type { AgentDefinition } from 'memeloop';
import { getBuiltinLoopProfiles } from 'memeloop/loop-api';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

const builtinAgentDefinitions = getBuiltinLoopProfiles().map((profile): AgentDefinition => ({
  systemPrompt: '',
  tools: [],
  version: '1',
  ...profile,
}));

interface AgentSwitcherProps {
  currentAgentDefId?: string;
  onSwitch: (agentDefinitionId: string) => void;
  disabled?: boolean;
}

/** The same searchable, outlined control used by the chat workspace selector. */
export const AgentSwitcher: React.FC<AgentSwitcherProps> = ({ currentAgentDefId, onSwitch, disabled }) => {
  const { t } = useTranslation('agent');
  const [agentDefs, setAgentDefs] = useState<AgentDefinition[]>(builtinAgentDefinitions);
  useEffect(() => {
    let active = true;
    void window.service.agentDefinition.getAgentDefs().then(definitions => {
      if (active) setAgentDefs(definitions.filter(definition => !isScopedWorkflow(definition) || definition.id === currentAgentDefId));
    }).catch((error: unknown) => {
      void window.service.native.log('warn', 'AgentSwitcher: failed to load persisted agent definitions', { error });
    });
    return () => {
      active = false;
    };
  }, [currentAgentDefId]);
  const currentDefinition = agentDefs.find(definition => definition.id === currentAgentDefId);
  // Keep the actual binding visible even when a remote/custom definition is unavailable locally.
  const value = currentDefinition ?? (currentAgentDefId ? { id: currentAgentDefId, name: currentAgentDefId, description: '' } : null);
  const options = value && !currentDefinition ? [...agentDefs, value] : agentDefs;
  return (
    <Autocomplete
      size='small'
      autoHighlight
      disableClearable
      options={options}
      value={value ?? undefined}
      disabled={disabled}
      getOptionKey={option => option.id}
      getOptionLabel={option => option.name ?? option.id}
      isOptionEqualToValue={(option, selected) => option.id === selected.id}
      onChange={(_event, selected) => {
        if (selected && selected.id !== currentAgentDefId) onSwitch(selected.id);
      }}
      filterOptions={(items, state) => {
        const query = state.inputValue.toLowerCase();
        return items.filter(option => `${option.name ?? ''} ${option.id} ${option.description ?? ''}`.toLowerCase().includes(query));
      }}
      noOptionsText={t('Agent.Attachment.NoOptions')}
      openText={t('translation:Open')}
      closeText={t('ContextMenu.Close')}
      data-testid='prompt-assistant-select'
      sx={{ width: '100%', maxWidth: 420 }}
      renderInput={props => <TextField {...props} label={t('Prompt.Assistant')} helperText={t('Prompt.AssistantSwitchHelp')} />}
      renderOption={({ key, ...props }, option) => (
        <Box component='li' key={key} {...props} data-testid={`agent-switcher-option-${option.id}`}>
          <Typography variant='body2'>{option.name ?? option.id}</Typography>
        </Box>
      )}
    />
  );
};
