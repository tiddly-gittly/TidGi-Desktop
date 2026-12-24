import EditOutlined from '@mui/icons-material/EditOutlined';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, IconButton, Stack, Switch, TextField, Tooltip, Typography } from '@mui/material';
import Autocomplete from '@mui/material/Autocomplete';
import type { DeviceSyncReport, DirectoryDevice } from '@services/deviceNetwork/interface';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { connectionLabel } from './deviceGroups';
import { DeviceWikiGitSharing } from './DeviceWikiGitSharing';
import { SshTargetInput } from './SshTargetInput';

export function DeviceDetails(
  { device, report, refresh, peers = [] }: { device: DirectoryDevice; peers?: DirectoryDevice[]; report?: DeviceSyncReport; refresh: () => Promise<void> },
) {
  const { t } = useTranslation();
  const [name, setName] = useState<string>();
  const [error, setError] = useState<string>();
  const [target, setTarget] = useState<DirectoryDevice | null>();
  const [sharing, setSharing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [ssh, setSsh] = useState<{ peerId: string; initial: string; value: string } | 'failed'>();
  const { peerId } = device;
  const localPair = device.trustMode === 'local-pairing';
  const showSsh = name !== undefined && report !== undefined && localPair && device.trusted === true;
  const binding = ssh && ssh !== 'failed' && ssh.peerId === peerId ? ssh : undefined;
  useEffect(() => {
    setSsh(undefined);
    if (!showSsh) return;
    let active = true;
    const load = async () => {
      const initial = await window.service.deviceNetwork.getSshTarget(peerId) ?? '';
      if (active) setSsh({ peerId, initial, value: initial });
    };
    void load().catch(() => {
      if (active) setSsh('failed');
    });
    return () => {
      active = false;
    };
  }, [showSsh, peerId]);
  const candidates = peers.filter(d => d.trusted && d.trustMode === 'local-pairing' && d.peerId !== peerId);
  const current = device.groupId && candidates.find(d => d.groupId === device.groupId);
  const close = () => {
    setSharing(false);
    setName(undefined);
    setTarget(undefined);
    setError(undefined);
  };
  const save = async () => {
    setSaving(true);
    setError(undefined);
    if (showSsh && binding && binding.value.trim() !== binding.initial) {
      const value = binding.value.trim();
      try {
        await window.service.deviceNetwork.setSshTarget(peerId, value || undefined);
        setSsh({ peerId, initial: value, value });
      } catch {
        setError(t('DeviceNetwork.SshWakeSaveError'));
        return;
      }
    }
    if (target !== undefined) await window.service.deviceNetwork.groupDevice(peerId, target?.peerId ?? null);
    if (name?.trim() && name.trim() !== device.displayName) {
      await window.service.deviceNetwork.renameDevice(peerId, name.trim());
    }
    await refresh();
    close();
  };
  const result = report?.result;
  return (
    <>
      <Tooltip title={t('DeviceNetwork.Details')}>
        <IconButton
          size='small'
          onClick={() => {
            setName(device.displayName);
          }}
        >
          <EditOutlined fontSize='small' />
        </IconButton>
      </Tooltip>
      <Dialog open={name !== undefined} onClose={saving ? undefined : close} fullWidth maxWidth='xs'>
        <DialogTitle>{t('DeviceNetwork.Details')}</DialogTitle>
        <DialogContent>
          <Stack spacing={1.5} sx={{ pt: 1, overflowWrap: 'anywhere' }}>
            <TextField
              label={t('DeviceNetwork.Name')}
              size='small'
              disabled={saving}
              value={name ?? ''}
              onChange={event => {
                setName(event.target.value);
              }}
            />
            <Typography variant='caption' color='text.secondary'>{device.platform} · {peerId}</Typography>
            {showSsh && (binding
              ? (
                <SshTargetInput
                  disabled={saving}
                  label={t('DeviceNetwork.SshWake')}
                  offLabel={t('DeviceNetwork.SshWakeOff')}
                  helperText={t('DeviceNetwork.SshWakeHint')}
                  value={binding.value}
                  onChange={value => {
                    setSsh({ ...binding, value });
                  }}
                />
              )
              : ssh === 'failed'
              ? <Alert severity='warning'>{t('DeviceNetwork.SshWakeReadError')}</Alert>
              : <TextField disabled size='small' label={t('DeviceNetwork.SshWake')} value={t('Loading')} />)}
            {report && localPair && candidates.length > 0 && (
              <Autocomplete
                size='small'
                disabled={saving}
                options={candidates}
                getOptionLabel={connectionLabel}
                getOptionKey={option => option.peerId}
                isOptionEqualToValue={(a, b) => a.peerId === b.peerId}
                value={target === undefined ? current || null : target}
                onChange={(_, option) => {
                  setTarget(option);
                }}
                renderInput={props => <TextField {...props} label={t('DeviceNetwork.SameDevice')} helperText={t('DeviceNetwork.GroupHint')} />}
              />
            )}
            {report && (
              <>
                <Typography variant='body2'>{t('DeviceNetwork.SyncScope')}</Typography>
                {localPair && (
                  <FormControlLabel
                    label={t('DeviceNetwork.AutoSync')}
                    control={
                      <Switch
                        checked={report.automatic !== false}
                        onChange={(_, checked) => {
                          void window.service.deviceNetwork.setAutomaticSync(peerId, checked).catch((cause: unknown) => {
                            setError(String(cause));
                          });
                        }}
                      />
                    }
                  />
                )}
                {localPair && device.trusted === true && (
                  <>
                    <Button
                      variant='outlined'
                      onClick={() => {
                        setSharing(true);
                      }}
                    >
                      {t('DeviceNetwork.WikiGit.Title')}
                    </Button>
                    {sharing && (
                      <DeviceWikiGitSharing
                        key={peerId}
                        peerId={peerId}
                        name={device.displayName}
                        onClose={() => {
                          setSharing(false);
                        }}
                      />
                    )}
                  </>
                )}
                {report.lastAutomaticAt && <Typography variant='body2'>{t('DeviceNetwork.LastAuto', { time: new Date(report.lastAutomaticAt).toLocaleString() })}</Typography>}
                {report.attemptedAt && <Typography variant='body2'>{t('DeviceNetwork.LastAttempt', { time: new Date(report.attemptedAt).toLocaleString() })}</Typography>}
                {report.running && <Typography>{t('DeviceNetwork.Syncing')}</Typography>}
                {result && (
                  <Alert severity={result.complete ? 'success' : 'info'}>
                    {t(result.complete ? 'DeviceNetwork.Complete' : 'DeviceNetwork.Partial')} · {t('DeviceNetwork.Progress', { ...result.progress })}
                  </Alert>
                )}
                {report.error && <Alert severity='error'>{report.error}</Alert>}
              </>
            )}
            {error && <Alert severity='error'>{error}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={saving} onClick={close}>{t('Dialog.Close')}</Button>
          <Button
            loading={saving}
            disabled={!name?.trim()}
            onClick={() => {
              void save().catch((cause: unknown) => {
                setError(String(cause));
              }).finally(() => {
                setSaving(false);
              });
            }}
          >
            {t('Save')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
