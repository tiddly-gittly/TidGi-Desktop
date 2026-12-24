import ExpandMore from '@mui/icons-material/ExpandMore';
import { Box, Button, Checkbox, FormControlLabel, Stack, TextField, Typography } from '@mui/material';
import { checkState, type initialSelection, settingsGroups, settingsList, type SettingsListEntry, type SettingsOffer, settingsPreviewRows, settingsSelection } from 'memeloop';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { VirtualizedSettingsList } from '../VirtualizedSettingsList';

type Selection = ReturnType<typeof initialSelection>;
interface Props {
  offer: SettingsOffer;
  current?: SettingsOffer;
  selection: Selection;
  onChange: (next: Selection) => void;
}

export function TransferChoices({ offer, current, selection, onChange }: Props) {
  const { t } = useTranslation();
  const { selected, total, query, collapsed } = selection;
  const catalog = offer.kind === 'models' && !!offer.catalog?.length;
  const groups = useMemo(() => {
    const fields = settingsPreviewRows(
      offer,
      current,
      id => t(`agent:Workflow.${id === 'free' ? 'TitleModel' : id === 'current' ? 'CurrentModel' : id[0].toUpperCase() + id.slice(1)}`),
    );
    return settingsGroups(
      offer,
      fields.map(({ key, text }) => ({ id: key, title: t(`DeviceNetwork.Fields.${key}`), detail: text })),
      catalog ? t('DeviceNetwork.ModelPurposes') : '',
    );
  }, [offer, current, catalog, t]);
  const { entries, matches } = useMemo(() => settingsList(groups, query, collapsed), [groups, query, collapsed]);
  const check = (ids: string[], label: string) => {
    const state = checkState(ids, selected);
    return (
      <Checkbox
        size='small'
        checked={state === 'checked'}
        indeterminate={state === 'indeterminate'}
        disabled={!ids.length}
        slotProps={{ input: { 'aria-label': label, 'aria-checked': state === 'indeterminate' ? 'mixed' : state === 'checked' } }}
        onChange={() => {
          onChange(settingsSelection(selection, { toggle: ids }));
        }}
      />
    );
  };
  const renderEntry = (entry: SettingsListEntry) =>
    'ids' in entry
      ? (
        <Stack direction='row' sx={{ alignItems: 'center', bgcolor: 'action.hover', borderRadius: 1 }}>
          {check(entry.ids, entry.title)}
          <Button
            color='inherit'
            aria-expanded={!entry.collapsed}
            onClick={() => {
              onChange(settingsSelection(selection, { fold: entry.id }));
            }}
            endIcon={<ExpandMore sx={{ transform: entry.collapsed ? 'rotate(-90deg)' : undefined }} />}
            sx={{ flex: 1, justifyContent: 'space-between', minWidth: 0, textTransform: 'none' }}
          >
            <Typography variant='subtitle2' noWrap>{entry.title} ({entry.ids.length})</Typography>
          </Button>
        </Stack>
      )
      : (
        <FormControlLabel
          sx={{ m: 0, py: 0.5, width: '100%', overflowWrap: 'anywhere' }}
          control={check([entry.id], entry.title)}
          label={
            <>
              <Typography component='span' sx={{ display: 'block' }}>{entry.title}</Typography>
              {entry.detail && <Typography component='span' variant='body2' color='text.secondary'>{entry.detail}</Typography>}
            </>
          }
        />
      );
  if (!total) return <Typography>{t('DeviceNetwork.EmptyOffer')}</Typography>;
  const all = t(query.trim() ? 'DeviceNetwork.SelectMatches' : 'DeviceNetwork.SelectAll');
  const listHeight = `min(${(total + groups.length) * 62}px, 43vh)`;
  return (
    <Stack spacing={1} sx={{ minHeight: 0 }}>
      {catalog && (
        <>
          <Typography variant='body2' color='text.secondary'>{t('DeviceNetwork.ShortcutHint')}</Typography>
          <TextField
            size='small'
            type='search'
            placeholder={t('DeviceNetwork.SearchModels')}
            value={query}
            onChange={event => {
              onChange(settingsSelection(selection, { search: event.target.value }));
            }}
          />
        </>
      )}
      <Stack direction='row' sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
        <FormControlLabel sx={{ m: 0 }} label={all} control={check(matches, all)} />
        <Typography variant='body2'>{t('DeviceNetwork.SelectionCount', { selected: selected.size, total })}</Typography>
      </Stack>
      {!entries.length ? <Typography sx={{ height: listHeight }}>{t('DeviceNetwork.NoMatches')}</Typography> : catalog
        ? (
          <VirtualizedSettingsList
            key={query}
            entries={entries}
            renderEntry={renderEntry}
            defaultRowHeight={56}
            viewportStyle={{ height: listHeight, minHeight: 0 }}
          />
        )
        : <Box>{entries.map(entry => <Box key={entry.id}>{renderEntry(entry)}</Box>)}</Box>}
    </Stack>
  );
}
