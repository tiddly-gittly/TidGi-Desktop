import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DefaultAgentConversationPreference } from '../components/DefaultAgentConversationPreference';
const preference = vi.hoisted(() => ({ mainAgentConversationId: 'existing' }));
vi.mock('@services/preferences/hooks', () => ({ usePreferenceObservable: () => preference }));
const save = vi.fn();
const getAgents = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  // Global setup stubs body listeners; restore them for MUI portal option events.
  document.body.addEventListener = EventTarget.prototype.addEventListener;
  document.body.removeEventListener = EventTarget.prototype.removeEventListener;
  preference.mainAgentConversationId = 'existing';
  save.mockResolvedValue(undefined);
  getAgents.mockImplementation(async (_page: number, _size: number, { searchName }: { searchName: string }) =>
    searchName === 'Readable' ? [{ id: 'chosen', name: 'Readable chosen title' }] : []
  );
  Object.assign(window.service, {
    preference: { set: save },
    agentInstance: {
      getAgents,
      getAgentMetadata: vi.fn().mockResolvedValue({ id: 'existing', name: 'Current readable title' }),
    },
  });
});
describe('device default conversation setting', () => {
  it('shows the saved title and lets the user select a result by title', async () => {
    render(<DefaultAgentConversationPreference />);
    const input = screen.getByRole('combobox');
    await waitFor(() => expect(input).toHaveValue('Current readable title'));
    const user = userEvent.setup();
    await user.clear(input);
    await user.type(input, 'Readable');
    await user.click(await screen.findByRole('option', { name: /Readable chosen title/ }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith('mainAgentConversationId', 'chosen');
    });
    expect(getAgents).toHaveBeenCalledWith(1, 50, { searchName: 'Readable' });
  });
  it('clears the local preference to open fresh conversations', async () => {
    render(<DefaultAgentConversationPreference />);
    fireEvent.click(screen.getByRole('button', { name: 'Preference.DefaultConversationClear' }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith('mainAgentConversationId', '');
    });
  });
});
