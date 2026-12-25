import { defaultPreferences } from '@services/preferences/defaultPreferences';
import { devicesSection } from '@services/preferences/definitions/devices';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerCustomSections } from '../../registerCustomSections';
import { SectionRenderer } from '../../SchemaRenderer';

const set = vi.fn();
const clear = vi.fn();

beforeEach(() => {
  set.mockReset();
  clear.mockReset();
  // The shared window mock stubs body listeners, including MUI's dialog portal.
  document.body.addEventListener = EventTarget.prototype.addEventListener;
  document.body.removeEventListener = EventTarget.prototype.removeEventListener;
  Object.assign(window.service, { preference: { set }, agentInstance: { clearAgentAttachmentCache: clear } });
  registerCustomSections();
  const items = devicesSection.items.filter(item => item.type !== 'custom' || item.componentId !== 'devices.pairing');
  render(
    <SectionRenderer
      preference={defaultPreferences}
      section={{ ...devicesSection, items }}
      sectionRef={createRef()}
      platform='win32'
      onNeedsRestart={vi.fn()}
      renderAllItems
    />,
  );
});

describe('Devices & Sharing attachment settings', () => {
  it('defaults to opt-in downloads and commits only a finished valid size', async () => {
    const user = userEvent.setup();
    const toggle = screen.getByRole('switch');
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    expect(set).toHaveBeenCalledWith('autoDownloadConversationAttachments', true);
    set.mockClear();
    const limit = screen.getByRole('spinbutton', { name: 'Preference.AttachmentCacheLimitGiB' });
    expect(limit).toHaveValue(10);
    await user.clear(limit);
    await user.type(limit, '0');
    await user.tab();
    expect(set).not.toHaveBeenCalled();
    expect(limit).toHaveValue(10);
    await user.clear(limit);
    await user.type(limit, '25');
    expect(set).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(set).toHaveBeenCalledExactlyOnceWith('attachmentCacheLimitGiB', 25);
  });

  it('requires confirmation and sends no paths or exclusions to the host', async () => {
    clear.mockResolvedValue({ removedCount: 2, removedBytes: 1234 });
    const action = screen.getByRole('button', { name: /Preference.ClearAttachmentCache/ });
    fireEvent.click(action);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(clear).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    fireEvent.click(action);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Preference.ClearAttachmentCache' }));
    expect(clear).toHaveBeenCalledExactlyOnceWith();
    expect(await screen.findByText('Preference.AttachmentCacheCleared')).toBeInTheDocument();
  });

  it('reports a failed cleanup without exposing local error details', async () => {
    clear.mockRejectedValue(new Error('private path'));
    fireEvent.click(screen.getByRole('button', { name: /Preference.ClearAttachmentCache/ }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Preference.ClearAttachmentCache' }));
    expect(await screen.findByText('Preference.ClearAttachmentCacheFailed')).toBeInTheDocument();
    expect(screen.queryByText('private path')).toBeNull();
  });
});
