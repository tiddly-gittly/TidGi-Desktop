import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import { type AutocompleteProps, Box, createFilterOptions, IconButton, InputBase } from '@mui/material';
import { keyframes } from '@mui/material/styles';
import React, { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { arcGeometry, type PickerGeometry } from './geometry';
import { useWheelInput, wrapIndex } from './useWheelInput';

const scan = keyframes`
  0% { stroke-dashoffset: 6; opacity: 0; }
  15%, 74% { opacity: .92; }
  90%, 100% { stroke-dashoffset: -100; opacity: 0; }
`;

export type WheelOptions<Option> =
  & Pick<
    AutocompleteProps<Option, false, boolean, false>,
    'disabled' | 'disableClearable' | 'filterOptions' | 'getOptionDisabled' | 'loading' | 'options' | 'title'
  >
  & {
    testId: string;
    inputTestId?: string;
    icon: React.ReactNode;
    label: string;
    error?: boolean;
    value: Option | null;
    getOptionKey: (option: Option) => string;
    getOptionLabel: (option: Option) => string;
    describeOption?: (option: Option) => string;
    onChoose: (option: Option | null) => void;
    onOpen?: () => void;
  };

export function SelectorWheel<Option>({
  layout,
  column,
  testId,
  inputTestId,
  icon,
  label,
  value,
  options,
  disabled,
  disableClearable,
  loading,
  error,
  filterOptions,
  getOptionKey,
  getOptionLabel,
  describeOption = getOptionLabel,
  getOptionDisabled,
  onOpen,
  onChoose,
}: WheelOptions<Option> & { layout: PickerGeometry; column: number }) {
  const { t } = useTranslation('agent');
  const id = useId();
  const [query, setQuery] = useState('');
  const { pitch, width, height } = layout;
  const arc = arcGeometry(layout, column);
  const selectedKey = value == null ? undefined : getOptionKey(value);
  const { choices, keys } = useMemo(() => {
    const filter = filterOptions ?? createFilterOptions<Option>();
    const matches = query ? filter([...options], { inputValue: query, getOptionLabel }) : options;
    const choices = matches.filter(option => !getOptionDisabled?.(option) || (!query && getOptionKey(option) === selectedKey));
    return { choices, keys: choices.map(getOptionKey) };
  }, [filterOptions, getOptionDisabled, getOptionKey, getOptionLabel, options, query, selectedKey]);
  const selected = selectedKey === undefined ? -1 : keys.indexOf(selectedKey);
  const { active, fraction, onKeyDown, handlers, choose, cancel } = useWheelInput({
    keys,
    selected,
    disabled,
    stepHeight: arc.stride * arc.radius,
    searching: !!query,
    clearSearch: () => {
      setQuery('');
    },
    commit: key => {
      const choice = choices[keys.indexOf(key)];
      if (choice === undefined || getOptionDisabled?.(choice)) return;
      setQuery('');
      if (key !== selectedKey) onChoose(choice);
    },
  });
  const position = arc.point(0);
  const highlighted = active >= 0 && choices.length ? `${id}-${active}` : undefined;

  useEffect(() => {
    onOpen?.();
  }, [onOpen]);

  const message = loading ? t('translation:Loading') : choices.length ? label : t('Agent.Attachment.NoOptions');
  const visible = Math.min(arc.slots * 2 + 1, choices.length + (active < 0 ? 1 : 0));
  return (
    <>
      <InputBase
        data-testid={testId}
        disabled={disabled}
        value={query}
        placeholder={label}
        onChange={event => {
          cancel();
          setQuery(event.target.value);
        }}
        onKeyDown={onKeyDown}
        startAdornment={pitch >= 112 ? icon : null}
        endAdornment={(query || (!disableClearable && value != null)) && (
          <IconButton
            aria-label={t('translation:KeyboardShortcut.Clear')}
            size='small'
            disabled={disabled}
            sx={{ p: 0.25 }}
            onClick={() => {
              cancel();
              if (query) setQuery('');
              else onChoose(null);
            }}
          >
            <CloseRoundedIcon />
          </IconButton>
        )}
        slotProps={{
          input: {
            'aria-label': label,
            'aria-expanded': true,
            'aria-controls': id,
            'aria-activedescendant': highlighted,
            'aria-autocomplete': 'list',
            role: 'combobox',
            'data-testid': inputTestId,
          } as React.InputHTMLAttributes<HTMLInputElement>,
        }}
        sx={{
          position: 'absolute',
          top: -45,
          left: position.x - arc.halfWidth,
          width: arc.halfWidth * 2,
          borderRadius: 1.5,
          bgcolor: 'action.hover',
          pl: pitch < 60 ? 0.25 : pitch < 88 ? 0.5 : 0.75,
          gap: pitch < 88 ? 0 : 0.5,
          fontSize: pitch < 60 ? '0.6875rem' : pitch < 88 ? '0.75rem' : '0.8125rem',
          '& input': { minWidth: 0, textOverflow: 'ellipsis' },
          '&:not(:focus-within):not(:hover) .MuiIconButton-root': { display: pitch < 68 && !query ? 'none' : undefined },
          '&.Mui-focused': { outline: '1.5px solid var(--ring-color)' },
          '& .MuiSvgIcon-root': { color: 'var(--ring-color)', fontSize: 16 },
          '& input::placeholder': { opacity: 1, color: 'text.secondary' },
        }}
      />
      <Box
        role='listbox'
        tabIndex={disabled ? -1 : 0}
        aria-label={label}
        aria-disabled={disabled}
        aria-activedescendant={highlighted}
        data-testid={`${testId}-wheel`}
        id={id}
        {...handlers}
        sx={{
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          outline: 0,
          color: 'var(--ring-color)',
          opacity: disabled ? 0.55 : 1,
          '&:focus-visible .track': { strokeWidth: 3 },
          '@media (prefers-reduced-motion: no-preference)': {
            '& .sweep': { animation: `${scan} 5.6s ease-in-out ${-column * 1.2}s infinite` },
          },
          '& [data-stop], & .hit-area': {
            pointerEvents: disabled ? 'none' : 'auto',
            cursor: fraction !== undefined ? 'grabbing' : 'grab',
            touchAction: 'none',
            userSelect: 'none',
          },
        }}
      >
        <svg width={width} height={height} aria-hidden fill='none' stroke='currentColor' style={{ display: 'block' }}>
          <path className='track' d={arc.path} strokeOpacity='0.42' strokeWidth='1.2' />
          <path d={arc.path} strokeOpacity='0.26' strokeWidth='7' strokeDasharray='0.8 3.2' />
          <path d={arc.path} strokeOpacity='0.48' strokeWidth='13' strokeDasharray='1 19' />
          <path className='sweep' d={arc.path} opacity='0' pathLength='100' strokeWidth='2.5' strokeDasharray='5 101' strokeLinecap='round' />
          <path className='hit-area' d={arc.hitArea} fill='transparent' stroke='none' />
        </svg>
        {Array.from({ length: Math.max(1, visible) }, (_, slot) => {
          const offset = slot > visible / 2 ? slot - visible : slot;
          const index = active < 0 ? slot - 1 : wrapIndex(active + offset, choices.length);
          const option = choices[index];
          const focused = slot === 0;
          if (Math.abs(offset - (fraction ?? 0)) > arc.slots) return null;
          const angle = (offset - (fraction ?? 0)) * arc.stride;
          const { x, y } = arc.point(angle);
          const distance = Math.min(1, Math.abs(angle / layout.angle));
          return (
            <Box
              key={keys[index] ?? 'empty'}
              id={`${id}-${index}`}
              role={option === undefined ? 'status' : 'option'}
              aria-selected={option === undefined ? undefined : index === selected}
              aria-disabled={option === undefined || getOptionDisabled?.(option)}
              aria-posinset={option === undefined ? undefined : index + 1}
              aria-setsize={option === undefined ? undefined : keys.length}
              data-stop={index}
              title={option === undefined ? message : describeOption(option)}
              onClick={event => {
                if (event.detail === 0) choose(keys[index]);
              }}
              style={{
                transform: `translate(${x}px, ${y}px) translate(-50%, -50%) scale(${1 - 0.18 * distance})`,
              }}
              sx={{
                position: 'absolute',
                top: 0,
                left: 0,
                zIndex: focused ? 2 : 1,
                maxWidth: pitch - 6,
                minWidth: Math.min(62, pitch - 16),
                width: 'max-content',
                boxSizing: 'border-box',
                px: pitch < 96 ? 0.5 : 1,
                py: 0.625,
                fontSize: pitch < 96 ? '0.75rem' : '0.875rem',
                lineHeight: 1.3,
                fontWeight: focused ? 600 : 400,
                textAlign: 'center',
                color: error && focused ? 'error.main' : 'text.primary',
                background: 'var(--ring-surface)',
                border: '1px solid',
                borderColor: focused ? 'var(--ring-color)' : 'transparent',
                borderRadius: 2,
                boxShadow: focused ? '0 2px 12px color-mix(in srgb, var(--ring-color) 15%, transparent)' : undefined,
                '&:hover': { borderColor: 'var(--ring-color)' },
                '@media (prefers-reduced-motion: no-preference)': {
                  transition: !query && fraction === undefined ? 'transform 180ms ease-out' : 'none',
                },
              }}
            >
              <Box
                component='span'
                style={{ opacity: 1 - 0.38 * distance }}
                sx={{ display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflowWrap: 'anywhere', overflow: 'hidden' }}
              >
                {option === undefined ? message : getOptionLabel(option)}
              </Box>
            </Box>
          );
        })}
      </Box>
    </>
  );
}
