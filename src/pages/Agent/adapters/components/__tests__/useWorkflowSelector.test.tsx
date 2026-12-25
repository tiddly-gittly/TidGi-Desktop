import { CHAT_WIKI_REFRESH_INTERVAL_MS } from '@/constants/agent';
import { SelectorRings } from '@memeloop/react-ui/agent';
import type { ITidGiChangedTiddlers } from '@services/wiki/wikiWorker/ipcServerRoutes';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { Subject } from 'rxjs';
import { beforeAll, expect, it, vi } from 'vitest';
import { SuspendedWikiWorkflowNotice, useWorkflowSelector } from '../useWorkflowSelector';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function Picker({ rings }: { rings: boolean }) {
  const selector = useWorkflowSelector({ tabId: 'tab', conversationId: 'chat', definitionId: 'profile', workspaceId: 'wiki', disabled: false });
  return rings ? <SelectorRings>{selector}</SelectorRings> : selector;
}

beforeAll(() => {
  // Restore event delegation to the MUI portal container for keyboard search.
  const { addEventListener, removeEventListener } = document.body;
  document.body.addEventListener = HTMLElement.prototype.addEventListener;
  document.body.removeEventListener = HTMLElement.prototype.removeEventListener;
  return () => {
    Object.assign(document.body, { addEventListener, removeEventListener });
  };
});

it.each([true, false])('searches and restores Wiki workflows without switching profiles (rings: %s)', async rings => {
  const { service, observables } = window;
  const workflowChanged$ = new Subject<string>();
  const base = { definitionId: 'profile', key: 'base', assistant: 'Assistant', scriptName: 'Standard' };
  const wiki = { ...base, key: 'wiki:version', scriptName: 'Review.mjs', wiki: { workspaceName: 'Notes', version: '2' } };
  let selected = false;
  const getWorkflowChoices = vi.fn(async () => [
    { ...base, current: !selected, restoreBase: selected },
    { ...wiki, current: selected },
  ]);
  const selectWikiWorkflow = vi.fn(async ({ targetKey }: { targetKey: string }) => {
    selected = targetKey === wiki.key;
    workflowChanged$.next('profile');
    return true;
  });
  const switchChatAssistant = vi.fn();
  Object.assign(window, {
    service: { agentDefinition: { getWorkflowChoices, selectWikiWorkflow }, agentBrowser: { switchChatAssistant } },
    observables: { agentDefinition: { workflowChanged$ } },
  });
  try {
    const user = userEvent.setup();
    render(<Picker rings={rings} />);
    const open = async () => {
      if (rings && !screen.queryByRole('combobox')) await user.click(await screen.findByTestId('agent-selector-trigger'));
      return screen.findByRole('combobox', { name: 'Workflow.Label' });
    };
    const field = await open();
    expect(field).toHaveValue('Standard');
    await user.type(field, 'review');
    const firstPopup = document.getElementById(field.getAttribute('aria-controls')!);
    expect(firstPopup).toHaveTextContent('Review · 2 · Notes');
    await user.keyboard('{Enter}');
    const request = { conversationId: 'chat', expectedDefinitionId: 'profile', tabId: 'tab', workspaceId: 'wiki' };
    expect(selectWikiWorkflow).toHaveBeenCalledWith({ ...request, currentKey: base.key, targetKey: wiki.key });
    await waitFor(() => {
      expect(firstPopup).not.toBeInTheDocument();
    });
    const current = await open();
    await waitFor(() => {
      expect(current).toHaveValue('Review · 2 · Notes · Workflow.LocalOnly');
    });
    // jsdom retains DOM focus on the temporarily disabled input during consent.
    await user.tab();
    await user.type(current, 'standard');
    expect(current).toHaveValue('standard');
    expect(document.getElementById(current.getAttribute('aria-controls')!)).toHaveTextContent('Standard');
    await user.keyboard('{Enter}');
    expect(selectWikiWorkflow).toHaveBeenCalledWith({ ...request, currentKey: wiki.key, targetKey: base.key });
    expect(switchChatAssistant).not.toHaveBeenCalled();
  } finally {
    Object.assign(window, { service, observables });
  }
});

it('lists a shared workflow once and keeps the current persona binding for selection', async () => {
  const { service, observables } = window;
  const shared = { key: 'script:one', assistant: 'Writer', definitionId: 'profile', scriptName: 'Write' };
  Object.assign(window, {
    service: {
      agentDefinition: {
        getWorkflowChoices: async () => [
          { ...shared, definitionId: 'second', assistant: 'Editor' },
          { ...shared, current: true },
          { ...shared, definitionId: 'other', key: 'script:two', scriptName: 'Review' },
        ],
      },
    },
    observables: { agentDefinition: { workflowChanged$: new Subject<string>() } },
  });
  try {
    const { result } = renderHook(() => useWorkflowSelector({ tabId: 'tab', conversationId: 'chat', definitionId: 'profile', disabled: false }));
    await waitFor(() => {
      expect(result.current?.props.options).toHaveLength(2);
    });
    expect(result.current?.props.value).toMatchObject({ definitionId: 'profile', current: true });
    expect(result.current?.props.getOptionLabel(shared)).toBe('Write');
    expect(result.current?.props.getOptionLabel({ ...shared, scriptName: 'Write.MJS' })).toBe('Write');
  } finally {
    Object.assign(window, { service, observables });
  }
});

it('selects MJS using the conversation identity, independently of the current and target script owners', async () => {
  const { service, observables } = window;
  const current = { key: 'current', assistant: 'Writer', definitionId: 'writer', current: true };
  const next = { key: 'next', assistant: 'Reviewer', definitionId: 'reviewer' };
  const selectWorkflow = vi.fn(async () => {});
  const switchChatAssistant = vi.fn();
  Object.assign(window, {
    service: { agentDefinition: { getWorkflowChoices: async () => [current, next], selectWorkflow }, agentBrowser: { switchChatAssistant } },
    observables: { agentDefinition: { workflowChanged$: new Subject<string>() } },
  });
  try {
    const { result } = renderHook(() =>
      useWorkflowSelector({ tabId: 'tab', conversationId: 'chat', definitionId: 'persona', workspaceId: 'wiki', workspaceName: 'Notes', disabled: false })
    );
    await waitFor(() => {
      expect(result.current?.props.value).toEqual(current);
    });
    await act(async () => {
      result.current?.props.onChoose(next);
    });
    expect(selectWorkflow).toHaveBeenCalledWith({
      tabId: 'tab',
      conversationId: 'chat',
      expectedDefinitionId: 'persona',
      targetDefinitionId: 'reviewer',
      workspaceId: 'wiki',
      workspaceName: 'Notes',
      currentKey: 'current',
      targetKey: 'next',
    });
    expect(switchChatAssistant).not.toHaveBeenCalled();
  } finally {
    Object.assign(window, { service, observables });
  }
});

it('explains a suspended local approval on a remote target without querying Wiki code', async () => {
  const { service, observables } = window;
  const hasLocalWikiWorkflow = vi.fn(async () => true);
  Object.assign(window, {
    service: { agentDefinition: { hasLocalWikiWorkflow } },
    observables: { agentDefinition: { workflowChanged$: new Subject<string>() } },
  });
  try {
    render(<SuspendedWikiWorkflowNotice conversationId='chat' definitionId='profile' />);
    expect(await screen.findByTestId('wiki-workflow-suspended')).toHaveTextContent('Workflow.RemoteSuspended');
    expect(hasLocalWikiWorkflow).toHaveBeenCalledWith('chat', 'profile');
  } finally {
    Object.assign(window, { service, observables });
  }
});

it('batches only composer dependencies and immediately reflects a switch from the Wiki frontend', async () => {
  const { service, observables } = window;
  const changes = new Subject<ITidGiChangedTiddlers>();
  const workflowChanged$ = new Subject<string>();
  const getWikiChangeObserver$ = vi.fn(() => changes);
  const getWorkflowChoices = vi.fn(async () => [
    { key: 'base', definitionId: 'profile', assistant: 'Assistant', current: true },
    { key: 'wiki', definitionId: 'profile', assistant: 'Review', current: false },
  ]);
  Object.assign(window, {
    service: { agentDefinition: { getWorkflowChoices } },
    observables: { agentDefinition: { workflowChanged$ }, wiki: { getWikiChangeObserver$ } },
  });
  vi.useFakeTimers();
  try {
    const { result, unmount } = renderHook(() => useWorkflowSelector({ tabId: 'tab', conversationId: 'chat', definitionId: 'profile', workspaceId: 'wiki', disabled: false }));
    expect(getWikiChangeObserver$).toHaveBeenCalledWith('wiki');
    const tick = async (milliseconds: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(milliseconds);
      });
    };
    changes.next({ Note: { modified: true, revision: 1 } });
    await tick(CHAT_WIKI_REFRESH_INTERVAL_MS);
    expect(getWorkflowChoices).toHaveBeenCalledTimes(1);
    changes.next({ Note: { revision: 2 }, Entry: { revision: 1, composerChanged: true } });
    changes.next({ Metadata: { revision: 3, deleted: true, composerChanged: true } });
    changes.next({ Note: { revision: 3 } });
    await tick(CHAT_WIKI_REFRESH_INTERVAL_MS - 1);
    expect(getWorkflowChoices).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(getWorkflowChoices).toHaveBeenCalledTimes(2);
    getWorkflowChoices.mockResolvedValueOnce([
      { key: 'base', definitionId: 'profile', assistant: 'Assistant', current: false },
      { key: 'wiki', definitionId: 'profile', assistant: 'Review', current: true },
    ]);
    workflowChanged$.next('profile');
    await tick(0);
    expect(getWorkflowChoices).toHaveBeenCalledTimes(3);
    expect(result.current?.props).toMatchObject({ value: { key: 'wiki' } });
    changes.next({ Entry: { revision: 2, composerChanged: true } });
    unmount();
    await tick(CHAT_WIKI_REFRESH_INTERVAL_MS);
    expect(getWorkflowChoices).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
    Object.assign(window, { service, observables });
  }
});
