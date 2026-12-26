import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { PromptEditor } from '../components/PromptEditor';

describe('Persona prompt sources', () => {
  it('reveals the requested nested slot even when IDs coincide and edits only that slot', async () => {
    const tree = (text: string) => [{ id: 'group', children: [{ id: 'item', text }, { id: 'sibling', text: 'Keep' }] }];
    const definition = {
      id: 'example',
      name: 'Example',
      description: '',
      contributions: { prompts: tree('Main'), promptTrees: { review: tree('Review'), other: tree('Other') } },
    };
    const config = {
      contributions: { settings: { thorough: true }, promptTrees: { summary: [] } },
      toolPolicy: { disabledTools: ['wikiSearch'] },
      workflowInputs: { brief: 'Keep' },
    };
    const onChange = vi.fn();
    const onFieldReveal = vi.fn();
    const path = ['promptTrees', 'review', 'group', 'item'];
    render(<PromptEditor config={config} definition={definition} onChange={onChange} formFieldsToScrollTo={path} onFieldReveal={onFieldReveal} />);
    await waitFor(() => {
      expect(onFieldReveal).toHaveBeenCalledExactlyOnceWith(path);
    });
    const field = await screen.findByDisplayValue('Review');
    expect(field.closest('[data-prompt-slot]')).toHaveAttribute('data-prompt-slot', 'review');
    expect(document.activeElement?.closest('[data-prompt-slot]')).toHaveAttribute('data-prompt-slot', 'review');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: 'Edited' } });
    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith({
        ...config,
        contributions: { ...config.contributions, promptTrees: { summary: [], review: tree('Edited') } },
      });
    });
    expect(definition.contributions.promptTrees.review).toEqual(tree('Review'));
  });
});
