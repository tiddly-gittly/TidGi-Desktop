import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentWorkflowPreferences } from '../components/AgentWorkflowPreferences';

describe('Agent workflow preferences', () => {
  beforeEach(() => {
    // Global setup stubs body listeners; MUI renders the dialog into a portal.
    document.body.addEventListener = EventTarget.prototype.addEventListener;
    document.body.removeEventListener = EventTarget.prototype.removeEventListener;
  });

  it('renders script fields, keeps unsupported requirements hidden, and persists percent values under the workflow id', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    Object.assign(window.service, {
      preference: { get: vi.fn().mockResolvedValue({ other: { threshold: 0.6 } }), set: save },
      agentInstance: {
        listAgentWorkflows: vi.fn().mockResolvedValue([{
          workflowId: 'profile:demo',
          name: 'My workflow.mjs',
          agents: ['Fixture assistant'],
          sendModes: [{ id: 'queue', label: 'Custom queue' }, { id: 'alternative', label: 'Other' }],
          settings: {
            threshold: { type: 'number', label: 'My threshold', default: 0.85, format: 'percent' },
            noteHandoff: { type: 'boolean', label: 'Requires wiki', requires: 'knowledge.readWrite' },
          },
        }, {
          workflowId: 'legacy:agent-tool-loop',
          name: 'No settings',
          agents: ['Empty legacy group'],
        }, {
          workflowId: 'profile:unavailable',
          name: 'No supported options',
          agents: ['Empty unsupported group'],
          settings: { noteHandoff: { type: 'boolean', label: 'Requires wiki', requires: 'knowledge.readWrite' } },
        }]),
      },
      workspace: { getWorkspacesAsList: vi.fn().mockResolvedValue([]) },
      externalAPI: { getAIConfig: vi.fn().mockResolvedValue({}), getProviderAccounts: vi.fn().mockResolvedValue([]) },
    });
    render(<AgentWorkflowPreferences />);
    fireEvent.click(screen.getByTestId('agent-workflow-preferences'));
    fireEvent.click(await screen.findByText('My workflow'));
    expect(await screen.findByText('Custom queue')).toBeInTheDocument();
    expect(screen.queryByText('Requires wiki')).not.toBeInTheDocument();
    expect(screen.queryByText(/Empty .* group/)).not.toBeInTheDocument();
    const input = await screen.findByRole('spinbutton');
    expect(input).toHaveValue(85);
    fireEvent.change(input, { target: { value: '72' } });
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith('agentWorkflowSettings', { other: { threshold: 0.6 }, 'profile:demo': { threshold: 0.72 } });
    });
  });

  it.each(['free', 'default'])('shows the %s model name and searches same-name workspaces without rendering their IDs', async role => {
    const user = userEvent.setup();
    const save = vi.fn().mockResolvedValue(undefined);
    const workflowId = 'builtin:agent-tool-loop/default';
    Object.assign(window.service, {
      preference: { get: vi.fn().mockResolvedValue({ [workflowId]: { noteHandoff: true, knowledgeWorkspaceId: 'sleeping' } }), set: save },
      agentInstance: {
        listAgentWorkflows: vi.fn().mockResolvedValue([{
          workflowId,
          agents: ['Helper'],
          knowledgeAvailable: true,
          settings: {
            manualModel: { type: 'model', label: 'Model', default: 'free' },
            noteHandoff: { type: 'boolean', label: 'Use wiki', requires: 'knowledge.readWrite' },
            knowledgeWorkspaceId: { type: 'select', label: 'Raw workspace ID', requires: 'knowledge.readWrite' },
          },
        }]),
      },
      workspace: {
        getWorkspacesAsList: vi.fn().mockResolvedValue([
          { id: 'workspace-secret-1', name: 'Team', wikiFolderLocation: 'wiki/projects' },
          { id: 'workspace-secret-2', name: 'Team', wikiFolderLocation: 'wiki/research' },
          { id: 'sleeping', name: 'Research', wikiFolderLocation: 'wiki/sleeping', hibernated: true },
          { id: 'html', name: 'Research', wikiFolderLocation: 'wiki/html', workspaceType: 'html' },
        ]),
      },
      externalAPI: {
        getAIConfig: vi.fn().mockResolvedValue({ [role]: { providerId: 'opaque-provider', modelId: 'opaque-model' } }),
        getProviderAccounts: vi.fn().mockResolvedValue([{
          providerId: 'opaque-provider',
          models: [{ modelId: 'opaque-model', wireModelId: 'vendor/small' }],
          catalogProvider: { models: [{ id: 'vendor/small', name: 'Tiny Helper' }] },
        }]),
      },
    });
    render(<AgentWorkflowPreferences />);
    fireEvent.click(screen.getByTestId('agent-workflow-preferences'));
    expect(await screen.findByText(/Tiny Helper/)).toHaveTextContent(role === 'free' ? 'Workflow.TitleModel' : 'Workflow.DefaultModelFallback');
    expect(screen.queryByText(/opaque-/)).not.toBeInTheDocument();
    expect(screen.queryByText('Raw workspace ID')).not.toBeInTheDocument();
    expect(screen.getByText('Workflow.WorkspaceHint')).toBeInTheDocument();
    const input = screen.getByRole('combobox', { name: /Workflow.Workspace/ });
    expect(input).toHaveValue('');
    await user.type(input, 'research');
    const match = await screen.findByRole('option', { name: /Team.*research/ });
    expect(match).not.toHaveTextContent('workspace-secret');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    await user.click(match);
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith('agentWorkflowSettings', { [workflowId]: { noteHandoff: true, knowledgeWorkspaceId: 'workspace-secret-2' } });
    });
  });
});
