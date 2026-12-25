import { Alert, Button, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle, ListItemButton } from '@mui/material';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ListItemText } from '@/components/ListItem';

export function ClearAttachmentCacheItem(): React.JSX.Element {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<number | 'error'>();
  const clear = async () => {
    setConfirming(false);
    setBusy(true);
    setResult(undefined);
    try {
      const { removedCount } = await window.service.agentInstance.clearAgentAttachmentCache();
      setResult(removedCount);
    } catch {
      setResult('error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <ListItemButton
        disabled={busy}
        onClick={() => {
          setConfirming(true);
        }}
      >
        <ListItemText primary={t('Preference.ClearAttachmentCache')} secondary={t('Preference.ClearAttachmentCacheDescription')} />
      </ListItemButton>
      {result !== undefined && (
        <Alert
          severity={result === 'error' ? 'error' : 'success'}
          onClose={() => {
            setResult(undefined);
          }}
        >
          {result === 'error' ? t('Preference.ClearAttachmentCacheFailed') : t('Preference.AttachmentCacheCleared', { removedCount: result })}
        </Alert>
      )}
      <Dialog
        open={confirming}
        onClose={() => {
          setConfirming(false);
        }}
        aria-labelledby='clear-attachment-cache-title'
      >
        <DialogTitle id='clear-attachment-cache-title'>{t('Preference.ClearAttachmentCache')}</DialogTitle>
        <DialogContent>
          <DialogContentText>{t('Preference.ClearAttachmentCacheDescription')}</DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => {
              setConfirming(false);
            }}
          >
            {t('Cancel')}
          </Button>
          <Button color='error' onClick={clear} disabled={busy}>{t('Preference.ClearAttachmentCache')}</Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
