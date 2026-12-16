import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ExpandLessRoundedIcon from '@mui/icons-material/ExpandLessRounded';
import { Box, ButtonBase, IconButton, Popover } from '@mui/material';
import React, { Children, createContext, type ReactNode, useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataStream } from './DataStream';
import { type PickerGeometry, pickerGeometry } from './geometry';

export const RingLayoutContext = createContext<'summary' | { layout: PickerGeometry; column: number } | null>(null);

function ringColor(position: number): string {
  const endpoint = position < 0.5 ? 'var(--spring)' : 'var(--jet)';
  return `color-mix(in oklab, var(--channel), ${endpoint} ${Math.abs(2 * position - 1) * 100}%)`;
}

function PickerPanel({ stages, onClose }: { stages: ReactNode[]; onClose: () => void }) {
  const { t } = useTranslation('agent');
  const measure = () => pickerGeometry(stages.length, window.innerWidth, window.innerHeight);
  const [layout, setLayout] = useState(measure);
  useEffect(() => {
    const resize = () => {
      setLayout(pickerGeometry(stages.length, window.innerWidth, window.innerHeight));
    };
    resize();
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
    };
  }, [stages.length]);
  return (
    <Box
      data-testid='agent-selector-rings'
      sx={theme => ({
        position: 'relative',
        width: layout.width,
        pt: '56px',
        '--spring': theme.palette.mode === 'dark' ? '#4edccd' : '#00897f',
        '--channel': theme.palette.mode === 'dark' ? '#83bdff' : theme.palette.primary.main,
        '--jet': theme.palette.mode === 'dark' ? '#b6a1ff' : '#6852c5',
        '--ring-surface': theme.palette.background.paper,
      })}
    >
      <IconButton
        size='small'
        data-testid='agent-selector-done'
        aria-label={t('ContextMenu.Close')}
        sx={{ position: 'absolute', right: 1, top: 13 }}
        onClick={onClose}
      >
        <CloseRoundedIcon fontSize='small' />
      </IconButton>
      <Box sx={{ position: 'relative', height: layout.height, borderTop: 1, borderColor: 'divider' }}>
        <DataStream start={100 * layout.firstX / layout.width} end={100 * layout.lastX / layout.width} />
        {stages.map((stage, index) => (
          <Box
            key={React.isValidElement(stage) ? stage.key : index}
            sx={{ '--ring-color': ringColor(index / Math.max(1, stages.length - 1)) }}
          >
            <RingLayoutContext.Provider value={{ layout, column: index }}>{stage}</RingLayoutContext.Provider>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

export function SelectorRings({ children, disabled }: { children: ReactNode; disabled?: boolean }) {
  const { t } = useTranslation('agent');
  const stages = Children.toArray(children);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const id = useId();
  const close = () => {
    setAnchor(null);
  };
  if (!stages.length) return null;
  return (
    <>
      <ButtonBase
        data-testid='agent-selector-trigger'
        disableRipple
        disabled={disabled}
        aria-haspopup='dialog'
        aria-expanded={!!anchor}
        aria-controls={anchor ? id : undefined}
        onClick={event => {
          setAnchor(event.currentTarget);
        }}
        sx={{
          border: 1,
          borderColor: anchor ? 'primary.main' : 'divider',
          borderRadius: 2,
          height: 36,
          minWidth: 0,
          maxWidth: '100%',
          boxSizing: 'border-box',
          flex: '0 1 auto',
          ml: 'auto',
          px: 0.5,
          '&:hover': { backgroundColor: 'action.hover' },
          '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' },
          '&.Mui-disabled': { opacity: 0.6 },
          '& > span + span': { borderLeft: 1, borderColor: 'divider' },
        }}
      >
        <RingLayoutContext.Provider value='summary'>{stages}</RingLayoutContext.Provider>
        <ExpandLessRoundedIcon fontSize='small' color='action' sx={{ transform: anchor ? 'rotate(180deg)' : undefined }} />
      </ButtonBase>
      <Popover
        open={!!anchor}
        anchorEl={anchor}
        onClose={close}
        anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
        transformOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        slotProps={{
          paper: {
            id,
            role: 'dialog',
            'aria-label': t('Preference.SelectorRings'),
            sx: {
              borderRadius: 3,
              backgroundImage: 'none',
              mt: '-8px',
              maxHeight: 'calc(100vh - 48px)',
              overflowY: 'hidden',
              '@media (max-height: 320px)': { overflowY: 'auto' },
            },
          },
        }}
      >
        <PickerPanel stages={stages} onClose={close} />
      </Popover>
    </>
  );
}
