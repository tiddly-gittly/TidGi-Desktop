import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material';
import type { WikiGitCandidate } from '@services/deviceNetwork/interface';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { VirtualizedSettingsList } from '../VirtualizedSettingsList';

interface Props {
  peerId: string;
  name: string;
  onClose: () => void;
}

export function DeviceWikiGitSharing({ peerId, name, onClose }: Props) {
  const { t } = useTranslation();
  const [choices, setChoices] = useState<WikiGitCandidate[]>();
  const [granted, setGranted] = useState(new Set<string>());
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string>();
  const [failed, setFailed] = useState(false);
  const network = window.service.deviceNetwork;

  useEffect(() => {
    let active = true;
    void Promise.allSettled([network.listWikiGitCandidates(), network.listWikiGitSharing(peerId)]).then(([candidates, sharing]) => {
      if (!active) return;
      setFailed(candidates.status === 'rejected' || sharing.status === 'rejected');
      // Never offer to grant when current permissions are unknown. Existing grants
      // can still be revoked by ID if a Wiki is now stopped or unavailable.
      if (sharing.status === 'rejected') {
        setChoices([]);
        return;
      }
      const shared = new Set(sharing.value);
      setGranted(shared);
      const available = candidates.status === 'fulfilled' ? candidates.value : [];
      setChoices(available.toSorted((a, b) => Number(shared.has(b.id)) - Number(shared.has(a.id))));
    });
    return () => {
      active = false;
    };
  }, [network, peerId]);

  const entries = useMemo(() => {
    if (!choices) return [];
    const ids = new Set(choices.map(choice => choice.id));
    const unavailable = [...granted].filter(id => !ids.has(id)).map(id => ({ id, name: t('DeviceNetwork.WikiGit.Unavailable') }));
    const term = query.trim().toLocaleLowerCase();
    return [...unavailable, ...choices].filter(wiki => `${wiki.name} ${wiki.id}`.toLocaleLowerCase().includes(term));
  }, [choices, granted, query, t]);

  const change = async (id: string, enabled: boolean) => {
    setBusy(id);
    setFailed(false);
    try {
      await network.setWikiGitSharing(peerId, id, enabled);
      const next = new Set(granted);
      if (enabled) next.add(id);
      else next.delete(id);
      setGranted(next);
    } catch {
      setFailed(true);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <Dialog open fullWidth maxWidth='sm' onClose={busy ? undefined : onClose}>
      <DialogTitle sx={{ overflowWrap: 'anywhere' }}>{t('DeviceNetwork.WikiGit.Title')} · {name}</DialogTitle>
      <DialogContent>
        <Stack spacing={1}>
          <Typography variant='caption' color='text.secondary' sx={{ overflowWrap: 'anywhere' }}>{peerId}</Typography>
          <Alert severity='warning'>{t('DeviceNetwork.WikiGit.Warning')}</Alert>
          {failed && <Alert severity='error'>{t('DeviceNetwork.WikiGit.Error')}</Alert>}
          {!choices ? <Typography>{t('Loading')}</Typography> : choices.length || granted.size
            ? (
              <>
                <TextField
                  type='search'
                  size='small'
                  label={t('DeviceNetwork.WikiGit.Search')}
                  value={query}
                  onChange={event => {
                    setQuery(event.target.value);
                  }}
                />
                <Typography variant='body2' color='text.secondary'>{t('DeviceNetwork.WikiGit.Count', { total: granted.size })}</Typography>
                {!entries.length ? <Typography>{t('DeviceNetwork.WikiGit.NoMatches')}</Typography> : (
                  <VirtualizedSettingsList
                    key={query}
                    entries={entries}
                    defaultRowHeight={64}
                    viewportStyle={{ height: `min(${entries.length * 72}px, 42vh)`, minHeight: 0 }}
                    renderEntry={wiki => {
                      const shared = granted.has(wiki.id);
                      const label = t(shared ? 'DeviceNetwork.WikiGit.Revoke' : 'DeviceNetwork.WikiGit.Grant');
                      return (
                        <Stack direction='row' spacing={1} sx={{ alignItems: 'center', py: 1 }}>
                          <Stack sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                            <Typography>{wiki.name}</Typography>
                            <Typography variant='caption' color='text.secondary'>{wiki.id}</Typography>
                          </Stack>
                          <Button
                            size='small'
                            variant={shared ? 'contained' : 'outlined'}
                            color={shared ? 'warning' : 'primary'}
                            aria-label={`${label} · ${wiki.name} · ${wiki.id}`}
                            loading={busy === wiki.id}
                            disabled={!!busy}
                            onClick={() => void change(wiki.id, !shared)}
                          >
                            {label}
                          </Button>
                        </Stack>
                      );
                    }}
                  />
                )}
              </>
            )
            : !failed && <Typography>{t('DeviceNetwork.WikiGit.Empty')}</Typography>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button disabled={!!busy} onClick={onClose}>{t('Dialog.Close')}</Button>
      </DialogActions>
    </Dialog>
  );
}
