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
  it('keeps the bound assistant visible but excludes scoped targets from the prompt editor', async () => {
    Object.assign(window.service.agentDefinition, {
      getAgentDefs: async () => [
        { id: 'current', name: 'Current', metadata: { workspaceId: 'a' } },
        { id: 'other', name: 'Other', metadata: { workspaceName: 'Other Wiki' } },
        { id: 'default', name: 'Default' },
      ],
    });
    const user = userEvent.setup();
    render(<AgentSwitcher currentAgentDefId='current' onSwitch={vi.fn()} />);
    await screen.findByDisplayValue('Current');
    await user.click(screen.getByRole('combobox'));
    expect(await screen.findByTestId('agent-switcher-option-default')).toBeVisible();
    expect(screen.queryByTestId('agent-switcher-option-other')).toBeNull();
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
