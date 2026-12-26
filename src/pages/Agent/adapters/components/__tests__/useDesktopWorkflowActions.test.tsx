import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Subject } from 'rxjs';
import { beforeAll, expect, it, vi } from 'vitest';
import { useDesktopWorkflowActions } from '../useDesktopWorkflowActions';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));

beforeAll(() => {
  // The shared setup stubs body listeners. MUI dialog events are delegated to its portal.
  const { addEventListener, removeEventListener } = document.body;
  document.body.addEventListener = HTMLElement.prototype.addEventListener;
  document.body.removeEventListener = HTMLElement.prototype.removeEventListener;
  return () => {
    Object.assign(document.body, { addEventListener, removeEventListener });
  };
});

function Composer() {
  const { actions, dialog } = useDesktopWorkflowActions('chat', 'persona', () => null);
  return (
    <>
      {actions.map(action => (
        <button
          key={action.id}
          type='button'
          onClick={() => {
            action.run('');
          }}
        >
          {action.label}
        </button>
      ))}
      {dialog}
    </>
  );
}

it('inherits a missing input, respects an empty override and only patches the latest conversation inputs', async () => {
  const { service, observables } = window;
  const getAgentDef = vi.fn().mockResolvedValue({ workflowInputs: { brief: 'Inherited', secret: 'Definition only' } });
  const metadata = { agentDefId: 'persona', contributions: { prompts: [] }, toolPolicy: { disabledTools: ['wikiSearch'] } };
  const getAgentMetadata = vi.fn()
    .mockResolvedValueOnce({ ...metadata, workflowInputs: { sibling: 'Old' } })
    .mockResolvedValueOnce({ ...metadata, workflowInputs: { sibling: 'Updated while editing' } })
    .mockResolvedValue({ ...metadata, workflowInputs: { brief: '' } });
  const updateAgent = vi.fn();
  const getConversationWorkflowCapabilities = async () => ({
    composerActions: [{ id: 'brief', kind: 'text', label: 'Workflow brief', fieldLabel: 'Brief' }],
  });
  Object.assign(window, {
    service: { agentDefinition: { getAgentDef }, agentInstance: { getConversationWorkflowCapabilities, getAgentMetadata, updateAgent } },
    observables: { agentDefinition: { workflowChanged$: new Subject<string>() } },
  });
  try {
    render(<Composer />);
    fireEvent.click(await screen.findByRole('button', { name: 'Workflow brief' }));
    const field = await screen.findByDisplayValue('Inherited');
    expect(getAgentDef).toHaveBeenCalledWith('persona', 'chat');
    fireEvent.change(field, { target: { value: 'My brief' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(updateAgent).toHaveBeenCalledExactlyOnceWith('chat', { workflowInputs: { sibling: 'Updated while editing', brief: 'My brief' } });
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Workflow brief' }));
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: 'Brief' })).toBeEnabled();
    });
    expect(screen.getByRole('textbox', { name: 'Brief' })).toHaveValue('');
    expect(getAgentDef).toHaveBeenCalledOnce();
  } finally {
    Object.assign(window, { service, observables });
  }
});
