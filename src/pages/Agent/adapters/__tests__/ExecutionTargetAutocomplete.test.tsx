import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ExecutionTargetAutocomplete } from '../components/ExecutionTargetAutocomplete';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const local = { value: { kind: 'local' }, label: 'This device' } as const;
const remote = { value: { kind: 'remote', peerId: 'peer-b' }, label: 'Laptop', description: 'Desktop · Online' } as const;

describe('ExecutionTargetAutocomplete', () => {
  it.each(['peer-b', 'online', 'laptop'])('selects a device by keyboard after searching %s', async query => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<ExecutionTargetAutocomplete targets={[local, remote]} active={local.value} disabled={false} onChange={onChange} />);
    const input = screen.getByRole('combobox');
    expect(input).toHaveValue('This device');
    await user.tab();
    await user.keyboard(`{Control>}a{/Control}${query}`);
    const option = await screen.findByRole('option');
    expect(option).toHaveTextContent('Laptop');
    expect(option).not.toHaveTextContent('peer-b');
    expect(option).toHaveAttribute('title', 'peer-b');
    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith(remote.value);
  });

  it('shows the local-only selection and preserves a missing active peer while locked', () => {
    const props = { targets: [local], disabled: true, onChange: vi.fn() };
    const view = render(<ExecutionTargetAutocomplete {...props} active={local.value} />);
    expect(screen.getByRole('combobox')).toHaveValue('This device');
    view.rerender(<ExecutionTargetAutocomplete {...props} active={remote.value} />);
    expect(screen.getByRole('combobox')).toHaveValue('peer-b');
    expect(screen.getByRole('combobox')).toBeDisabled();
  });
});
