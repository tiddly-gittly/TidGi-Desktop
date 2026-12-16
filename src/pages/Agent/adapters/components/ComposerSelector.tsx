import { Autocomplete, type AutocompleteProps, Box, TextField } from '@mui/material';
import React, { useContext } from 'react';
import { useTranslation } from 'react-i18next';
import { RingLayoutContext } from './SelectorRings/SelectorRings';
import { SelectorWheel, type WheelOptions } from './SelectorRings/SelectorWheel';

type ComposerSelectorProps<Option> =
  & WheelOptions<Option>
  & Pick<
    AutocompleteProps<Option, false, boolean, false>,
    'inputValue' | 'onClose' | 'onInputChange' | 'renderOption' | 'slotProps'
  >;

/** The default combobox and the picker share filtering, identity, availability and persistence. */
export function ComposerSelector<Option>(options: ComposerSelectorProps<Option>) {
  const { t } = useTranslation('agent');
  const mode = useContext(RingLayoutContext);
  const { testId, inputTestId, icon, label, error, onChoose, describeOption, ...props } = options;
  const { getOptionKey, getOptionLabel, value } = props;
  if (mode === 'summary') {
    return (
      <Box
        component='span'
        title={props.title ?? (value == null ? label : `${label}: ${(describeOption ?? getOptionLabel)(value)}`)}
        data-testid={`${testId}-value`}
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          minWidth: 0,
          maxWidth: 208,
          px: 1.25,
          fontSize: '0.8125rem',
          color: error ? 'error.main' : value == null ? 'text.secondary' : 'text.primary',
          '& .MuiSvgIcon-root': { color: error ? 'error.main' : 'text.secondary', fontSize: 17 },
          '@container memeloop-chat (max-width: 530px)': { px: 0.5, '& .MuiSvgIcon-root': { display: 'none' } },
        }}
      >
        {icon}
        <Box component='span' sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {value == null ? label : getOptionLabel(value)}
        </Box>
      </Box>
    );
  }
  if (mode) return <SelectorWheel {...options} {...mode} />;
  return (
    <Autocomplete<Option, false, boolean>
      {...props}
      size='small'
      autoHighlight
      isOptionEqualToValue={(a, b) => getOptionKey(a) === getOptionKey(b)}
      onChange={(_event, option) => {
        onChoose(option);
      }}
      noOptionsText={t('Agent.Attachment.NoOptions')}
      loadingText={t('translation:Loading')}
      openText={t('translation:Open')}
      closeText={t('ContextMenu.Close')}
      data-testid={testId}
      sx={{ width: 160 }}
      renderInput={parameters => <TextField {...parameters} error={error} label={label} data-testid={inputTestId} />}
    />
  );
}
