import { arcGeometry, ComposerSelector as SharedComposerSelector, pickerGeometry, SelectorRings } from '@memeloop/react-ui/agent';
import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { NEVER, Subject } from 'rxjs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ComposerSelector } from '../components/ComposerSelector';
import { ExecutionTargetAutocomplete } from '../components/ExecutionTargetAutocomplete';
import { useWorkflowSelector } from '../components/useWorkflowSelector';
import { useDesktopContextSelectors } from '../DesktopAgentChatTab';
import { useConversationWorkspace } from '../hooks/useConversationWorkspace';
import { useRemoteLocations } from '../hooks/useRemoteLocations';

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

function ContextPicker({ rings, changeDevice, local = false }: { rings: boolean; changeDevice: () => Promise<void>; local?: boolean }) {
  const workspace = useConversationWorkspace('chat');
  const locations = useRemoteLocations('chat', local ? undefined : 'other', false);
  const remote = { value: { kind: 'remote', peerId: 'other' }, label: 'Laptop' } as const;
  const selectors = useDesktopContextSelectors(
    local ? workspace : locations.picker,
    {
      executionTargets: [remote, { value: { kind: 'local' }, label: 'Desktop' }],
      activeExecutionTarget: local ? { kind: 'local' } : remote.value,
      isReady: true,
      setExecutionTarget: changeDevice,
    },
    rings,
    false,
  );
  return rings ? <SelectorRings>{selectors}</SelectorRings> : <>{selectors}</>;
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

  it('shows the execution default without pinning a Wiki on a new chat', async () => {
    const { service, observables } = window;
    const setConversationWorkspace = vi.fn().mockResolvedValue(null);
    const changeDevice = vi.fn().mockResolvedValue(undefined);
    Object.assign(window, {
      service: {
        workspace: { getWorkspacesAsList: async () => [] },
        agentInstance: { getConversationWorkspace: async () => undefined, setConversationWorkspace, getConversationLocations: async () => ({}) },
      },
      observables: { workspace: { workspaces$: NEVER }, agentInstance: { conversationWorkspaceChanged$: NEVER, conversationLocationsChanged$: NEVER } },
    });
    try {
      render(<ContextPicker local rings changeDevice={changeDevice} />);
      fireEvent.click(trigger());
      const field = screen.getByRole('combobox', { name: 'Chat.ExecutionTarget.ThisDevice · Chat.Workspace.Label' });
      await waitFor(() => expect(field).toBeEnabled());
      expect(field).toHaveValue('Chat.Workspace.ExecutionDefault');
      const wheel = screen.getByTestId('conversation-workspace-select-wheel');
      expect(within(wheel).getByRole('option', { selected: true })).toHaveTextContent('Chat.Workspace.ExecutionDefault');
      expect(within(wheel).getAllByRole('option')).toHaveLength(1);
      expect(setConversationWorkspace).not.toHaveBeenCalled();
      expect(changeDevice).not.toHaveBeenCalled();
    } finally {
      Object.assign(window, { service, observables });
    }
  });

  it('keeps a partially typed Wiki search when the workspace list refreshes', async () => {
    const select = vi.fn().mockResolvedValue(undefined);
    function Picker({ selected }: { selected: string }) {
      const selectors = useDesktopContextSelectors(
        { workspaces: ['reference', 'wiki'].map(id => ({ id, name: id })), pickerWorkspaceId: selected, loading: false, select },
        { executionTargets: [], activeExecutionTarget: { kind: 'local' }, isReady: true, setExecutionTarget: vi.fn() },
        false,
        false,
      );
      return <>{selectors}</>;
    }
    const view = render(<Picker selected='reference' />);
    const field = within(screen.getByTestId('conversation-workspace-select')).getByRole('combobox');
    await userEvent.click(field);
    fireEvent.change(field, { target: { value: 'wik' } });
    view.rerender(<Picker selected='reference' />);
    expect(field).toHaveValue('wik');
    expect(select).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('option', { name: 'wiki' }));
    expect(select).toHaveBeenCalledExactlyOnceWith('wiki');
    view.rerender(<Picker selected='wiki' />);
    expect(field).toHaveValue('wiki');
  });

  it('distinguishes following a device from pinning its literal default Wiki', () => {
    const select = vi.fn().mockResolvedValue(undefined);
    function Picker() {
      const remote = { value: { kind: 'remote', peerId: 'other' }, label: 'Laptop' } as const;
      const selectors = useDesktopContextSelectors(
        {
          workspaces: [{ id: 'default', name: 'default' }, { id: '/project/default', name: 'Project' }],
          pickerWorkspaceId: 'default',
          loading: false,
          select,
        },
        { executionTargets: [remote], activeExecutionTarget: remote.value, isReady: true, setExecutionTarget: vi.fn() },
        true,
        false,
      );
      return <SelectorRings>{selectors}</SelectorRings>;
    }
    render(<Picker />);
    expect(trigger()).toHaveTextContent('LaptopChat.Workspace.ExecutionDefault');
    fireEvent.click(trigger());
    const wiki = within(screen.getByTestId('conversation-workspace-select-wheel'));
    expect(wiki.getByRole('option', { selected: true })).toHaveTextContent('Chat.Workspace.ExecutionDefault');
    expect(wiki.getByText('Project')).toBeVisible();
    expect(wiki.queryByText('default')).toBeNull();
    fireEvent.click(wiki.getByText('Chat.Workspace.FollowDevice'));
    expect(select).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('shows only the executing peer’s Wikis, distinguishes identical IDs and clears on that peer', async () => {
    const { service, observables } = window;
    const changeDevice = vi.fn();
    const setConversationWorkspace = vi.fn();
    const listConversationWikis = vi.fn().mockResolvedValue([{ workspaceId: 'same', title: 'Remote notes' }]);
    let wiki: { workspaceId: string; nodeId: string } | null = { workspaceId: 'same', nodeId: 'local' };
    const setConversationLocation = vi.fn(async (_id: string, nodeId: string, change: { wiki: string | null }) => {
      wiki = change.wiki ? { nodeId, workspaceId: change.wiki } : null;
    });
    Object.assign(window, {
      service: {
        workspace: { getWorkspacesAsList: async () => [{ id: 'same', name: 'Local notes', workspaceType: 'folder', wikiFolderLocation: 'dir' }] },
        agentInstance: {
          getConversationWorkspace: async () => 'same',
          getConversationLocations: async () => ({ wiki }),
          setConversationLocation,
          setConversationWorkspace,
          listConversationWikis,
        },
      },
      observables: {
        workspace: { workspaces$: NEVER },
        wiki: { getWikiChangeObserver$: () => NEVER },
        agentInstance: { conversationWorkspaceChanged$: NEVER, conversationLocationsChanged$: NEVER },
      },
    });
    try {
      const view = render(<ContextPicker rings changeDevice={changeDevice} />);
      await waitFor(() => expect(trigger()).toHaveTextContent('LaptopChat.Workspace.ExecutionDefault'));
      expect(listConversationWikis).toHaveBeenCalledExactlyOnceWith('chat', 'other');
      fireEvent.click(trigger());
      const wheel = screen.getByRole('listbox', { name: 'Laptop · Chat.Workspace.Label' });
      expect(within(wheel).queryByText('Local notes')).toBeNull();
      fireEvent.click(within(wheel).getByRole('option', { name: 'Remote notes' }));
      await waitFor(() => expect(trigger()).toHaveTextContent('LaptopRemote notes'));
      fireEvent.click(within(wheel).getByRole('option', { name: 'Chat.Workspace.ExecutionDefault' }));
      await waitFor(() => {
        expect(setConversationLocation.mock.calls).toEqual([['chat', 'other', { wiki: 'same' }], ['chat', 'other', { wiki: null }]]);
      });
      expect(setConversationWorkspace).not.toHaveBeenCalled();
      expect(changeDevice).not.toHaveBeenCalled();
      await act(async () => {
        view.rerender(<ContextPicker local rings changeDevice={changeDevice} />);
      });
      expect(trigger()).toHaveTextContent('DesktopLocal notes');
    } finally {
      Object.assign(window, { service, observables });
    }
  });

  it('keeps the local Wiki after the device on rings and lets a second wheel gesture start from a pending clear', async () => {
    const { service, observables } = window;
    const clear = Promise.withResolvers<null>();
    const changeDevice = vi.fn().mockResolvedValue(undefined);
    const setConversationWorkspace = vi.fn().mockReturnValueOnce(clear.promise).mockResolvedValueOnce('b');
    const wikis = ['a', 'b'].map(id => ({ id, name: id.toUpperCase(), workspaceType: 'folder', wikiFolderLocation: id }));
    Object.assign(window, {
      service: {
        workspace: { getWorkspacesAsList: async () => wikis },
        agentInstance: { getConversationWorkspace: async () => 'a', setConversationWorkspace, getConversationLocations: async () => ({}) },
      },
      observables: {
        workspace: { workspaces$: NEVER },
        agentInstance: { conversationWorkspaceChanged$: NEVER, conversationLocationsChanged$: NEVER },
        wiki: { getWikiChangeObserver$: () => NEVER },
      },
    });
    try {
      const view = render(<ContextPicker local rings changeDevice={changeDevice} />);
      await waitFor(() => expect(trigger()).toHaveTextContent('DesktopA'));
      fireEvent.click(trigger());
      const [device, wiki] = screen.getAllByRole('listbox');
      expect(device).toHaveAttribute('aria-label', 'Chat.ExecutionTarget.Label');
      expect(wiki).toHaveAttribute('aria-label', 'Chat.ExecutionTarget.ThisDevice · Chat.Workspace.Label');
      expect(within(device).queryByText('Chat.Workspace.ExecutionDefault')).toBeNull();
      const active = () => document.getElementById(wiki.getAttribute('aria-activedescendant')!);
      fireEvent.wheel(active()!, { deltaY: -100 });
      await waitFor(() => {
        expect(setConversationWorkspace).toHaveBeenCalledExactlyOnceWith('chat', null);
      });
      expect(active()).toHaveTextContent('Chat.Workspace.ExecutionDefault');
      await waitFor(() => expect(screen.getByRole('combobox', { name: /Chat.Workspace.Label/ })).toHaveValue('Chat.Workspace.ExecutionDefault'));
      fireEvent.wheel(active()!, { deltaY: -100 });
      await waitFor(() => expect(trigger()).toHaveTextContent('DesktopB'));
      await act(async () => {
        clear.resolve(null);
      });
      expect(setConversationWorkspace.mock.calls).toEqual([['chat', null], ['chat', 'b']]);
      expect(active()).toHaveTextContent('B');
      expect(changeDevice).not.toHaveBeenCalled();
      view.rerender(<ContextPicker local rings={false} changeDevice={changeDevice} />);
      const [classicWiki, classicDevice] = screen.getAllByRole('combobox');
      expect(classicWiki).toHaveValue('B');
      expect(classicDevice).toHaveValue('Desktop');
      fireEvent.keyDown(classicWiki, { key: 'ArrowDown' });
      expect(await screen.findByRole('option', { name: 'Chat.Workspace.ExecutionDefault' })).toBeVisible();
      fireEvent.keyDown(classicWiki, { key: 'Escape' });
      setConversationWorkspace.mockResolvedValueOnce(null);
      fireEvent.click(within(screen.getByTestId('conversation-workspace-select')).getByTitle('translation:KeyboardShortcut.Clear'));
      await waitFor(() => {
        expect(setConversationWorkspace).toHaveBeenLastCalledWith('chat', null);
      });
      expect(classicWiki).toHaveValue('Chat.Workspace.ExecutionDefault');
    } finally {
      Object.assign(window, { service, observables });
    }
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
