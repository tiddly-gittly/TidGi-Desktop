import type { Device, PairingSession } from '@services/deviceNetwork/interface';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DeviceNetworkPanelItem } from '../DeviceNetworkItems';
import { DevicePairingInviteDialog, normalizePairingInvitePayload, pairingCommand } from '../DevicePairingDialogs';
import { DeviceSettingsTransfer } from '../DeviceSettingsTransfer';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('Device pairing dialogs', () => {
  it('shows the signed invitation and copies a pasteable CLI command', () => {
    // The shared test setup mocks body listeners, where React delegates dialog clicks.
    vi.spyOn(document.body, 'addEventListener').mockImplementation(EventTarget.prototype.addEventListener.bind(document.body));
    const writeText = vi.fn();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(
      <DevicePairingInviteDialog
        open
        payload='signed-invite'
        qrDataUrl='data:image/png;base64,qr'
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId('device-pairing-invite-payload')).toHaveValue('signed-invite');
    expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,qr');
    fireEvent.click(screen.getByRole('button', { name: 'DeviceNetwork.CopyPairCommand' }));
    vi.unstubAllGlobals();
    expect(writeText).toHaveBeenCalledWith(pairingCommand('signed-invite'));
    expect(pairingCommand('太记')).toBe(`memeloop device pair ${Buffer.from('太记').toString('base64url')}`);
  });

  it('normalizes pasted and scanned payloads before main-process verification', () => {
    expect(normalizePairingInvitePayload(' signed-invite ')).toBe('signed-invite');
    expect(() => normalizePairingInvitePayload('   ')).toThrow('pairing_invite_required');
  });

  it('pairs the chosen SSH target and shows the remote confirmation code', async () => {
    render(<DeviceNetworkPanelItem />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'user@worker' } });
    fireEvent.click(screen.getByRole('button', { name: 'DeviceNetwork.SshPair' }));
    expect(await screen.findByText('user@worker · 123 456')).toBeInTheDocument();
    expect(window.service.deviceNetwork.pairViaSsh).toHaveBeenCalledWith('user@worker');
  });

  it('applies only reviewed model choices and keeps the sending device as their provider', async () => {
    vi.spyOn(document.body, 'addEventListener').mockImplementation(EventTarget.prototype.addEventListener.bind(document.body));
    const model = { providerId: 'remote', modelId: 'chat', ownerPeerId: 'phone' };
    const current = { providerId: 'local', modelId: 'small' };
    const api = window.service.externalAPI;
    vi.mocked(api.getAIConfig).mockResolvedValueOnce({ free: current }).mockResolvedValueOnce({ free: current });
    render(
      <DeviceSettingsTransfer
        peerId='phone'
        name='Phone'
        sharing={false}
        disabled={false}
        pending={{ kind: 'models', choices: { default: model, free: { ...model, modelId: 'small' } } }}
        run={(_key, action) => action()}
      />,
    );
    fireEvent.click(screen.getByText('DeviceNetwork.Review'));
    fireEvent.click(await screen.findByRole('checkbox', { name: /DeviceNetwork.Fields.free/ }));
    expect(api.updateDefaultAIConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'DeviceNetwork.ApplySettings' }));
    await waitFor(() => {
      expect(api.updateDefaultAIConfig).toHaveBeenCalledWith({ default: model, free: current });
    });
    expect(window.service.deviceNetwork.dismissSettings).toHaveBeenCalledWith('phone', 'models');
  });

  it('selects only matching shortcuts within a provider and keeps local model assignments', async () => {
    vi.spyOn(document.body, 'addEventListener').mockImplementation(EventTarget.prototype.addEventListener.bind(document.body));
    const models = [{ modelId: 'one', name: 'Chat' }, { modelId: 'two', name: 'Vision' }];
    const catalog = ['east', 'west'].map(providerId => ({ providerId, name: providerId, models }));
    const { preference, externalAPI } = window.service;
    vi.mocked(externalAPI.updateDefaultAIConfig).mockClear();
    vi.mocked(preference.get).mockResolvedValueOnce({});
    vi.mocked(externalAPI.getAIConfig).mockResolvedValueOnce({});
    render(
      <DeviceSettingsTransfer peerId='phone' name='Phone' sharing disabled={false} pending={{ kind: 'models', choices: {}, catalog }} run={(_key, action) => action()} />,
    );
    fireEvent.click(screen.getByText('DeviceNetwork.Review'));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'DeviceNetwork.SelectAll' }));
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'chat' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'east' }));
    expect(screen.getByRole('checkbox', { name: 'DeviceNetwork.SelectMatches' })).toHaveAttribute('aria-checked', 'mixed');
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByRole('checkbox', { name: 'east' })).toHaveAttribute('aria-checked', 'mixed');
    fireEvent.click(screen.getByRole('button', { name: 'DeviceNetwork.ApplySettings' }));
    await waitFor(() => {
      expect(preference.set).toHaveBeenCalledWith('sharedModelShortcuts', { phone: ['["east","one"]'] });
    });
    expect(externalAPI.updateDefaultAIConfig).not.toHaveBeenCalled();
  });

  it('shares only on explicit pairing consent and lets a trusted peer be revoked', async () => {
    const network = window.service.deviceNetwork;
    vi.mocked(network.listPairingSessions).mockResolvedValueOnce([{
      remotePeerId: 'peer-win',
      remoteDeviceName: 'Windows',
      sessionId: 'session-win',
      direction: 'inbound',
      status: 'pending',
      confirmCode: '123456',
    } as PairingSession]);
    const device = { peerId: 'peer-win', displayName: 'Windows', trustMode: 'local-pairing', trusted: true, reachability: { state: 'offline' } } as Device;
    vi.mocked(network.listDevices).mockResolvedValueOnce([]).mockResolvedValueOnce([device, { ...device, peerId: 'cloud', trustMode: 'cloud-account' }]);
    vi.mocked(network.listModelSharingPeers).mockResolvedValueOnce([]).mockResolvedValueOnce(['peer-win']);
    render(<DeviceNetworkPanelItem />);
    const consent = await screen.findByRole('checkbox', { name: 'DeviceNetwork.ShareModels' });
    expect(consent).not.toBeChecked();
    fireEvent.click(consent);
    expect(network.setModelSharing).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'DeviceNetwork.AcceptPairing' }));
    const offline = await screen.findByRole('button', { name: /DeviceNetwork.Reachability.offline \(2\)/ });
    expect(screen.queryByText('DeviceNetwork.Sync')).toBeNull();
    fireEvent.click(offline);
    expect(screen.getAllByText('DeviceNetwork.Sync')).toHaveLength(2);
    const toggle = await screen.findByRole('switch', { name: 'DeviceNetwork.ShareModels' });
    expect(network.acceptPairing).toHaveBeenCalledBefore(vi.mocked(network.setModelSharing));
    expect(network.setModelSharing).toHaveBeenCalledWith('peer-win', true);
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(network.setModelSharing).toHaveBeenLastCalledWith('peer-win', false);
    });
  });
});
