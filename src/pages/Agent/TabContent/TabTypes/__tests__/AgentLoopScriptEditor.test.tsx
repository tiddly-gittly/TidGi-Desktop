import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AgentDefinition } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';

import { AgentLoopScriptEditor } from '../AgentLoopScriptEditor';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const definition: AgentDefinition = {
  id: 'scripted-agent',
  name: 'Scripted agent',
  description: 'Scripted agent',
  version: '1',
  workflow: { kind: 'source', source: 'export default function run(ctx) { ctx.finish("first"); }' },
};

describe('AgentLoopScriptEditor', () => {
  it('keeps source edits local until the explicit save action', async () => {
    const onSave = vi.fn(async () => {});
    const reviewer: AgentDefinition = { ...definition, workflow: { kind: 'builtin', id: 'builtin:agent-agent-loop/quality-gate' } };
    render(<AgentLoopScriptEditor definition={reviewer} onSave={onSave} />);
    expect(screen.getByRole('heading', { name: 'Workflow.Label' })).toBeVisible();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    const source = 'export default function run(ctx) { ctx.finish("edited"); }';
    fireEvent.change(screen.getByLabelText('LoopScript.Source'), { target: { value: source } });
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'LoopScript.Save' }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        source,
        expect.objectContaining({
          workers: ['memeloop:general-assistant'],
          reviewers: ['memeloop:general-assistant'],
        }),
      );
    });
    expect(await screen.findByText('LoopScript.Saved')).toBeVisible();
  });

  it('preserves existing workflow metadata and rejects non-object settings before saving', async () => {
    const onSave = vi.fn(async () => {});
    const metadata = { workers: ['writer'], reviewers: ['reviewer'], maxIterations: 2, custom: { enabled: true } };
    render(<AgentLoopScriptEditor definition={{ ...definition, metadata }} onSave={onSave} />);
    const field = screen.getByLabelText('LoopScript.Metadata');
    expect(field).toHaveValue(JSON.stringify(metadata, null, 2));
    const save = screen.getByRole('button', { name: 'LoopScript.Save' });
    expect(screen.getByTestId('workflow-save')).toBe(save);
    for (const value of ['{', 'null', '[]']) {
      fireEvent.change(field, { target: { value } });
      fireEvent.click(save);
      expect(screen.getByRole('alert')).toHaveTextContent('LoopScript.InvalidMetadata');
      expect(screen.queryByTestId('workflow-save-success')).toBeNull();
      expect(onSave).not.toHaveBeenCalled();
    }
    fireEvent.change(field, { target: { value: JSON.stringify(metadata) } });
    fireEvent.click(save);
    expect(await screen.findByTestId('workflow-save-success')).toHaveTextContent('LoopScript.Saved');
    expect(onSave).toHaveBeenCalledWith(expect.any(String), metadata);
  });

  it('shows a failed save and retains the source for another attempt', async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error('Storage unavailable')).mockResolvedValueOnce(undefined);
    render(<AgentLoopScriptEditor definition={definition} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'LoopScript.Save' }));
    expect(await screen.findByText('Storage unavailable')).toBeVisible();
    expect(screen.getByLabelText('LoopScript.Source')).toHaveValue(definition.workflow?.kind === 'source' ? definition.workflow.source : '');
    expect(onSave).toHaveBeenCalledWith(expect.any(String), {});
    fireEvent.click(screen.getByRole('button', { name: 'LoopScript.Save' }));
    expect(await screen.findByText('LoopScript.Saved')).toBeVisible();
    expect(screen.queryByText('Storage unavailable')).toBeNull();
  });
});
