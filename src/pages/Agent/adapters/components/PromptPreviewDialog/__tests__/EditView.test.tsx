import { act, fireEvent, render, screen } from '@testing-library/react';
import type { PromptPreviewController, PromptPreviewDialogState } from 'memeloop';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EditView } from '../EditView';

vi.mock('@/helpers/monacoConfig', () => ({ initMonacoEditor: vi.fn() }));
vi.mock('@monaco-editor/react', () => ({
  default: ({ value, onChange }: { value: string; onChange(text: string): void }) => (
    <textarea
      aria-label='json'
      value={value}
      onChange={event => {
        onChange(event.target.value);
      }}
    />
  ),
}));

vi.mock('../../AgentSwitcher', () => ({
  AgentSwitcher: ({ onSwitch, disabled }: { onSwitch(id: string): void; disabled?: boolean }) => (
    <button
      type='button'
      data-testid='switch-assistant'
      disabled={disabled}
      onClick={() => {
        onSwitch('new-definition');
      }}
    >
      Switch
    </button>
  ),
}));

vi.mock('@memeloop/react-ui/agent/prompts', () => ({
  PromptTreeEditor: (
    { formFieldsToScrollTo, onChange, onFieldReveal }: {
      formFieldsToScrollTo?: string[];
      onChange?(value: unknown): void;
      onFieldReveal?(path: string[]): void;
    },
  ) => (
    <div data-testid='prompt-config-form'>
      <button
        type='button'
        data-testid='reveal-selection'
        onClick={() => onFieldReveal?.(formFieldsToScrollTo ?? [])}
      >
        reveal
      </button>
      <button
        type='button'
        data-testid='initialize-defaults'
        onClick={() => onChange?.({ prompts: [{ id: 'system', text: 'inherited', enabled: true }] })}
      >
        initialize
      </button>
      <button
        type='button'
        data-testid='edit-prompt'
        onClick={() => onChange?.({ prompts: [{ id: 'system', text: 'latest template' }] })}
      >
        edit
      </button>
      <button type='button' data-testid='revert-prompt' onClick={() => onChange?.({ prompts: [] })}>
        revert
      </button>
    </div>
  ),
}));

describe('EditView tree selection', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('binds the selected tree path to the shared form reveal primitive', () => {
    const controller = {
      setFormFieldsToScrollTo: vi.fn(),
      generate: vi.fn(),
    } as unknown as PromptPreviewController;

    render(
      <EditView
        isFullScreen={false}
        inputText=''
        agentId='conversation-1'
        state={previewState({ formFieldsToScrollTo: ['prompts', 'system'] })}
        controller={controller}
        personaConfigLoading={false}
        personaConfig={{ contributions: { prompts: [{ id: 'system' }] } }}
        setDesktopAgentConfig={vi.fn()}
        handlerSchema={{ type: 'object' }}
        persistDesktopAgentConfig={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('reveal-selection'));
    expect(controller.setFormFieldsToScrollTo).toHaveBeenCalledWith([]);
  });

  it('does not autosave schema defaults as a custom conversation template', async () => {
    vi.useFakeTimers();
    const persist = vi.fn();
    const setConfig = vi.fn();
    render(
      <EditView
        isFullScreen={false}
        inputText=''
        agentId='conversation-1'
        state={previewState()}
        controller={{ generate: vi.fn(), setFormFieldsToScrollTo: vi.fn() } as unknown as PromptPreviewController}
        personaConfigLoading={false}
        personaConfig={{ contributions: { prompts: [{ id: 'system', text: 'inherited' }] }, toolPolicy: { allowedTools: ['wikiSearch'] } }}
        setDesktopAgentConfig={setConfig}
        handlerSchema={{}}
        persistDesktopAgentConfig={persist}
      />,
    );
    fireEvent.click(screen.getByTestId('initialize-defaults'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(persist).not.toHaveBeenCalled();
    expect(setConfig).not.toHaveBeenCalled();
  });

  it('keeps a local draft until explicit save, then persists before refreshing the next request', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const persist = vi.fn(async () => {
      order.push('persist');
    });
    const controller = {
      setFormFieldsToScrollTo: vi.fn(),
      generate: vi.fn(async () => {
        order.push('preview');
        return null;
      }),
    } as unknown as PromptPreviewController;

    render(
      <EditView
        isFullScreen={false}
        inputText='current turn'
        agentId='conversation-1'
        state={previewState()}
        controller={controller}
        personaConfigLoading={false}
        personaConfig={{ contributions: { prompts: [] } }}
        setDesktopAgentConfig={vi.fn()}
        handlerSchema={{ type: 'object' }}
        persistDesktopAgentConfig={persist}
      />,
    );

    fireEvent.click(screen.getByTestId('edit-prompt'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(order).toEqual([]);
    expect(screen.queryByRole('checkbox', { name: 'Prompt.CompactBeforeApply' })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Prompt.Apply' }));
    });

    expect(order).toEqual(['persist', 'preview']);
    expect(controller.generate).toHaveBeenCalledWith(
      { prompts: [{ id: 'system', text: 'latest template' }] },
      'conversation-1',
      'current turn',
    );
  });

  it('requires saving or discarding a draft before switching personas', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const persist = vi.fn(async () => {
      order.push('persist-old');
    });
    const switchAssistant = vi.fn(async () => {
      order.push('switch');
    });
    render(
      <EditView
        isFullScreen={false}
        inputText='draft'
        agentId='same-conversation'
        agentDefinitionId='old-definition'
        onSwitchAssistant={switchAssistant}
        state={previewState()}
        controller={{
          generate: vi.fn(async () => {
            order.push('preview-old');
          }),
          setFormFieldsToScrollTo: vi.fn(),
        } as unknown as PromptPreviewController}
        personaConfigLoading={false}
        personaConfig={{ contributions: { prompts: [] } }}
        setDesktopAgentConfig={vi.fn()}
        handlerSchema={{}}
        persistDesktopAgentConfig={persist}
      />,
    );
    fireEvent.click(screen.getByTestId('edit-prompt'));
    expect(screen.getByTestId('switch-assistant')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Prompt.Discard' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('switch-assistant'));
    });
    expect(order).toEqual(['switch']);
    expect(switchAssistant).toHaveBeenCalledWith('new-definition');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(persist).not.toHaveBeenCalled();
  });

  it('keeps the current persona and the draft if saving fails', async () => {
    vi.useFakeTimers();
    const switchAssistant = vi.fn();
    render(
      <EditView
        isFullScreen={false}
        inputText=''
        agentId='same-conversation'
        agentDefinitionId='old-definition'
        onSwitchAssistant={switchAssistant}
        state={previewState()}
        controller={{ generate: vi.fn(), setFormFieldsToScrollTo: vi.fn() } as unknown as PromptPreviewController}
        personaConfigLoading={false}
        personaConfig={{ contributions: { prompts: [] } }}
        setDesktopAgentConfig={vi.fn()}
        handlerSchema={{}}
        persistDesktopAgentConfig={vi.fn().mockRejectedValue(new Error('disk unavailable'))}
      />,
    );
    fireEvent.click(screen.getByTestId('edit-prompt'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Prompt.Apply' }));
    });
    expect(screen.getByTestId('switch-assistant')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Prompt.Apply' })).toBeEnabled();
    expect(switchAssistant).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('disk unavailable');
  });

  it('does not implicitly apply a draft when the independent window closes', async () => {
    vi.useFakeTimers();
    const persist = vi.fn();
    const rendered = render(
      <EditView
        isFullScreen={false}
        inputText=''
        agentId='conversation-1'
        state={previewState()}
        controller={{ generate: vi.fn(), setFormFieldsToScrollTo: vi.fn() } as unknown as PromptPreviewController}
        personaConfigLoading={false}
        personaConfig={{ contributions: { prompts: [] } }}
        setDesktopAgentConfig={vi.fn()}
        handlerSchema={{ type: 'object' }}
        persistDesktopAgentConfig={persist}
      />,
    );

    fireEvent.click(screen.getByTestId('edit-prompt'));
    rendered.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(persist).not.toHaveBeenCalled();
  });

  it('does not replace a historical request when an earlier edit finishes saving', async () => {
    vi.useFakeTimers();
    const saved = Promise.withResolvers<undefined>();
    const persist = vi.fn(() => saved.promise);
    const generate = vi.fn();
    const rendered = render(
      <EditView
        isFullScreen={false}
        inputText='draft'
        agentId='conversation-1'
        state={previewState()}
        controller={{ generate } as unknown as PromptPreviewController}
        personaConfigLoading={false}
        personaConfig={{ contributions: { prompts: [] } }}
        setDesktopAgentConfig={vi.fn()}
        handlerSchema={{}}
        persistDesktopAgentConfig={persist}
      />,
    );
    fireEvent.click(screen.getByTestId('edit-prompt'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Prompt.Apply' }));
    });
    expect(persist).toHaveBeenCalledOnce();
    rendered.unmount();
    await act(async () => {
      saved.resolve(undefined);
      await saved.promise;
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it('waits for the host to compact and apply, with no early update or plain-save fallback even on retry', async () => {
    const handoff = Promise.withResolvers<undefined>();
    const compact = vi.fn().mockRejectedValueOnce(new Error('handoff failed')).mockReturnValueOnce(handoff.promise);
    const persist = vi.fn();
    const applied = vi.fn();
    const generate = vi.fn();
    render(
      <EditView
        isFullScreen={false}
        inputText=''
        agentId='conversation'
        state={previewState()}
        controller={{ generate } as unknown as PromptPreviewController}
        personaConfigLoading={false}
        personaConfig={{ contributions: { prompts: [] } }}
        setDesktopAgentConfig={applied}
        handlerSchema={{}}
        persistDesktopAgentConfig={persist}
        compactAndPersistConfig={compact}
      />,
    );
    fireEvent.click(screen.getByTestId('edit-prompt'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Prompt.CompactBeforeApply' }));
    const apply = screen.getByRole('button', { name: 'Prompt.Apply' });
    fireEvent.click(apply);
    expect(await screen.findByRole('alert')).toHaveTextContent('handoff failed');
    expect(screen.getByRole('checkbox', { name: 'Prompt.CompactBeforeApply' })).toBeChecked();
    fireEvent.click(apply);
    expect(apply).toBeDisabled();
    expect(applied).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    await act(async () => {
      handoff.resolve(undefined);
      await handoff.promise;
    });
    expect(compact).toHaveBeenCalledTimes(2);
    expect(compact).toHaveBeenLastCalledWith({ contributions: { prompts: [{ id: 'system', text: 'latest template' }] } });
    expect(applied).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledOnce();
    expect(persist).not.toHaveBeenCalled();
  });

  it('uses real tool group IDs, including updateConversationIdentity and previously disabled groups', async () => {
    const persist = vi.fn();
    const config = {
      contributions: { prompts: [] },
      toolPolicy: {
        disabledTools: ['custom-group', 'updateConversationIdentity'],
        options: { wikiSearch: { sourceType: 'custom-wiki' } },
      },
      workflowInputs: { notes: 'kept' },
    };
    render(
      <EditView
        isFullScreen={false}
        inputText=''
        agentId='conversation'
        state={previewState()}
        controller={{ generate: vi.fn() } as unknown as PromptPreviewController}
        personaConfigLoading={false}
        personaConfig={config}
        definition={{
          id: 'persona',
          name: 'Assistant',
          description: '',
          toolPolicy: { allowedTools: ['conversation_send', 'wikiSearch', 'updateConversationIdentity', 'blocked'], disabledTools: ['blocked'] },
        }}
        setDesktopAgentConfig={vi.fn()}
        handlerSchema={{}}
        persistDesktopAgentConfig={persist}
      />,
    );
    const checkbox = (name: string) => screen.getByRole('checkbox', { name });
    expect(checkbox('custom-group')).not.toBeChecked();
    expect(checkbox('updateConversationIdentity')).not.toBeChecked();
    expect(checkbox('conversation_send')).toBeChecked();
    expect(checkbox('wikiSearch')).toBeChecked();
    expect(checkbox('blocked')).not.toBeChecked();
    expect(checkbox('blocked')).toBeDisabled();
    expect(checkbox('custom-group')).toBeDisabled();
    expect(screen.queryByText('fullReplacement')).toBeNull();
    fireEvent.click(checkbox('updateConversationIdentity'));
    fireEvent.click(checkbox('wikiSearch'));
    fireEvent.click(screen.getByTestId('edit-prompt'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Prompt.Apply' }));
    });
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({
      toolPolicy: { ...config.toolPolicy, disabledTools: ['custom-group', 'wikiSearch'] },
      workflowInputs: { notes: 'kept' },
      contributions: { prompts: [{ id: 'system', text: 'latest template' }] },
    }));
    expect(persist.mock.calls[0][0].toolPolicy.disabledTools).not.toContain('updateConversationIdentity');
  });

  it('hides compaction for tool-only edits, including after reverting a prompt with compaction selected', async () => {
    const compact = vi.fn();
    const persist = vi.fn();
    render(
      <EditView
        isFullScreen={false}
        inputText=''
        agentId='conversation'
        state={previewState()}
        controller={{ generate: vi.fn() } as unknown as PromptPreviewController}
        personaConfigLoading={false}
        personaConfig={{ contributions: { prompts: [] }, toolPolicy: { allowedTools: ['updateConversationIdentity'] } }}
        setDesktopAgentConfig={vi.fn()}
        handlerSchema={{}}
        persistDesktopAgentConfig={persist}
        compactAndPersistConfig={compact}
      />,
    );
    const compactOption = () => screen.queryByRole('checkbox', { name: 'Prompt.CompactBeforeApply' });
    expect(compactOption()).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'updateConversationIdentity' }));
    expect(compactOption()).toBeNull();
    fireEvent.click(screen.getByTestId('edit-prompt'));
    fireEvent.click(compactOption()!);
    fireEvent.click(screen.getByTestId('revert-prompt'));
    expect(compactOption()).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Prompt.Apply' }));
    });
    expect(compact).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({
      toolPolicy: { allowedTools: ['updateConversationIdentity'], disabledTools: ['updateConversationIdentity'] },
    }));
  });

  it('merges live tools without duplicating handler calls or overwriting the draft on refresh', async () => {
    const persist = vi.fn();
    const config = {
      contributions: { prompts: [] },
      toolPolicy: { options: { wikiSearch: {} }, disabledTools: ['wiki-search', 'conversation_readMessages', 'wiki_removed'] },
    };
    const view = (runtimeToolIds: string[], remote = false) => (
      <EditView
        isFullScreen={false}
        inputText=''
        agentId='conversation'
        state={previewState()}
        controller={{ generate: vi.fn() } as unknown as PromptPreviewController}
        personaConfigLoading={false}
        personaConfig={config}
        toolCatalog={{ remote, groups: runtimeToolIds, callsByGroup: { wikiSearch: ['wiki-search', 'wiki-update-embeddings'] } }}
        setDesktopAgentConfig={vi.fn()}
        handlerSchema={{}}
        persistDesktopAgentConfig={persist}
      />
    );
    const inbox = ['conversation_send', 'conversation_readMessages', 'updateAvatar'];
    const { rerender } = render(view([...inbox, 'wikiSearch', 'wiki-update-embeddings', 'wiki_one']));
    const checkbox = (name: string) => screen.getByRole('checkbox', { name });
    expect(checkbox('wikiSearch')).toBePartiallyChecked();
    expect(screen.queryByText('wiki-search')).toBeNull();
    expect(screen.queryByText('wiki-update-embeddings')).toBeNull();
    expect(checkbox('conversation_readMessages')).not.toBeChecked();
    expect(checkbox('wiki_removed')).not.toBeChecked();
    expect(checkbox('updateAvatar')).toBeChecked();
    rerender(view(['wikiSearch', 'wiki-search', 'wiki-update-embeddings', 'todoWrite'], true));
    expect(checkbox('wikiSearch')).toBePartiallyChecked();
    expect(screen.queryByText('wiki-search')).toBeNull();
    expect(screen.queryByText('wiki-update-embeddings')).toBeNull();
    expect(checkbox('todoWrite')).toBeChecked();
    fireEvent.click(checkbox('todoWrite'));
    expect(checkbox('todoWrite')).not.toBeChecked();
    fireEvent.click(checkbox('todoWrite'));
    rerender(view(['wiki-search'], true));
    expect(checkbox('wiki-search')).not.toBeChecked();
    expect(screen.queryByText('wikiSearch')).toBeNull();
    rerender(view(['bash', 'conversation_readMessages'], true));
    expect(checkbox('bash')).toBeChecked();
    expect(checkbox('conversation_readMessages')).not.toBeChecked();
    expect(screen.queryByText('wikiSearch')).toBeNull();
    expect(screen.queryByText('wiki_removed')).toBeNull();
    rerender(view([], true));
    expect(screen.getByText('Prompt.ToolGroupsUnavailable')).toBeVisible();
    expect(screen.queryByText('wikiSearch')).toBeNull();
    expect(persist).not.toHaveBeenCalled();
    rerender(view([...inbox, 'wikiSearch', 'wiki_one']));
    expect(checkbox('wiki_one')).toBeChecked();
    expect(screen.queryByText('generateImage')).toBeNull();
    fireEvent.click(checkbox('wikiSearch'));
    fireEvent.click(checkbox('conversation_send'));
    rerender(view([...inbox, 'generateImage', 'wiki_two']));
    expect(screen.queryByText('wiki_one')).toBeNull();
    expect(checkbox('wikiSearch')).toBeChecked();
    expect(checkbox('conversation_send')).not.toBeChecked();
    fireEvent.click(checkbox('generateImage'));
    fireEvent.click(checkbox('wiki_two'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Prompt.Apply' }));
    });
    expect(persist).toHaveBeenCalledWith({
      ...config,
      toolPolicy: { ...config.toolPolicy, disabledTools: ['conversation_readMessages', 'wiki_removed', 'conversation_send', 'generateImage', 'wiki_two'] },
    });
  });

  it('keeps incomplete JSON editable and excludes tool policy and host parameters from the JSON document', async () => {
    const persist = vi.fn();
    const config = {
      contributions: { prompts: [{ id: 'system', children: [{ id: 'child' }] }] },
      toolPolicy: {
        disabledTools: ['updateConversationIdentity'],
        options: { wikiSearch: { sourceType: 'wiki' } },
      },
    };
    render(
      <EditView
        isFullScreen={false}
        inputText=''
        agentId='conversation'
        state={previewState()}
        controller={{ generate: vi.fn() } as unknown as PromptPreviewController}
        personaConfigLoading={false}
        personaConfig={config}
        setDesktopAgentConfig={vi.fn()}
        handlerSchema={{}}
        persistDesktopAgentConfig={persist}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Prompt.CodeEditor' }));
    const json = await screen.findByLabelText('json');
    expect(json).toHaveValue(JSON.stringify([{ id: 'system', children: [{ id: 'child' }] }], null, 2));
    const apply = screen.getByRole('button', { name: 'Prompt.Apply' });
    for (const value of ['[', '{}', '[{"id":"system","children":[null]}]', '[{"id":"system","dynamicPosition":"deferToEnd"}]']) {
      fireEvent.change(json, { target: { value } });
      expect(json).toHaveValue(value);
      expect(apply).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent('Prompt.InvalidJson');
    }
    const prompts = [{ id: 'system', text: 'Revised' }];
    fireEvent.change(json, { target: { value: JSON.stringify(prompts) } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(persist).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(apply);
    });
    expect(persist).toHaveBeenCalledWith({ ...config, contributions: { prompts } });
  });
});

function previewState(overrides: Partial<PromptPreviewDialogState> = {}): PromptPreviewDialogState {
  return {
    open: true,
    baseMode: 'preview',
    activeTab: 'tree',
    loading: false,
    progress: 0,
    currentStep: 'idle',
    currentStepDisplay: null,
    currentTool: null,
    result: null,
    lastUpdated: null,
    formFieldsToScrollTo: [],
    ...overrides,
  };
}
