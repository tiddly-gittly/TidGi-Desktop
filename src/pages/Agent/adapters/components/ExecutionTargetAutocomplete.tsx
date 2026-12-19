import type { AgentExecutionTarget } from '@memeloop/react-ui/chat';
import DevicesOutlinedIcon from '@mui/icons-material/DevicesOutlined';
import { Box, createFilterOptions, Typography } from '@mui/material';
import type { RemoteAgentExecutionTarget } from 'memeloop';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { ComposerSelector } from './ComposerSelector';

interface Props {
  targets: readonly AgentExecutionTarget[];
  active: RemoteAgentExecutionTarget;
  disabled: boolean;
  onChange: (target: RemoteAgentExecutionTarget) => Promise<void>;
}

function targetKey(target: RemoteAgentExecutionTarget) {
  return target.kind === 'local' ? 'local' : `remote:${target.peerId}`;
}

const filterTargets = createFilterOptions<AgentExecutionTarget>({
  stringify: target => [target.label, target.description, target.value.kind === 'remote' && target.value.peerId].filter(Boolean).join(' '),
});

export function ExecutionTargetAutocomplete({ targets, active, disabled, onChange }: Props) {
  const { t } = useTranslation('agent');
  const selected = targets.find(target => targetKey(target.value) === targetKey(active));
  // Discovery may lose a peer while the coordinator still routes this conversation there.
  const value = selected ?? (active.kind === 'remote' ? { value: active, label: active.peerId, disabled: true } : null);
  return (
    <ComposerSelector<AgentExecutionTarget>
      icon={<DevicesOutlinedIcon />}
      label={t('Chat.ExecutionTarget.Label')}
      testId='conversation-execution-target-select'
      disableClearable
      disabled={disabled}
      options={selected || !value ? targets : [value, ...targets]}
      value={value}
      getOptionKey={target => targetKey(target.value)}
      getOptionLabel={target => target.label}
      getOptionDisabled={target => !!target.disabled}
      filterOptions={filterTargets}
      onChoose={target => {
        if (!target || target.disabled || targetKey(target.value) === targetKey(active)) return;
        void onChange(target.value).catch((error: unknown) => {
          void window.service.native.log('error', 'Failed to select execution target', { error });
        });
      }}
      renderOption={({ key, ...props }, target) => (
        <Box
          component='li'
          key={key}
          {...props}
          title={target.value.kind === 'remote' ? target.value.peerId : target.description}
          sx={{ flexDirection: 'column', alignItems: 'flex-start !important', overflowWrap: 'anywhere' }}
        >
          <Typography variant='body2'>{target.label}</Typography>
          <Typography variant='caption' color='text.secondary'>
            {target.value.kind === 'local' ? t('Chat.ExecutionTarget.RunOnThisDesktop') : target.description}
          </Typography>
        </Box>
      )}
      slotProps={{
        popper: {
          modifiers: [{ name: 'offset', options: { offset: [0, 10] } }],
          sx: { minWidth: 280, maxWidth: 'calc(100vw - 32px)' },
        },
      }}
    />
  );
}
