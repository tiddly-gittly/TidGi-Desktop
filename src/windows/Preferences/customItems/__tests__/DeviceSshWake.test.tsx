import type { DirectoryDevice } from '@services/deviceNetwork/interface';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceDetails } from '../DeviceDetails';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const peer = { peerId: 'peer-1', displayName: 'Office', trusted: true, trustMode: 'local-pairing' } as DirectoryDevice;
const original = window.service;
const getSshTarget = vi.fn<(peerId: string) => Promise<string | undefined>>();
const setSshTarget = vi.fn<(peerId: string, target: string | undefined) => Promise<void>>();
const listSshTargets = vi.fn<() => Promise<string[]>>();
const refresh = vi.fn<() => Promise<void>>();

beforeEach(() => {
  vi.spyOn(document.body, 'addEventListener').mockImplementation(EventTarget.prototype.addEventListener.bind(document.body));
  const deviceNetwork = { ...original.deviceNetwork, getSshTarget, setSshTarget, listSshTargets };
  window.service = { ...original, deviceNetwork };
  getSshTarget.mockReset().mockResolvedValue(undefined);
  setSshTarget.mockReset().mockResolvedValue(undefined);
  listSshTargets.mockReset().mockResolvedValue(['Office', 'test-host']);
  refresh.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  window.service = original;
});

function open(device = peer, remote = true) {
  const view = render(<DeviceDetails device={device} report={remote ? {} : undefined} refresh={refresh} />);
  fireEvent.click(screen.getByRole('button', { name: 'DeviceNetwork.Details' }));
  return view;
}

const input = () => screen.findByRole('combobox', { name: 'DeviceNetwork.SshWake' });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

describe('local SSH wake-up in device details', () => {
  it.each(
    [
      ['this computer', peer, false],
      ['cloud', { ...peer, trustMode: 'cloud-account' }, true],
      ['untrusted', { ...peer, trusted: false }, true],
    ] as const,
  )('does not read or offer a target for %s', (_label, device, remote) => {
    open(device, remote);
    expect(screen.queryByText('DeviceNetwork.SshWake')).toBeNull();
    expect(getSshTarget).not.toHaveBeenCalled();
    expect(listSshTargets).not.toHaveBeenCalled();
    expect(setSshTarget).not.toHaveBeenCalled();
  });

  it('does not infer a target from a matching device name and saves only an explicit choice', async () => {
    open();
    const field = await input();
    expect(getSshTarget).toHaveBeenCalledExactlyOnceWith('peer-1');
    expect(field).toHaveValue('');
    expect(field).toHaveAttribute('placeholder', 'DeviceNetwork.SshWakeOff');
    expect(screen.getByText('DeviceNetwork.SshWakeHint')).toBeInTheDocument();
    expect(listSshTargets).not.toHaveBeenCalled();
    fireEvent.mouseDown(field);
    const option = await screen.findByRole('option', { name: 'test-host' });
    expect(field).toHaveValue('');
    fireEvent.click(option);
    expect(field).toHaveValue('test-host');
    expect(setSshTarget).not.toHaveBeenCalled();
    save();
    await waitFor(() => {
      expect(refresh).toHaveBeenCalledOnce();
    });
    expect(setSshTarget).toHaveBeenCalledExactlyOnceWith('peer-1', 'test-host');
  });

  it('shows an existing binding and explicitly disables it with undefined', async () => {
    getSshTarget.mockResolvedValue('previous');
    open();
    const field = await input();
    expect(field).toHaveValue('previous');
    fireEvent.mouseDown(field);
    fireEvent.click(await screen.findByRole('option', { name: 'DeviceNetwork.SshWakeOff' }));
    expect(field).toHaveValue('');
    save();
    await waitFor(() => {
      expect(setSshTarget).toHaveBeenCalledExactlyOnceWith('peer-1', undefined);
    });
  });

  it('allows manual edits without suggestions and keeps the draft on a redacted save failure', async () => {
    getSshTarget.mockResolvedValue('previous');
    listSshTargets.mockRejectedValue(new Error('internal details'));
    setSshTarget.mockRejectedValueOnce(new Error('internal details'));
    open();
    const field = await input();
    fireEvent.change(field, { target: { value: '  new-host  ' } });
    expect(await screen.findByText('DeviceNetwork.SshTargetsError')).toBeInTheDocument();
    fireEvent.keyDown(field, { key: 'Escape' });
    save();
    expect(await screen.findByText('DeviceNetwork.SshWakeSaveError')).toBeInTheDocument();
    expect(screen.queryByText(/internal details/)).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
    expect(field).toHaveValue('  new-host  ');
    save();
    await waitFor(() => {
      expect(refresh).toHaveBeenCalledOnce();
    });
    expect(setSshTarget).toHaveBeenLastCalledWith('peer-1', 'new-host');
  });

  it('does not overwrite an unreadable target when saving other settings', async () => {
    getSshTarget.mockRejectedValue(new Error('internal details'));
    open();
    expect(await screen.findByText('DeviceNetwork.SshWakeReadError')).toBeInTheDocument();
    expect(screen.queryByText(/internal details/)).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    save();
    await waitFor(() => {
      expect(refresh).toHaveBeenCalledOnce();
    });
    expect(setSshTarget).not.toHaveBeenCalled();
  });

  it('ignores a late read for a different peer with the same name and leaves unchanged bindings alone', async () => {
    const first = Promise.withResolvers<string>();
    getSshTarget.mockReturnValueOnce(first.promise).mockResolvedValueOnce('second-host');
    const view = open();
    view.rerender(<DeviceDetails device={{ ...peer, peerId: 'peer-2' }} report={{}} refresh={refresh} />);
    const field = await input();
    await act(async () => {
      first.resolve('first-host');
    });
    expect(field).toHaveValue('second-host');
    expect(getSshTarget).toHaveBeenLastCalledWith('peer-2');
    save();
    await waitFor(() => {
      expect(refresh).toHaveBeenCalledOnce();
    });
    expect(setSshTarget).not.toHaveBeenCalled();
  });
});
