import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '@services/theme/defaultTheme';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AIAgent, clearAgentDatabase } from '../AIAgent';

describe('AIAgent database recovery', () => {
  const deleteDatabase = vi.fn();

  beforeEach(() => {
    // The shared jsdom setup stubs body listeners, which React needs for MUI dialog portals.
    document.body.addEventListener = EventTarget.prototype.addEventListener;
    document.body.removeEventListener = EventTarget.prototype.removeEventListener;
    deleteDatabase.mockReset();
    deleteDatabase.mockResolvedValue(undefined);
    if (!('database' in window.service)) {
      (window.service as Record<string, unknown>).database = {};
    }
    Object.defineProperty(window.service.database, 'getDatabaseInfo', {
      value: vi.fn().mockResolvedValue({ exists: true, size: 86_016 }),
      configurable: true,
    });
    Object.defineProperty(window.service.database, 'getDatabasePath', {
      value: vi.fn().mockResolvedValue('C:\\userData\\cache-database\\meme-loop-cache.db'),
      configurable: true,
    });
    Object.defineProperty(window.service.database, 'deleteDatabase', {
      value: deleteDatabase,
      configurable: true,
      writable: true,
    });
    if (!('agentInstance' in window.service)) {
      (window.service as Record<string, unknown>).agentInstance = {};
    }
    Object.defineProperty(window.service.agentInstance, 'listScheduledTasks', {
      value: vi.fn().mockResolvedValue([]),
      configurable: true,
    });
    Object.defineProperty(window.service.agentInstance, 'getAgents', {
      value: vi.fn().mockResolvedValue([]),
      configurable: true,
    });
    if (!('agentDefinition' in window.service)) {
      (window.service as Record<string, unknown>).agentDefinition = {};
    }
    Object.defineProperty(window.service.agentDefinition, 'getAgentDefs', {
      value: vi.fn().mockResolvedValue([]),
      configurable: true,
    });
  });

  it('keeps the shared scheduled-task editor reachable through stable controls', async () => {
    render(
      <ThemeProvider theme={lightTheme}>
        <AIAgent sectionRef={React.createRef()} onNeedsRestart={vi.fn()} />
      </ThemeProvider>,
    );

    fireEvent.click(await screen.findByTestId('scheduled-task-add-button'));

    expect(await screen.findByTestId('scheduled-task-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('scheduled-task-cancel-button')).toBeInTheDocument();
  });

  it('keeps the Agent cache cleanup control available while Agent services are unavailable', async () => {
    const onNeedsRestart = vi.fn();
    render(
      <ThemeProvider theme={lightTheme}>
        <AIAgent sectionRef={React.createRef()} onNeedsRestart={onNeedsRestart} />
      </ThemeProvider>,
    );

    expect(await screen.findByText('Preference.DeleteAgentDatabase')).toBeInTheDocument();
  });

  it('places Delete before Cancel and defaults Enter to Cancel without deleting conversations', async () => {
    const user = userEvent.setup();
    const onNeedsRestart = vi.fn();
    render(
      <ThemeProvider theme={lightTheme}>
        <AIAgent sectionRef={React.createRef()} onNeedsRestart={onNeedsRestart} />
      </ThemeProvider>,
    );

    await user.click(screen.getByText('Preference.DeleteAgentDatabase'));
    const dialog = await screen.findByRole('dialog');
    const [deleteButton, cancelButton] = within(dialog).getAllByRole('button');
    expect(deleteButton).toHaveAccessibleName('Delete');
    expect(cancelButton).toHaveAccessibleName('Cancel');
    expect(cancelButton).toHaveFocus();

    await user.keyboard('{Enter}');
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(onNeedsRestart).not.toHaveBeenCalled();
  });

  it('requests a restart after deleting the Agent cache', async () => {
    const onNeedsRestart = vi.fn();

    await clearAgentDatabase({ deleteDatabase }, onNeedsRestart);

    expect(deleteDatabase).toHaveBeenCalledOnce();
    expect(deleteDatabase).toHaveBeenCalledWith('meme-loop');
    expect(onNeedsRestart).toHaveBeenCalledOnce();
  });
});
