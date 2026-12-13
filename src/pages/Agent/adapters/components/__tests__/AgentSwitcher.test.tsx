import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentSwitcher } from '../AgentSwitcher';

describe('AgentSwitcher', () => {
  beforeEach(() => {
    Object.assign(window.service, { agentDefinition: { getAgentDefs: vi.fn(() => new Promise(() => {})) } });
  });
  it('disables searchable selection while an agent response is active', () => {
    render(<AgentSwitcher currentAgentDefId='memeloop:general-assistant' disabled onSwitch={vi.fn()} />);
    expect(screen.getByRole('combobox')).toBeDisabled();
  });
  it('searches bundled profiles while persisted definitions load and selects by definition id', async () => {
    const user = userEvent.setup();
    const onSwitch = vi.fn();
    render(<AgentSwitcher currentAgentDefId='memeloop:general-assistant' onSwitch={onSwitch} />);
    const input = screen.getByRole('combobox');
    await user.clear(input);
    await user.type(input, 'code');
    const option = await screen.findByTestId('agent-switcher-option-memeloop:code-assistant');
    expect(option).toBeVisible();
    await user.keyboard('{Enter}');
    expect(onSwitch).toHaveBeenCalledWith('memeloop:code-assistant');
  });
  it('keeps an unknown actual binding visible and does not silently choose the first profile', () => {
    render(<AgentSwitcher currentAgentDefId='custom-remote' onSwitch={vi.fn()} />);
    expect(screen.getByRole('combobox')).toHaveValue('custom-remote');
    fireEvent.focus(screen.getByRole('combobox'));
  });
});
