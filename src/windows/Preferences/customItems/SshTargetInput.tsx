import { Autocomplete, createFilterOptions, TextField } from '@mui/material';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

const filterTargets = createFilterOptions<string>();

/** SSH pairing and local wake-up share the same editable host list. */
export function SshTargetInput({ value, onChange, disabled, label, offLabel, helperText }: {
  value: string;
  onChange: (target: string) => void;
  disabled?: boolean;
  label: string;
  offLabel?: string;
  helperText?: string;
}) {
  const { t } = useTranslation();
  const [targets, setTargets] = useState<string[]>([]);
  const [failed, setFailed] = useState(false);
  return (
    <Autocomplete
      freeSolo
      disabled={disabled}
      fullWidth
      size='small'
      options={targets}
      forcePopupIcon={offLabel ? true : 'auto'}
      getOptionKey={option => option}
      getOptionLabel={option => option || offLabel || ''}
      filterOptions={(options, state) => {
        const matches = filterTargets(options, state);
        return offLabel ? ['', ...matches] : matches;
      }}
      value={value || null}
      inputValue={value}
      onInputChange={(_, input, reason) => {
        if (reason === 'input') onChange(input);
      }}
      onChange={(_, option) => {
        onChange(option ?? '');
      }}
      onOpen={() => {
        void window.service.deviceNetwork.listSshTargets().then(options => {
          setTargets(options);
          setFailed(false);
        }).catch(() => {
          setTargets([]);
          setFailed(true);
        });
      }}
      renderInput={parameters => (
        <TextField
          {...parameters}
          label={label}
          placeholder={offLabel ?? 'user@host'}
          helperText={failed ? t('DeviceNetwork.SshTargetsError') : helperText}
        />
      )}
    />
  );
}
