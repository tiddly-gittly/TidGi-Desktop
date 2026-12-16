import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ExpandLessRoundedIcon from '@mui/icons-material/ExpandLessRounded';
import PauseRoundedIcon from '@mui/icons-material/PauseRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import { Box, ButtonBase, IconButton, Popover, Tooltip, useMediaQuery } from '@mui/material';
import React, { Children, createContext, type ReactNode, useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataStream } from './DataStream';
import { type PickerGeometry, pickerGeometry } from './geometry';

export const RingLayoutContext = createContext<'summary' | { layout: PickerGeometry; column: number } | null>(null);

function PickerPanel({ stages, onClose, playing, toggle }: { stages: ReactNode[]; onClose: () => void; playing: boolean; toggle: () => void }) {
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
      data-stream-playing={playing}
      sx={theme => ({
        position: 'relative',
        width: layout.width,
        pt: '56px',
        '--ring-color': theme.palette.mode === 'dark' ? '#e9edf2' : '#333940',
        '--ring-surface': theme.palette.background.paper,
      })}
    >
      <Tooltip title={t(playing ? 'Preference.PauseStream' : 'Preference.PlayStream')}>
        <IconButton size='small' data-testid='agent-stream-toggle' sx={{ position: 'absolute', left: 1, top: 13 }} onClick={toggle}>
          {playing ? <PauseRoundedIcon fontSize='small' /> : <PlayArrowRoundedIcon fontSize='small' />}
        </IconButton>
      </Tooltip>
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
          <RingLayoutContext.Provider key={React.isValidElement(stage) ? stage.key : index} value={{ layout, column: index }}>
            {stage}
          </RingLayoutContext.Provider>
        ))}
      </Box>
    </Box>
  );
}

export function SelectorRings({ children, disabled }: { children: ReactNode; disabled?: boolean }) {
  const { t } = useTranslation('agent');
  const stages = Children.toArray(children);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [motion, setMotion] = useState<boolean>();
  const playing = motion ?? !reducedMotion;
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
        <PickerPanel
          stages={stages}
          onClose={close}
          playing={playing}
          toggle={() => {
            setMotion(!playing);
          }}
        />
      </Popover>
    </>
  );
}
