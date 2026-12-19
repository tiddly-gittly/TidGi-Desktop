import CameraAltIcon from '@mui/icons-material/CameraAlt';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import CloudSyncIcon from '@mui/icons-material/CloudSync';
import DeleteIcon from '@mui/icons-material/Delete';
import ExpandLess from '@mui/icons-material/ExpandLess';
import ExpandMore from '@mui/icons-material/ExpandMore';
import LinkIcon from '@mui/icons-material/Link';
import QrCode2Icon from '@mui/icons-material/QrCode2';
import RefreshIcon from '@mui/icons-material/Refresh';
import { Alert, Autocomplete, Box, Button, Checkbox, Chip, Divider, FormControlLabel, IconButton, Switch, TextField, Tooltip, Typography } from '@mui/material';
import { BrowserQRCodeSvgWriter } from '@zxing/browser';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ListItem, ListItemText } from '@/components/ListItem';
import { createInitialDeviceCloudConnectionStatus, type Device, type DeviceCloudConnectionStatus, type PairingSession } from '@services/deviceNetwork/interface';
import type { DeviceSyncReport } from '@services/deviceNetwork/interface';
import useObservable from 'beautiful-react-hooks/useObservable';
import { DeviceDetails } from './DeviceDetails';
import { connectionLabel, deviceGroups } from './deviceGroups';
import { DevicePairingInviteDialog, DevicePairingScannerDialog } from './DevicePairingDialogs';
import { DeviceSettingsTransfer } from './DeviceSettingsTransfer';

function shortPeerId(peerId: string): string {
  if (peerId.length <= 18) return peerId;
  return `${peerId.slice(0, 10)}...${peerId.slice(-6)}`;
}

function formatConfirmCode(code: string): string {
  if (code.length !== 6) return code;
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function DeviceNetworkPanelItem(): React.JSX.Element {
  const { t } = useTranslation();
  const [localDevice, setLocalDevice] = useState<Device | undefined>();
  const [devices, setDevices] = useState<Device[]>([]);
  const [showOffline, setShowOffline] = useState(false);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const groups = useMemo(() => deviceGroups(devices), [devices]);
  const offline = groups.filter(group => group.connections[0].reachability.state === 'offline');
  const visible = showOffline ? groups : groups.slice(0, groups.length - offline.length);
  const [reports, setReports] = useState<Record<string, DeviceSyncReport>>({});
  const [pending, setPending] = useState<import('memeloop').PendingSettings[]>([]);
  const [pairingSessions, setPairingSessions] = useState<PairingSession[]>([]);
  const [shareOnAccept, setShareOnAccept] = useState<Record<string, boolean>>({});
  const [sharingPeers, setSharingPeers] = useState<string[]>([]);
  const [busyAction, setBusyAction] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string>();
  const [cloudUrl, setCloudUrl] = useState('');
  const [cloudAccessToken, setCloudAccessToken] = useState('');
  const [cloudStatus, setCloudStatus] = useState<DeviceCloudConnectionStatus>(createInitialDeviceCloudConnectionStatus());
  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
  const [invitePayload, setInvitePayload] = useState<string>();
  const [inviteQrDataUrl, setInviteQrDataUrl] = useState<string>();
  const [scannerDialogOpen, setScannerDialogOpen] = useState(false);
  const [sshTargets, setSshTargets] = useState<string[]>([]);
  const [sshTarget, setSshTarget] = useState('');
  const [sshCode, setSshCode] = useState('');
  const cloudConfigured = cloudStatus.status !== 'not-configured';
  const cloudError = cloudStatus.lastError === undefined ? undefined : [
    cloudStatus.lastError.code,
    cloudStatus.lastError.classification,
    cloudStatus.lastError.component,
  ].filter(value => value !== undefined).join(':');

  const pendingSessions = useMemo(() => pairingSessions.filter(session => session.status === 'pending'), [pairingSessions]);
  const pendingPeerIds = useMemo(() => new Set(pendingSessions.map(session => session.remotePeerId)), [pendingSessions]);

  const refreshSnapshot = async () => {
    await window.service.deviceNetwork.start();
    const [nextLocalDevice, nextDevices, nextPairingSessions, cloudStatus, nextSharingPeers] = await Promise.all([
      window.service.deviceNetwork.getLocalDevice(),
      window.service.deviceNetwork.listDevices(),
      window.service.deviceNetwork.listPairingSessions(),
      window.service.deviceNetwork.getCloudConnectionStatus(),
      window.service.deviceNetwork.listModelSharingPeers(),
    ]);
    setLocalDevice(nextLocalDevice);
    setDevices(nextDevices);
    setPairingSessions(nextPairingSessions);
    setSharingPeers(nextSharingPeers);
    setCloudStatus(cloudStatus);
    if (cloudStatus.cloudUrl) setCloudUrl(cloudStatus.cloudUrl);
  };

  useObservable(window.observables.deviceNetwork.devices$, setDevices);
  useObservable(window.observables.deviceNetwork.syncReports$, setReports);
  useObservable(window.observables.deviceNetwork.pendingSettings$, setPending);
  useObservable(window.observables.deviceNetwork.pairingSessions$, setPairingSessions);
  useObservable(window.observables.deviceNetwork.cloudStatus$, setCloudStatus);

  useEffect(() => {
    void refreshSnapshot().catch((refreshError: unknown) => {
      setError(errorMessage(refreshError));
    });
  }, []);

  const runAction = async (actionKey: string, action: () => Promise<void>) => {
    setBusyAction(actionKey);
    setError(undefined);
    setNotice(undefined);
    try {
      await action();
      if (actionKey === 'sendSettings') setNotice(t('DeviceNetwork.SettingsSent'));
      if (actionKey === 'applySettings') setNotice(t('DeviceNetwork.SettingsApplied'));
      if (actionKey === 'preview') return;
      await refreshSnapshot();
    } catch (actionError) {
      setError(errorMessage(actionError));
    } finally {
      setBusyAction(undefined);
    }
  };

  return (
    <>
      <ListItem alignItems='flex-start' sx={{ flexWrap: 'wrap', gap: 1, overflowWrap: 'anywhere' }}>
        <ListItemText
          sx={{ flex: '1 1 150px' }}
          primary={t('DeviceNetwork.CloudConnection')}
          secondary={cloudConfigured
            ? t('DeviceNetwork.CloudConfigured', { cloudUrl })
            : t('DeviceNetwork.CloudNotConfigured')}
        />
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, flex: '2 1 300px', minWidth: 0 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Chip
              size='small'
              color={cloudStatus.status === 'online' ? 'success' : cloudStatus.status === 'error' ? 'error' : 'default'}
              label={t(`DeviceNetwork.CloudStatus.${cloudStatus.status}`)}
            />
            {cloudError && <Typography variant='caption' color='error'>{cloudError}</Typography>}
          </Box>
          <TextField
            size='small'
            label={t('DeviceNetwork.CloudUrl')}
            value={cloudUrl}
            onChange={(event) => {
              setCloudUrl(event.target.value);
            }}
            disabled={busyAction !== undefined}
            slotProps={{ htmlInput: { 'data-testid': 'device-network-cloud-url' } }}
          />
          <TextField
            size='small'
            type='password'
            label={t('DeviceNetwork.CloudAccessToken')}
            value={cloudAccessToken}
            onChange={(event) => {
              setCloudAccessToken(event.target.value);
            }}
            disabled={busyAction !== undefined}
            helperText={cloudConfigured ? t('DeviceNetwork.CloudTokenUnchanged') : undefined}
            slotProps={{ htmlInput: { 'data-testid': 'device-network-cloud-token' } }}
          />
          <Box sx={{ display: 'flex', gap: 1, justifyContent: 'flex-end' }}>
            {cloudConfigured && (
              <Button
                size='small'
                color='warning'
                onClick={() => {
                  void runAction('cloud-clear', async () => {
                    await window.service.deviceNetwork.clearCloudConfiguration();
                    setCloudStatus(createInitialDeviceCloudConnectionStatus());
                    setCloudAccessToken('');
                  });
                }}
                disabled={busyAction !== undefined}
              >
                {t('DeviceNetwork.CloudDisconnect')}
              </Button>
            )}
            <Button
              size='small'
              variant='contained'
              onClick={() => {
                void runAction('cloud-configure', async () => {
                  await window.service.deviceNetwork.configureCloud({ cloudUrl, accessToken: cloudAccessToken });
                  setCloudAccessToken('');
                });
              }}
              disabled={busyAction !== undefined || cloudUrl.trim().length === 0 || cloudAccessToken.trim().length === 0}
            >
              {cloudConfigured ? t('DeviceNetwork.CloudUpdate') : t('DeviceNetwork.CloudConnect')}
            </Button>
          </Box>
        </Box>
      </ListItem>
      <Divider />
      <ListItem sx={{ flexWrap: 'wrap', overflowWrap: 'anywhere' }}>
        <ListItemText
          primary={t('DeviceNetwork.LocalDevice')}
          secondary={localDevice
            ? `${localDevice.displayName} · ${localDevice.platform} · ${shortPeerId(localDevice.peerId)}`
            : t('Loading')}
        />
        <Box sx={{ display: 'flex', flexDirection: 'row', gap: 1, alignItems: 'center' }}>
          {localDevice && <DeviceDetails device={localDevice} refresh={refreshSnapshot} />}
          <Tooltip title={t('DeviceNetwork.Refresh')}>
            <IconButton
              size='small'
              onClick={() => {
                void runAction('refresh', refreshSnapshot);
              }}
              disabled={busyAction !== undefined}
            >
              <RefreshIcon fontSize='small' />
            </IconButton>
          </Tooltip>
          <Tooltip title={t('DeviceNetwork.CreateInvite')}>
            <IconButton
              size='small'
              onClick={() => {
                void runAction('create-invite', async () => {
                  const payload = await window.service.deviceNetwork.createPairingInvite();
                  const qrCode = new BrowserQRCodeSvgWriter().write(payload, 320, 320);
                  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrCode.outerHTML)}`;
                  setInvitePayload(payload);
                  setInviteQrDataUrl(dataUrl);
                  setInviteDialogOpen(true);
                });
              }}
              disabled={busyAction !== undefined}
            >
              <QrCode2Icon fontSize='small' />
            </IconButton>
          </Tooltip>
          <Tooltip title={t('DeviceNetwork.ScanInvite')}>
            <IconButton
              size='small'
              onClick={() => {
                setScannerDialogOpen(true);
              }}
              disabled={busyAction !== undefined}
            >
              <CameraAltIcon fontSize='small' />
            </IconButton>
          </Tooltip>
          <Tooltip title={t('DeviceNetwork.SyncCloudDevices')}>
            <IconButton
              size='small'
              onClick={() => {
                void runAction('cloud-sync', async () => {
                  if (!window.service.deviceNetwork.syncCloudDevices) throw new Error('cloud_not_configured');
                  await window.service.deviceNetwork.syncCloudDevices();
                });
              }}
              disabled={busyAction !== undefined}
            >
              <CloudSyncIcon fontSize='small' />
            </IconButton>
          </Tooltip>
        </Box>
      </ListItem>
      <ListItem>
        <Box sx={{ display: 'flex', flexDirection: 'column', width: '100%', gap: 1 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Autocomplete
              freeSolo
              disabled={busyAction === 'ssh'}
              fullWidth
              size='small'
              options={sshTargets}
              inputValue={sshTarget}
              onInputChange={(_, value) => {
                setSshTarget(value);
                setSshCode('');
              }}
              onOpen={() => {
                void window.service.deviceNetwork.listSshTargets().then(setSshTargets).catch((cause: unknown) => {
                  setError(errorMessage(cause));
                });
              }}
              renderInput={parameters => <TextField {...parameters} label={t('DeviceNetwork.SshTarget')} placeholder='user@host' />}
            />
            <Button
              disabled={busyAction !== undefined || !sshTarget.trim()}
              loading={busyAction === 'ssh'}
              onClick={() => {
                void runAction('ssh', async () => {
                  setSshCode('');
                  setSshCode(await window.service.deviceNetwork.pairViaSsh(sshTarget.trim()));
                });
              }}
            >
              {t('DeviceNetwork.SshPair')}
            </Button>
          </Box>
          <Typography variant='body2' color='text.secondary'>
            {sshCode ? `${sshTarget} · ${formatConfirmCode(sshCode)}` : t('DeviceNetwork.SshHint')}
          </Typography>
        </Box>
      </ListItem>
      {notice && (
        <Alert
          severity='success'
          onClose={() => {
            setNotice(undefined);
          }}
        >
          {notice}
        </Alert>
      )}
      {error && (
        <ListItem>
          <Alert severity='warning' sx={{ width: '100%' }}>{error}</Alert>
        </ListItem>
      )}
      <Divider />
      <ListItem>
        <ListItemText primary={t('DeviceNetwork.PairingRequests')} />
      </ListItem>
      {pendingSessions.length === 0
        ? (
          <ListItem>
            <ListItemText secondary={t('DeviceNetwork.NoPendingPairing')} />
          </ListItem>
        )
        : pendingSessions.map(session => (
          <ListItem key={session.sessionId} alignItems='flex-start'>
            <ListItemText
              primary={`${session.remoteDeviceName} · ${t(`DeviceNetwork.Direction.${session.direction}`)}`}
              slotProps={{ secondary: { component: 'div' } }}
              secondary={
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, mt: 0.5 }}>
                  <Typography variant='body2' component='span'>{shortPeerId(session.remotePeerId)}</Typography>
                  <Typography variant='h6' component='span' sx={{ fontFamily: 'monospace', letterSpacing: 0 }}>
                    {formatConfirmCode(session.confirmCode)}
                  </Typography>
                  <FormControlLabel
                    label={t('DeviceNetwork.ShareModels')}
                    disabled={busyAction !== undefined}
                    control={<Checkbox size='small' />}
                    checked={shareOnAccept[session.sessionId] ?? false}
                    onChange={(_event, checked) => {
                      setShareOnAccept(current => ({ ...current, [session.sessionId]: checked }));
                    }}
                  />
                </Box>
              }
            />
            <Box sx={{ display: 'flex', flexDirection: 'row', gap: 1, alignItems: 'center' }}>
              <Button
                size='small'
                variant='contained'
                startIcon={<CheckCircleIcon />}
                onClick={() => {
                  void runAction(`accept-${session.sessionId}`, async () => {
                    await window.service.deviceNetwork.acceptPairing(session.sessionId);
                    if (shareOnAccept[session.sessionId]) await window.service.deviceNetwork.setModelSharing(session.remotePeerId, true);
                  });
                }}
                disabled={busyAction !== undefined}
              >
                {t('DeviceNetwork.AcceptPairing')}
              </Button>
              <Button
                size='small'
                variant='outlined'
                onClick={() => {
                  void runAction(`reject-${session.sessionId}`, async () => {
                    await window.service.deviceNetwork.rejectPairing(session.sessionId);
                  });
                }}
                disabled={busyAction !== undefined}
              >
                {t('DeviceNetwork.RejectPairing')}
              </Button>
            </Box>
          </ListItem>
        ))}
      <Divider />
      <ListItem>
        <ListItemText primary={t('DeviceNetwork.Devices')} secondary={t('DeviceNetwork.DevicesDescription')} />
        {offline.length > 0 && (
          <Button
            size='small'
            aria-expanded={showOffline}
            onClick={() => {
              setShowOffline(!showOffline);
            }}
            endIcon={showOffline ? <ExpandLess /> : <ExpandMore />}
          >
            {t('DeviceNetwork.Reachability.offline')} ({offline.length})
          </Button>
        )}
      </ListItem>
      {devices.length === 0
        ? (
          <ListItem>
            <ListItemText secondary={t('DeviceNetwork.NoDevices')} />
          </ListItem>
        )
        : visible.map(({ id, connections }) => {
          const device = connections.find(d => d.peerId === selected[id]) ?? connections[0];
          const report = reports[device.peerId] ?? {};
          const syncHint = [
            report.running && t('DeviceNetwork.Syncing'),
            report.error && t('DeviceNetwork.Failed'),
            report.automatic === false ? t('DeviceNetwork.Manual') : t('DeviceNetwork.AutoSync'),
            report.automatic !== false && !report.lastAutomaticAt && t('DeviceNetwork.Pending'),
            report.lastAutomaticAt && t('DeviceNetwork.LastAuto', { time: new Date(report.lastAutomaticAt).toLocaleString() }),
            report.attemptedAt && t('DeviceNetwork.LastAttempt', { time: new Date(report.attemptedAt).toLocaleString() }),
            t('DeviceNetwork.SyncScope'),
          ].filter(Boolean).join('\n');
          const isPending = pendingPeerIds.has(device.peerId);
          const canPair = device.trustMode === 'local-pairing' && device.trusted !== true && device.reachability.state !== 'offline' && !isPending;
          return (
            <ListItem key={id} alignItems='flex-start' sx={{ flexWrap: 'wrap', overflowWrap: 'anywhere' }}>
              <ListItemText
                sx={{ flex: '1 1 220px' }}
                primary={connections[0].displayName}
                slotProps={{ secondary: { component: 'div' } }}
                secondary={
                  <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, mt: 0.5 }}>
                    {connections.length > 1 && (
                      <Autocomplete
                        size='small'
                        disableClearable
                        options={connections}
                        value={device}
                        getOptionKey={option => option.peerId}
                        getOptionLabel={option => `${connectionLabel(option)} · ${t(`DeviceNetwork.Reachability.${option.reachability.state}`)}`}
                        onChange={(_, option) => {
                          setSelected(current => ({ ...current, [id]: option.peerId }));
                        }}
                        renderInput={props => <TextField {...props} label={t('DeviceNetwork.Connections', { total: connections.length })} />}
                      />
                    )}
                    <Typography variant='body2' component='span' title={device.peerId}>
                      {device.reachability.state === 'offline' && device.lastSeen
                        ? t('DeviceNetwork.LastSeen', { time: new Date(device.lastSeen).toLocaleString() })
                        : device.introducedBy
                        ? t('DeviceNetwork.IntroducedBy', { device: device.introducedBy.displayName })
                        : shortPeerId(device.peerId)}
                    </Typography>
                    <Box sx={{ display: 'flex', flexDirection: 'row', gap: 0.75, flexWrap: 'wrap' }}>
                      <Chip size='small' label={device.platform} />
                      <Chip size='small' label={t(`DeviceNetwork.Reachability.${device.reachability.state}`)} />
                      <Chip size='small' label={t(`DeviceNetwork.TrustMode.${device.trustMode}`)} color={device.trustMode === 'cloud-account' ? 'primary' : 'default'} />
                      {device.trusted === true && <Chip size='small' label={t('DeviceNetwork.Trusted')} color='success' />}
                    </Box>
                    {device.trustMode === 'local-pairing' && device.trusted === true && (
                      <FormControlLabel
                        label={t('DeviceNetwork.ShareModels')}
                        disabled={busyAction !== undefined}
                        control={<Switch size='small' />}
                        checked={sharingPeers.includes(device.peerId)}
                        onChange={(_event, checked) => {
                          void runAction(`models-${device.peerId}`, () => window.service.deviceNetwork.setModelSharing(device.peerId, checked));
                        }}
                      />
                    )}
                  </Box>
                }
              />
              <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                {canPair && (
                  <Button
                    size='small'
                    variant='contained'
                    startIcon={<LinkIcon />}
                    onClick={() => {
                      void runAction(`pair-${device.peerId}`, async () => {
                        await window.service.deviceNetwork.requestLocalPairing(device.peerId, { multiaddrs: device.multiaddrs });
                      });
                    }}
                    disabled={busyAction !== undefined}
                  >
                    {t('DeviceNetwork.Pair')}
                  </Button>
                )}
                {device.trusted && <DeviceDetails key={device.peerId} device={device} peers={devices} report={report} refresh={refreshSnapshot} />}
                {device.trusted === true && (
                  <Box sx={{ display: 'inline-flex', alignItems: 'center', '& button': { minWidth: 32 } }}>
                    <Tooltip describeChild title={<span style={{ whiteSpace: 'pre-line' }}>{syncHint}</span>}>
                      <span>
                        <Button
                          size='small'
                          color={report.error ? 'error' : 'primary'}
                          sx={device.trustMode === 'local-pairing' ? { borderTopRightRadius: 0, borderBottomRightRadius: 0 } : undefined}
                          variant='outlined'
                          loading={report.running}
                          onClick={() => {
                            void runAction(`sync-${device.peerId}`, async () => {
                              await window.service.deviceNetwork.syncWithDevice(device.peerId);
                            });
                          }}
                          disabled={busyAction !== undefined || report.running}
                        >
                          {t('DeviceNetwork.Sync')}
                        </Button>
                      </span>
                    </Tooltip>
                    {device.trustMode === 'local-pairing' && (
                      <DeviceSettingsTransfer
                        peerId={device.peerId}
                        name={device.displayName}
                        sharing={sharingPeers.includes(device.peerId)}
                        pending={pending.find(item => item.peerId === device.peerId)?.offer}
                        disabled={busyAction !== undefined}
                        run={runAction}
                      />
                    )}
                  </Box>
                )}
                {device.trustMode === 'local-pairing' && device.trusted === true && (
                  <Tooltip title={t('DeviceNetwork.RemoveTrustedDevice')}>
                    <IconButton
                      size='small'
                      onClick={() => {
                        if (!window.confirm(t('DeviceNetwork.RemoveTrustedDeviceConfirm', { deviceName: device.displayName }))) return;
                        void runAction(`remove-${device.peerId}`, async () => {
                          await window.service.deviceNetwork.removeTrustedDevice(device.peerId);
                        });
                      }}
                      disabled={busyAction !== undefined}
                    >
                      <DeleteIcon fontSize='small' />
                    </IconButton>
                  </Tooltip>
                )}
              </Box>
            </ListItem>
          );
        })}
      <DevicePairingInviteDialog
        open={inviteDialogOpen}
        payload={invitePayload}
        qrDataUrl={inviteQrDataUrl}
        onClose={() => {
          setInviteDialogOpen(false);
        }}
      />
      <DevicePairingScannerDialog
        busy={busyAction !== undefined}
        open={scannerDialogOpen}
        onClose={() => {
          setScannerDialogOpen(false);
        }}
        onSubmit={async payload => {
          await runAction('scan-invite', async () => {
            await window.service.deviceNetwork.requestPairingFromInvite(payload);
            setScannerDialogOpen(false);
          });
        }}
      />
    </>
  );
}
