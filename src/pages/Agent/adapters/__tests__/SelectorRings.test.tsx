import { arcGeometry, ComposerSelector as SharedComposerSelector, pickerGeometry, SelectorRings } from '@memeloop/react-ui/agent';
import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { NEVER, Subject } from 'rxjs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ComposerSelector } from '../components/ComposerSelector';
import { ExecutionTargetAutocomplete } from '../components/ExecutionTargetAutocomplete';
import { useWorkflowSelector } from '../components/useWorkflowSelector';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const choices = ['alpha', 'beta', 'gamma'];

function selector(
  onChoose: (value: string | null) => void,
  { value = 'alpha', options = choices, disabled = false }: { value?: string | null; options?: string[]; disabled?: boolean } = {},
) {
  return (
    <SelectorRings>
      <ComposerSelector<string>
        testId='workspace'
        label='Workspace'
        icon={null}
        options={options}
        value={value}
        getOptionKey={id => id}
        getOptionLabel={id => id}
        getOptionDisabled={id => id === 'offline'}
        disabled={disabled}
        onChoose={onChoose}
      />
    </SelectorRings>
  );
}

const trigger = () => screen.getByTestId('agent-selector-trigger');
const wheel = () => screen.getByRole('listbox', { name: 'Workspace' });
const search = () => screen.getByRole('combobox', { name: 'Workspace' });

function WorkflowPicker({ rings }: { rings: boolean }) {
  const selector = useWorkflowSelector({ tabId: 'tab', conversationId: 'existing', definitionId: 'first', workspaceId: 'wiki', disabled: false });
  return rings ? <SelectorRings>{selector}</SelectorRings> : selector;
}

describe('Composer wheel picker', () => {
  beforeAll(() => {
    // The global Algolia mock disables event delegation on MUI's portal container.
    const { addEventListener, removeEventListener } = document.body;
    document.body.addEventListener = HTMLElement.prototype.addEventListener;
    document.body.removeEventListener = HTMLElement.prototype.removeEventListener;
    return () => {
      Object.assign(document.body, { addEventListener, removeEventListener });
    };
  });

  it.each([true, false])('searches distinct workflows and switches only the script, preserving identity and prompts (rings: %s)', async rings => {
    const workflowChanged$ = new Subject<string>();
    const draft = { key: 'a', definitionId: 'first', assistant: 'First', scriptName: 'Draft' };
    const review = { key: 'b', definitionId: 'second', assistant: 'Second', scriptName: 'Review' };
    const getWorkflowChoices = vi.fn<IAgentDefinitionService['getWorkflowChoices']>()
      .mockResolvedValueOnce([draft, review, { ...review, definitionId: 'copy', scriptName: 'Review copy' }])
      .mockResolvedValue([{ ...review, definitionId: 'first', current: true }, { ...draft, restoreBase: true }]);
    const selectWorkflow = vi.fn<IAgentDefinitionService['selectWorkflow']>(async request => {
      workflowChanged$.next(request.expectedDefinitionId);
    });
    const updateAgentDef = vi.fn();
    const switchChatAssistant = vi.fn().mockResolvedValue({});
    const { service, observables } = window;
    Object.assign(window, {
      service: { agentDefinition: { getWorkflowChoices, selectWorkflow, updateAgentDef }, agentBrowser: { switchChatAssistant } },
      observables: { agentDefinition: { workflowChanged$ } },
    });
    try {
      const user = userEvent.setup();
      render(<WorkflowPicker rings={rings} />);
      if (rings) await user.click(await screen.findByTestId('agent-selector-trigger'));
      const field = await screen.findByRole('combobox', { name: 'Workflow.Label' });
      expect(getWorkflowChoices).toHaveBeenCalledWith('existing', 'first');
      expect(field).toHaveValue('Draft');
      await user.type(field, 'review');
      const results = document.getElementById(field.getAttribute('aria-controls')!);
      expect(results).toHaveTextContent('Review');
      expect(results).not.toHaveTextContent('Review copy');
      expect(results).not.toHaveTextContent('Second');
      expect(selectWorkflow).not.toHaveBeenCalled();
      await user.keyboard('{Enter}');
      await waitFor(() => {
        expect(field).toHaveValue('Review');
      });
      expect(selectWorkflow).toHaveBeenCalledExactlyOnceWith({
        tabId: 'tab',
        conversationId: 'existing',
        expectedDefinitionId: 'first',
        targetDefinitionId: 'second',
        workspaceId: 'wiki',
        workspaceName: undefined,
        currentKey: 'a',
        targetKey: 'b',
      });
      expect(getWorkflowChoices).toHaveBeenCalledTimes(2);
      expect(getWorkflowChoices).toHaveBeenLastCalledWith('existing', 'first');
      expect(switchChatAssistant).not.toHaveBeenCalled();
      expect(updateAgentDef).not.toHaveBeenCalled();
    } finally {
      Object.assign(window, { service, observables });
    }
  });

  it.each([true, false])('keeps a blocked workspace binding visible only for recovery (rings: %s)', async rings => {
    const switchChatAssistant = vi.fn().mockResolvedValue({});
    const getWorkflowChoices = vi.fn().mockResolvedValue([
      { key: 'out-of-scope', definitionId: 'first', assistant: '', unavailable: true },
      { key: 'default', definitionId: 'memeloop:general-assistant', assistant: 'General', builtinId: 'builtin:agent-tool-loop/default' },
    ]);
    const { service, observables } = window;
    Object.assign(window, {
      service: { agentDefinition: { getWorkflowChoices }, agentBrowser: { switchChatAssistant } },
      observables: { agentDefinition: { workflowChanged$: NEVER } },
    });
    try {
      const user = userEvent.setup();
      render(<WorkflowPicker rings={rings} />);
      if (rings) await user.click(await screen.findByTestId('agent-selector-trigger'));
      const field = await screen.findByRole('combobox', { name: 'Workflow.Label' });
      expect(field).toHaveValue('Workflow.OutOfScope');
      expect(switchChatAssistant).not.toHaveBeenCalled();
      await user.type(field, 'default');
      await user.keyboard('{Enter}');
      expect(switchChatAssistant).toHaveBeenCalledWith(expect.objectContaining({
        expectedConversationId: 'existing',
        expectedDefinitionId: 'first',
        definitionId: 'memeloop:general-assistant',
        workflow: { currentKey: 'out-of-scope', targetKey: 'default', scope: { workspaceId: 'wiki' } },
      }));
    } finally {
      Object.assign(window, { service, observables });
    }
  });

  it.each([[3, 1184, 703], [3, 320, 550], [4, 500, 620], [4, 400, 470], [4, 320, 550], [5, 960, 720]])(
    'fits %i independently selectable arcs in a %ix%i window',
    (count, width, height) => {
      const layout = pickerGeometry(count, width, height);
      expect(layout.width).toBeLessThanOrEqual(width - 32);
      expect(layout.height).toBeLessThanOrEqual(height - 140);
      const arcs = Array.from({ length: count }, (_, index) => arcGeometry(layout, index));
      arcs.forEach((arc, index) => {
        const center = arc.point(0);
        expect(center.y).toBe(layout.centerY);
        expect(center.x).toBeCloseTo(layout.firstX + layout.pitch * index);
        if (index === count - 1) expect(center.x).toBeCloseTo(layout.lastX);
        if (index) expect(arc.angle).toBeLessThan(arcs[index - 1].angle);
        expect(arc.slots).toBe(arcs[0].slots);
        expect(arc.point(arc.angle).x).toBeLessThan(center.x);
        for (let slot = -arc.slots; slot <= arc.slots; slot++) {
          const angle = slot * arc.stride;
          const { x, y } = arc.point(angle);
          expect(x - arc.halfWidth).toBeGreaterThan(0);
          expect(x + arc.halfWidth).toBeLessThan(layout.width);
          expect(y).toBeGreaterThanOrEqual(25);
          expect(y).toBeLessThanOrEqual(layout.height - 25);
          if (Math.abs(slot) === arc.slots) expect(Math.abs(y - center.y)).toBeCloseTo(layout.halfChord);
          if (index > 0) {
            const neighbor = arcs[index - 1];
            const neighborAngle = Math.asin((y - center.y) / neighbor.radius);
            expect(x - arc.halfWidth).toBeGreaterThan(neighbor.point(neighborAngle).x + neighbor.halfWidth);
          }
        }
      });
    },
  );

  it('shows as many choices on the model wheel as on every other wheel, with no duplicated IDs', async () => {
    const user = userEvent.setup();
    const options = Array.from({ length: 1000 }, (_, index) => `option-${index}`);
    render(
      <SelectorRings>
        {['model', 'workspace', 'device'].map(label => (
          <SharedComposerSelector<string>
            key={label}
            testId={label}
            label={label}
            icon={null}
            options={options}
            value={options[0]}
            getOptionKey={id => id}
            getOptionLabel={id => id}
            onChoose={vi.fn()}
          />
        ))}
      </SelectorRings>,
    );
    await user.click(trigger());
    const wheels = screen.getAllByRole('listbox');
    const modelStops = within(wheels[0]).getAllByRole('option');
    expect(modelStops.length).toBeGreaterThanOrEqual(9);
    for (const column of wheels) expect(within(column).getAllByRole('option')).toHaveLength(modelStops.length);
    const ids = screen.getAllByRole('option').map(option => option.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('shows the current value, suggests matches and supports clearing the workspace', async () => {
    const user = userEvent.setup();
    const onChoose = vi.fn();
    render(selector(onChoose));
    expect(trigger()).toHaveTextContent('alpha');
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.click(trigger());
    expect(search()).toHaveValue('alpha');
    await user.type(search(), 'gam');
    expect(document.getElementById(search().getAttribute('aria-controls')!)).toHaveTextContent('gamma');
    await user.keyboard('{Enter}');
    expect(onChoose).toHaveBeenCalledWith('gamma');
    await user.click(screen.getByRole('button', { name: 'translation:KeyboardShortcut.Clear' }));
    expect(onChoose).toHaveBeenLastCalledWith(null);
    await user.click(screen.getByTestId('agent-selector-done'));
    await waitFor(() => {
      expect(screen.queryByRole('listbox')).toBeNull();
    });
    expect(trigger()).toHaveFocus();
  });

  it('selects visible neighbors directly and skips disabled options', async () => {
    const user = userEvent.setup();
    const onChoose = vi.fn();
    render(selector(onChoose, { options: ['alpha', 'offline', 'beta'] }));
    await user.click(trigger());
    expect(screen.queryByRole('option', { name: 'offline' })).toBeNull();
    await user.click(screen.getByRole('option', { name: 'beta' }));
    expect(onChoose).toHaveBeenCalledExactlyOnceWith('beta');
  });

  it('previews dragging and commits by identity only once on release, even after reordering', async () => {
    const user = userEvent.setup();
    const onChoose = vi.fn();
    const view = render(selector(onChoose));
    await user.click(trigger());
    fireEvent.pointerDown(wheel(), { pointerId: 1, button: 0, clientY: 120 });
    fireEvent.pointerMove(wheel(), { pointerId: 1, clientY: 40 });
    expect(onChoose).not.toHaveBeenCalled();
    view.rerender(selector(onChoose, { options: ['beta', 'alpha', 'gamma'] }));
    fireEvent.pointerUp(wheel(), { pointerId: 1 });
    expect(onChoose).toHaveBeenCalledExactlyOnceWith('beta');
  });

  it('does not save a disappeared option or a cancelled gesture', async () => {
    const user = userEvent.setup();
    const onChoose = vi.fn();
    const view = render(selector(onChoose));
    await user.click(trigger());
    const begin = () => {
      fireEvent.pointerDown(wheel(), { pointerId: 7, button: 0, clientY: 120 });
      fireEvent.pointerMove(wheel(), { pointerId: 7, clientY: 40 });
    };
    begin();
    view.rerender(selector(onChoose, { options: ['alpha', 'gamma'] }));
    fireEvent.pointerUp(wheel(), { pointerId: 7 });
    begin();
    fireEvent.pointerCancel(wheel(), { pointerId: 7 });
    fireEvent.pointerUp(wheel(), { pointerId: 7 });
    expect(onChoose).not.toHaveBeenCalled();
    begin();
    view.rerender(selector(onChoose, { disabled: true }));
    expect(search()).toBeDisabled();
    fireEvent.pointerUp(wheel(), { pointerId: 7 });
    expect(onChoose).not.toHaveBeenCalled();
  });

  it('saves only the final stop after a wheel burst', async () => {
    const user = userEvent.setup();
    const onChoose = vi.fn();
    render(selector(onChoose));
    await user.click(trigger());
    fireEvent.wheel(wheel(), { deltaY: 90 });
    fireEvent.wheel(wheel(), { deltaY: 90 });
    expect(onChoose).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(onChoose).toHaveBeenCalledExactlyOnceWith('gamma');
    });
  });

  it('renders only the visible arc, but searches and navigates the full directory', async () => {
    const user = userEvent.setup();
    const onChoose = vi.fn();
    const options = Array.from({ length: 10000 }, (_, index) => `wiki-${index}`);
    render(selector(onChoose, { options, value: options[0] }));
    await user.click(trigger());
    expect(within(wheel()).getAllByRole('option').length).toBeLessThan(20);
    wheel().focus();
    await user.keyboard('{ArrowUp}{Enter}');
    expect(onChoose).toHaveBeenLastCalledWith('wiki-9999');
    await user.click(search());
    await user.keyboard('wiki-7342');
    expect(await screen.findByRole('option', { name: 'wiki-7342' })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(search()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('dialog')).toBeVisible();
  });

  it('keeps empty and unbound workspaces explicit', async () => {
    const user = userEvent.setup();
    const onChoose = vi.fn();
    const view = render(selector(onChoose, { value: null, options: [] }));
    await user.click(trigger());
    expect(await screen.findByText('Agent.Attachment.NoOptions')).toBeVisible();
    view.rerender(selector(onChoose, { value: null, options: ['offline', 'beta'] }));
    expect(search()).toHaveValue('');
    expect(onChoose).not.toHaveBeenCalled();
    await user.click(search());
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onChoose).toHaveBeenCalledExactlyOnceWith('beta');
  });

  it('preserves an offline execution target until an available device is explicitly chosen', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(
      <SelectorRings>
        <ExecutionTargetAutocomplete
          active={{ kind: 'remote', peerId: 'offline' }}
          targets={[{ label: 'Desktop', value: { kind: 'local' } }]}
          disabled={false}
          onChange={onChange}
        />
      </SelectorRings>,
    );
    expect(trigger()).toHaveTextContent('offline');
    expect(onChange).not.toHaveBeenCalled();
    await user.click(trigger());
    expect(await screen.findByRole('option', { name: 'offline' })).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByRole('option', { name: 'Desktop' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ kind: 'local' });
  });
});
