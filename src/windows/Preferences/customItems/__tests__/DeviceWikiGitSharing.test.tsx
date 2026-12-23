import type { DirectoryDevice, WikiGitCandidate } from '@services/deviceNetwork/interface';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceDetails } from '../DeviceDetails';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const phone = { peerId: 'phone-1', displayName: 'Phone', trusted: true, trustMode: 'local-pairing' } as DirectoryDevice;
const listWikiGitCandidates = vi.fn<() => Promise<WikiGitCandidate[]>>();
const listWikiGitSharing = vi.fn<() => Promise<string[]>>();
const setWikiGitSharing = vi.fn<() => Promise<void>>();
const original = window.service;

beforeEach(() => {
  vi.spyOn(document.body, 'addEventListener').mockImplementation(EventTarget.prototype.addEventListener.bind(document.body));
  window.service = {
    ...original,
    deviceNetwork: { ...original.deviceNetwork, listWikiGitCandidates, listWikiGitSharing, setWikiGitSharing },
  };
  listWikiGitCandidates.mockReset().mockResolvedValue([{ id: 'notes', name: 'Notes' }]);
  listWikiGitSharing.mockReset().mockResolvedValue([]);
  setWikiGitSharing.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  window.service = original;
});

function details(device = phone, remote = true) {
  render(<DeviceDetails device={device} report={remote ? {} : undefined} refresh={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'DeviceNetwork.Details' }));
}

function openSharing() {
  details();
  fireEvent.click(screen.getByRole('button', { name: 'DeviceNetwork.WikiGit.Title' }));
}

describe('Wiki Git permissions in device details', () => {
  it.each(
    [
      ['this computer', phone, false],
      ['a cloud connection', { ...phone, trustMode: 'cloud-account' }, true],
      ['an untrusted peer', { ...phone, trusted: false }, true],
    ] as const,
  )('does not offer Git permissions for %s', (_label, device, remote) => {
    details(device, remote);
    expect(screen.queryByText('DeviceNetwork.WikiGit.Title')).toBeNull();
    expect(listWikiGitCandidates).not.toHaveBeenCalled();
  });

  it('searches a long list by name and ID, grants only on click and revokes for the selected connection', async () => {
    const choices = Array.from({ length: 180 }, (_, index) => ({ id: `id-${index}`, name: `Notes ${index}` }));
    listWikiGitCandidates.mockResolvedValue(choices);
    listWikiGitSharing.mockResolvedValue(['id-11']);
    openSharing();
    expect(screen.getByText('DeviceNetwork.WikiGit.Warning')).toBeInTheDocument();
    const search = await screen.findByRole('searchbox');
    expect(listWikiGitSharing).toHaveBeenCalledExactlyOnceWith('phone-1');
    fireEvent.change(search, { target: { value: '  nOTES 179 ' } });
    expect(screen.queryByText('Notes 11')).toBeNull();
    expect(setWikiGitSharing).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /WikiGit.Grant · Notes 179/ }));
    expect(await screen.findByRole('button', { name: /WikiGit.Revoke · Notes 179/ })).toBeEnabled();
    expect(setWikiGitSharing).toHaveBeenCalledExactlyOnceWith('phone-1', 'id-179', true);
    fireEvent.change(search, { target: { value: 'id-11' } });
    fireEvent.click(screen.getByRole('button', { name: /WikiGit.Revoke · Notes 11 ·/ }));
    await waitFor(() => {
      expect(setWikiGitSharing).toHaveBeenLastCalledWith('phone-1', 'id-11', false);
    });
    fireEvent.change(search, { target: { value: 'absent' } });
    expect(screen.getByText('DeviceNetwork.WikiGit.NoMatches')).toBeInTheDocument();
    expect(listWikiGitCandidates).toHaveBeenCalledOnce();
  });

  it('keeps the previous state on failure and allows revoking a stopped Wiki', async () => {
    listWikiGitSharing.mockResolvedValue(['stopped']);
    setWikiGitSharing.mockRejectedValueOnce(new Error('private/local/path'));
    openSharing();
    fireEvent.click(await screen.findByRole('button', { name: /WikiGit.Grant · Notes/ }));
    expect(await screen.findByText('DeviceNetwork.WikiGit.Error')).toBeInTheDocument();
    expect(screen.queryByText(/private\/local/)).toBeNull();
    expect(screen.getByRole('button', { name: /WikiGit.Grant · Notes/ })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /WikiGit.Revoke .*stopped/ }));
    await waitFor(() => {
      expect(screen.queryByText('stopped')).toBeNull();
    });
    expect(setWikiGitSharing).toHaveBeenLastCalledWith('phone-1', 'stopped', false);
  });

  it('does not guess that access is off when current grants cannot be loaded', async () => {
    listWikiGitSharing.mockRejectedValue(new Error('offline'));
    openSharing();
    expect(await screen.findByText('DeviceNetwork.WikiGit.Error')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /WikiGit.Grant/ })).toBeNull();
    expect(setWikiGitSharing).not.toHaveBeenCalled();
  });
});
