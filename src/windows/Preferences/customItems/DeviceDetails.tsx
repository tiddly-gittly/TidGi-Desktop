import EditOutlined from '@mui/icons-material/EditOutlined';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, IconButton, Stack, Switch, TextField, Tooltip, Typography } from '@mui/material';
import type { Device, DeviceSyncReport } from '@services/deviceNetwork/interface';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

export function DeviceDetails({ device, report, refresh }: { device: Device; report?: DeviceSyncReport; refresh: () => Promise<void> }) {
  const { t } = useTranslation();
  const [name, setName] = useState<string>();
  const [error, setError] = useState<string>();
  const { peerId } = device;
  const localPair = device.trustMode === 'local-pairing';
  const close = () => {
    setName(undefined);
    setError(undefined);
  };
  const save = async () => {
    if (name?.trim() && name.trim() !== device.displayName) {
      await window.service.deviceNetwork.renameDevice(peerId, name.trim());
      await refresh();
    }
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
      <Dialog open={name !== undefined} onClose={close} fullWidth maxWidth='xs'>
        <DialogTitle>{t('DeviceNetwork.Details')}</DialogTitle>
        <DialogContent>
          <Stack spacing={1.5} sx={{ pt: 1, overflowWrap: 'anywhere' }}>
            <TextField
              label={t('DeviceNetwork.Name')}
              size='small'
              value={name ?? ''}
              onChange={event => {
                setName(event.target.value);
              }}
            />
            <Typography variant='caption' color='text.secondary'>{device.platform} · {peerId}</Typography>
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
          <Button onClick={close}>{t('Dialog.Close')}</Button>
          <Button
            disabled={!name?.trim()}
            onClick={() => {
              void save().catch((cause: unknown) => {
                setError(String(cause));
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
