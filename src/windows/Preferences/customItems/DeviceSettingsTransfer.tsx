import { hasUsableProviderCredentialReference } from '@/services/externalAPI/providerCredentials';
import ExpandMore from '@mui/icons-material/ExpandMore';
import { Button, Dialog, DialogActions, DialogContent, DialogTitle, Menu, MenuItem, Typography } from '@mui/material';
import {
  addModelShortcuts,
  initialSelection,
  modelGroups,
  modelSettingsOffer,
  selectedSettings,
  type SettingsOffer,
  settingsOfferMethod,
  sharedWorkflowId,
  workflowSettingsOffer,
} from 'memeloop';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TransferChoices } from './TransferChoices';

async function localOffer(kind: SettingsOffer['kind']) {
  const { externalAPI, preference, deviceNetwork } = window.service;
  if (kind === 'workflow') return workflowSettingsOffer((await preference.get('agentWorkflowSettings'))[sharedWorkflowId]);
  const [assignments, identity, accounts] = await Promise.all([externalAPI.getAIConfig(), deviceNetwork.getLocalIdentity(), externalAPI.getProviderAccounts()]);
  return modelSettingsOffer(assignments, identity.peerId, modelGroups(accounts.filter(hasUsableProviderCredentialReference)));
}

async function applyOffer(offer: SettingsOffer, peerId: string) {
  const { externalAPI, preference } = window.service;
  if (offer.kind === 'models') {
    if (offer.catalog) await preference.set('sharedModelShortcuts', addModelShortcuts(await preference.get('sharedModelShortcuts'), peerId, offer.catalog));
    if (Object.keys(offer.choices).length) await externalAPI.updateDefaultAIConfig({ ...await externalAPI.getAIConfig(), ...offer.choices });
  } else {
    const settings = await preference.get('agentWorkflowSettings');
    await preference.set('agentWorkflowSettings', { ...settings, [sharedWorkflowId]: { ...settings[sharedWorkflowId], ...offer.choices } });
  }
}

interface Props {
  peerId: string;
  name: string;
  pending?: SettingsOffer;
  sharing: boolean;
  disabled: boolean;
  run: (key: string, action: () => Promise<void>) => Promise<void>;
}

export function DeviceSettingsTransfer({ peerId, name, pending, sharing, disabled, run }: Props) {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<HTMLElement>();
  const [preview, setPreview] = useState<{ offer: SettingsOffer; receiving: boolean; current?: SettingsOffer }>();
  const [selection, setSelection] = useState<ReturnType<typeof initialSelection>>();
  const open = async (offer: SettingsOffer, receiving: boolean) => {
    const current: SettingsOffer | undefined = !receiving ? undefined : offer.kind === 'models'
      ? { kind: 'models', choices: await window.service.externalAPI.getAIConfig() }
      : await localOffer('workflow');
    setSelection(initialSelection(offer));
    setPreview({ offer, receiving, current });
    setAnchor(undefined);
  };
  const close = () => {
    setPreview(undefined);
  };
  const network = window.service.deviceNetwork;
  const stale = useMemo(() => preview?.receiving && JSON.stringify(preview.offer) !== JSON.stringify(pending), [preview, pending]);
  const submit = async () => {
    if (!preview || !selection) return;
    const offer = selectedSettings(preview.offer, selection.selected);
    if (preview.receiving) {
      await applyOffer(offer, peerId);
      await network.dismissSettings(peerId, offer.kind);
    } else {
      await network.sendRpc(peerId, settingsOfferMethod.method, offer);
    }
    close();
  };
  return (
    <>
      <Button
        size='small'
        variant='outlined'
        sx={{ px: 0, borderTopLeftRadius: 0, borderBottomLeftRadius: 0, ml: '-1px' }}
        aria-label={t('DeviceNetwork.MoreSync')}
        disabled={disabled}
        onClick={event => {
          setAnchor(event.currentTarget);
        }}
      >
        <ExpandMore />
      </Button>
      {pending && <Button size='small' onClick={() => void run('preview', () => open(pending, true))}>{t('DeviceNetwork.Review')}</Button>}
      <Menu
        anchorEl={anchor}
        open={!!anchor}
        onClose={() => {
          setAnchor(undefined);
        }}
      >
        {(['models', 'workflow'] as const).map(kind => (
          <MenuItem key={kind} onClick={() => void run('preview', async () => open(await localOffer(kind), false))}>
            {t(kind === 'models' ? 'DeviceNetwork.SyncModels' : 'DeviceNetwork.SyncWorkflow')}
          </MenuItem>
        ))}
      </Menu>
      {preview && selection && !stale && (
        <Dialog open onClose={close} maxWidth='sm' fullWidth>
          <DialogTitle noWrap>{t(preview.offer.kind === 'models' ? 'DeviceNetwork.SyncModels' : 'DeviceNetwork.SyncWorkflow')} · {name}</DialogTitle>
          <DialogContent sx={{ display: 'flex', flexDirection: 'column' }}>
            <TransferChoices {...preview} selection={selection} onChange={setSelection} />
            {!preview.receiving && preview.offer.kind === 'models' && !sharing && <Typography>{t('DeviceNetwork.EnableSharing')}</Typography>}
          </DialogContent>
          <DialogActions>
            {preview.receiving && (
              <Button
                onClick={() =>
                  void run('dismiss', async () => {
                    await network.dismissSettings(peerId, preview.offer.kind);
                    close();
                  })}
              >
                {t('DeviceNetwork.Dismiss')}
              </Button>
            )}
            <Button onClick={close}>{t('DeviceNetwork.CancelTransfer')}</Button>
            <Button
              variant='contained'
              disabled={disabled || !selection.selected.size || (!preview.receiving && preview.offer.kind === 'models' && !sharing)}
              onClick={() => void run(preview.receiving ? 'applySettings' : 'sendSettings', submit)}
            >
              {t(preview.receiving ? 'DeviceNetwork.ApplySettings' : 'DeviceNetwork.SendSettings')}
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </>
  );
}
