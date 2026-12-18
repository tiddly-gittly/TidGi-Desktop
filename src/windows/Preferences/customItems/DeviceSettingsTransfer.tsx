import ExpandMore from '@mui/icons-material/ExpandMore';
import { Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Menu, MenuItem, Stack, Typography } from '@mui/material';
import { modelSettingsOffer, selectedSettings, type SettingsOffer, settingsOfferMethod, settingsPreviewRows, sharedWorkflowId, workflowSettingsOffer } from 'memeloop';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

async function localOffer(kind: SettingsOffer['kind']) {
  const { externalAPI, preference, deviceNetwork } = window.service;
  return kind === 'models'
    ? modelSettingsOffer(await externalAPI.getAIConfig(), (await deviceNetwork.getLocalIdentity()).peerId)
    : workflowSettingsOffer((await preference.get('agentWorkflowSettings'))[sharedWorkflowId]);
}

async function applyOffer(offer: SettingsOffer) {
  const { externalAPI, preference } = window.service;
  if (offer.kind === 'models') {
    await externalAPI.updateDefaultAIConfig({ ...await externalAPI.getAIConfig(), ...offer.choices });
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
  const [selected, setSelected] = useState<string[]>([]);
  const open = async (offer: SettingsOffer, receiving: boolean) => {
    const current: SettingsOffer | undefined = !receiving ? undefined : offer.kind === 'models'
      ? { kind: 'models', choices: await window.service.externalAPI.getAIConfig() }
      : await localOffer('workflow');
    setSelected(Object.keys(offer.choices));
    setPreview({ offer, receiving, current });
    setAnchor(undefined);
  };
  const close = () => {
    setPreview(undefined);
  };
  const network = window.service.deviceNetwork;
  const stale = preview?.receiving && JSON.stringify(preview.offer) !== JSON.stringify(pending);
  const rows = preview &&
    settingsPreviewRows(
      preview.offer,
      preview.current,
      id => t(`agent:Workflow.${id === 'free' ? 'TitleModel' : id === 'current' ? 'CurrentModel' : id[0].toUpperCase() + id.slice(1)}`),
    );
  const submit = async () => {
    if (!preview) return;
    const offer = selectedSettings(preview.offer, selected);
    if (preview.receiving) {
      await applyOffer(offer);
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
      {preview && !stale && (
        <Dialog open onClose={close} maxWidth='xs' fullWidth>
          <DialogTitle>{name} · {t(preview.offer.kind === 'models' ? 'DeviceNetwork.SyncModels' : 'DeviceNetwork.SyncWorkflow')}</DialogTitle>
          <DialogContent>
            <Stack>
              {rows?.map(({ key, text }) => (
                <FormControlLabel
                  key={key}
                  control={
                    <Checkbox
                      checked={selected.includes(key)}
                      onChange={(_, checked) => {
                        setSelected(checked ? [...selected, key] : selected.filter(k => k !== key));
                      }}
                    />
                  }
                  label={
                    <>
                      <Typography>{t(`DeviceNetwork.Fields.${key}`)}</Typography>
                      <Typography variant='body2' color='text.secondary' sx={{ overflowWrap: 'anywhere' }}>{text}</Typography>
                    </>
                  }
                />
              ))}
              {!Object.keys(preview.offer.choices).length && <Typography>{t('DeviceNetwork.EmptyOffer')}</Typography>}
              {!preview.receiving && preview.offer.kind === 'models' && !sharing && <Typography>{t('DeviceNetwork.EnableSharing')}</Typography>}
            </Stack>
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
              disabled={disabled || !selected.length || (!preview.receiving && preview.offer.kind === 'models' && !sharing)}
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
