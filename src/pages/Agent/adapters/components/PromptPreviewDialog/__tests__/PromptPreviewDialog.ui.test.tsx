/**
 * Tests for PromptPreviewDialog component
 * Testing tool information rendering for wikiOperationPlugin, wikiSearchPlugin, workspacesListPlugin
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { useAgentFrameworkConfigManagement } from '@/windows/Preferences/sections/ExternalAPI/useAgentFrameworkConfigManagement';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '@services/theme/defaultTheme';
import { getBuiltinLoopProfiles, PromptPreviewAuditSessionStore } from 'memeloop';
import type { PromptPreviewController, PromptPreviewDialogState } from 'memeloop';
import { useSyncExternalStore } from 'react';

import { createDesktopPromptPreviewController, type DesktopPromptPreviewBridge } from '../../../DesktopPromptPreviewController';
import { PromptPreviewDialog, togglePromptPreviewPane } from '../index';
import { PreviewTabsView } from '../PreviewTabsView';

const defaultAgents = getBuiltinLoopProfiles();

// Mock handler config management hook
vi.mock('@/windows/Preferences/sections/ExternalAPI/useAgentFrameworkConfigManagement', () => ({
  useAgentFrameworkConfigManagement: vi.fn(() => ({
    loading: false,
    config: defaultAgents[0].agentFrameworkConfig,
    setConfig: vi.fn(),
    persistConfig: vi.fn(),
    handleConfigChange: vi.fn(),
  })),
}));

// Test wrapper component
const TestWrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <ThemeProvider theme={lightTheme}>
    {children}
  </ThemeProvider>
);

describe('PromptPreviewDialog - Tool Information Rendering', () => {
  beforeEach(async () => {
    // Clear all mock calls
    vi.clearAllMocks();
    vi.mocked(useAgentFrameworkConfigManagement).mockImplementation(() => ({
      loading: false,
      config: defaultAgents[0].agentFrameworkConfig,
      setConfig: vi.fn(),
      persistConfig: vi.fn(),
      handleConfigChange: vi.fn(),
    }));

    // Initialize real AgentInstance observables for testing actual plugin execution
  });

  it('keeps one preview generation alive across long-lived renderer state updates', async () => {
    vi.mocked(useAgentFrameworkConfigManagement).mockImplementation(() => ({
      loading: false,
      config: {
        prompts: [...(defaultAgents[0].agentFrameworkConfig?.prompts ?? [])],
        plugins: [...(defaultAgents[0].agentFrameworkConfig?.plugins ?? [])],
        ...(defaultAgents[0].agentFrameworkConfig?.response === undefined
          ? {}
          : { response: defaultAgents[0].agentFrameworkConfig.response }),
      },
      setConfig: vi.fn(),
      persistConfig: vi.fn(),
      handleConfigChange: vi.fn(),
    }));
    const controller = previewController();
    const { rerender } = render(
      <TestWrapper>
        <PromptPreviewDialog
          agentId='conversation'
          agentDefinitionId='definition'
          state={previewState()}
          controller={controller}
          open
          onClose={vi.fn()}
        />
      </TestWrapper>,
    );
    await waitFor(() => {
      expect(controller.generate).toHaveBeenCalledOnce();
    });

    rerender(
      <TestWrapper>
        <PromptPreviewDialog
          agentId='conversation'
          agentDefinitionId='definition'
          state={previewState({ loading: true, progress: 0.5, currentStep: 'flatten' })}
          controller={controller}
          open
          onClose={vi.fn()}
        />
      </TestWrapper>,
    );
    await Promise.resolve();
    expect(controller.generate).toHaveBeenCalledOnce();
  });

  it('switches between the draft and a read-only capture, without falling back when the capture disappears', async () => {
    const user = userEvent.setup();
    const live = auditExecution();
    const last = auditExecution('last');
    for (const audit of [live, last]) {
      audit.initialPage.items[0].promptPath = [{ id: 'system', caption: 'System prompt', fieldPaths: ['prompts', 'system'] }];
    }
    const prepare = vi.fn<DesktopPromptPreviewBridge['preparePromptPreviewExecutionModelRequest']>()
      .mockResolvedValueOnce(live)
      .mockResolvedValueOnce(last)
      .mockResolvedValueOnce(auditExecution())
      .mockRejectedValueOnce(new Error('prompt_preview_last_request_unavailable'));
    const release = vi.fn();
    const controller = createDesktopPromptPreviewController({
      bridge: { preparePromptPreviewExecutionModelRequest: prepare, cancelPromptPreview: vi.fn() },
      createRequestId: () => `request-ui-${prepare.mock.calls.length}`,
      previewClient: {
        generatePreview: vi.fn(),
        getAuditPage: vi.fn(),
        getAuditDetail: vi.fn(),
        releaseAuditSession: release,
      },
    });
    controller.open();
    const select = vi.spyOn(controller, 'setFormFieldsToScrollTo');
    function ConnectedPreview() {
      const state = useSyncExternalStore(listener => controller.subscribe(listener), () => controller.getState());
      return (
        <PromptPreviewDialog
          agentId='conversation'
          agentDefinitionId='definition'
          state={state}
          controller={controller}
          inputText='draft'
          open
          onClose={vi.fn()}
        />
      );
    }
    // The shared jsdom setup stubs document.body.addEventListener, preventing React portal events.
    const theme = createTheme(lightTheme, {
      components: { MuiDialog: { defaultProps: { container: () => document.getElementById('preview-portal') } } },
    });
    render(
      <ThemeProvider theme={theme}>
        <div id='preview-portal' />
        <ConnectedPreview />
      </ThemeProvider>,
    );
    const nextButton = screen.getByRole('button', { name: 'Prompt.NextRequest' });
    const lastButton = screen.getByRole('button', { name: 'Prompt.LastRequest' });
    expect(nextButton).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByText('current unsent input')).toBeVisible();
    expect(screen.getByText('Prompt.NextRequestDescription')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Prompt.Edit' }));
    expect(select).toHaveBeenCalledWith(['prompts', 'system']);
    expect(screen.getByRole('switch', { name: 'Prompt.ShowEditor' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Preference.SaveToDefinition' })).toBeVisible();
    await user.click(lastButton);
    expect(await screen.findByText('previously sent input')).toBeVisible();
    expect(screen.getByText('Prompt.LastRequestDescription')).toBeVisible();
    expect(screen.queryByText('Prompt.NextRequestDescription')).not.toBeInTheDocument();
    expect(screen.queryByText('current unsent input')).not.toBeInTheDocument();
    expect(screen.queryByText(/Prompt.LastUpdated/)).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Prompt.ShowPreview' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Prompt.ShowEditor' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('save-to-definition-button')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Prompt.Edit' })).not.toBeInTheDocument();
    expect(prepare.mock.calls[1][0]).toEqual({ requestId: 'request-ui-1', conversationId: 'conversation', source: 'last-request' });
    await user.click(nextButton);
    expect(await screen.findByText('current unsent input')).toBeVisible();
    expect(screen.getByRole('switch', { name: 'Prompt.ShowPreview' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Prompt.ShowEditor' })).toBeChecked();
    expect(prepare.mock.calls[2][0]).toEqual({ requestId: 'request-ui-2', conversationId: 'conversation', inputText: 'draft' });
    expect(release).toHaveBeenCalledWith({ sessionId: last.sessionId, expectedRevision: last.revision });
    await user.click(lastButton);
    expect(await screen.findByRole('alert')).toHaveTextContent('Prompt.LastRequestUnavailable');
    expect(lastButton).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByTestId('prompt-preview-execution-audit')).not.toBeInTheDocument();
    expect(prepare).toHaveBeenCalledTimes(4);
  });

  it.each([
    { historical: true, lastRequestUnavailable: false, message: 'Prompt.LastRequestFailed' },
    { historical: true, lastRequestUnavailable: undefined, message: 'Prompt.LastRequestFailed' },
    { historical: false, lastRequestUnavailable: false, message: 'Prompt.Progress.Error' },
  ])('shows a read error instead of missing history for $message (missing: $lastRequestUnavailable)', ({ historical, lastRequestUnavailable, message }) => {
    const state = previewState({ currentStep: 'error', lastRequestUnavailable });
    render(
      <TestWrapper>
        <PreviewTabsView isFullScreen={false} historical={historical} state={state} controller={previewController()} />
      </TestWrapper>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByText('Prompt.LastRequestUnavailable')).not.toBeInTheDocument();
  });

  it('should render dialog when open=true', async () => {
    const controller = previewController();
    const onClose = vi.fn();
    const result = {
      flatPrompts: [],
      processedPrompts: [],
      audit: auditExecution(),
    };
    const { rerender } = render(
      <TestWrapper>
        <PromptPreviewDialog
          agentId='conversation'
          agentDefinitionId='definition'
          state={previewState({ result })}
          controller={controller}
          open={true}
          onClose={onClose}
          inputText='test input'
        />
      </TestWrapper>,
    );

    expect(screen.getByRole('dialog', { name: 'Prompt.Preview' })).toBeVisible();
    expect(screen.queryByText('Prompt.Preview')).not.toBeInTheDocument();

    let previewSwitch = screen.getByRole('switch', { name: 'Prompt.ShowPreview' });
    let editorSwitch = screen.getByRole('switch', { name: 'Prompt.ShowEditor' });
    expect(previewSwitch).toBeChecked();
    expect(editorSwitch).not.toBeChecked();

    // A selected tree node reveals the editor without hiding preview, which is
    // the split-pane state used for prompt inspection and editing.
    rerender(
      <TestWrapper>
        <PromptPreviewDialog
          agentId='conversation'
          agentDefinitionId='definition'
          state={previewState({ formFieldsToScrollTo: ['plugins', 'search-plugin'], result })}
          controller={controller}
          open
          onClose={onClose}
          inputText='test input'
        />
      </TestWrapper>,
    );
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: 'Prompt.ShowEditor' })).toBeChecked();
    });
    previewSwitch = screen.getByRole('switch', { name: 'Prompt.ShowPreview' });
    editorSwitch = screen.getByRole('switch', { name: 'Prompt.ShowEditor' });
    expect(previewSwitch).toBeChecked();
    expect(editorSwitch).toBeChecked();

    // Check that tabs are visible (labels come from translation keys)
    expect(screen.getByRole('tab', { name: /Tree/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Flat/ })).toBeInTheDocument();

    // Either pane may be hidden independently, but the last visible pane is
    // never allowed to disappear and leave an empty workspace.
    expect(togglePromptPreviewPane({ preview: true, edit: true }, 'preview')).toEqual({
      preview: false,
      edit: true,
    });
    expect(togglePromptPreviewPane({ preview: false, edit: true }, 'edit')).toEqual({
      preview: false,
      edit: true,
    });
  });

  // IMPROVED: Example of testing with state changes using real store
  it('should handle loading states properly', async () => {
    vi.useFakeTimers();

    const controller = previewController();
    const { rerender } = render(
      <TestWrapper>
        <PromptPreviewDialog
          agentId='conversation'
          agentDefinitionId='definition'
          state={previewState({ loading: true, progress: 0.5, currentStep: 'starting' })}
          controller={controller}
          open={true}
          onClose={vi.fn()}
          inputText='test input'
        />
      </TestWrapper>,
    );

    // PreviewProgressBar is debounced to avoid flashing
    act(() => {
      vi.advanceTimersByTime(250);
    });

    // Should show loading indicator via visible text
    expect(screen.getByText('Prompt.Progress.Starting')).toBeInTheDocument();
    expect(screen.getByText('Prompt.Progress.LivePreview')).toBeInTheDocument();
    expect(screen.getByText(/50%/)).toBeInTheDocument();

    rerender(
      <TestWrapper>
        <PromptPreviewDialog
          agentId='conversation'
          agentDefinitionId='definition'
          state={previewState({ loading: false, progress: 1, currentStep: 'complete' })}
          controller={controller}
          open={true}
          onClose={vi.fn()}
          inputText='test input'
        />
      </TestWrapper>,
    );
    expect(screen.queryByText('Prompt.Progress.LivePreview')).not.toBeInTheDocument();

    vi.useRealTimers();
  });

  it('renders the exact execution request with compaction, history, current input, and provider route', async () => {
    const user = userEvent.setup();
    const controller = previewController();
    const state = previewState({
      activeTab: 'flat',
      result: {
        flatPrompts: [{ role: 'system', content: 'renderer approximation must not win' }],
        processedPrompts: [],
        audit: auditExecution(),
      },
    });
    render(
      <TestWrapper>
        <PreviewTabsView isFullScreen={false} state={state} controller={controller} />
      </TestWrapper>,
    );

    for (
      const exactContent of [
        'system exact',
        'durable compaction one',
        'historical user turn',
        'historical assistant turn',
        'current unsent input',
      ]
    ) {
      expect(screen.getByText(exactContent)).toBeInTheDocument();
    }
    expect(screen.queryByText('renderer approximation must not win')).not.toBeInTheDocument();
    expect(screen.getByText(/Prompt.MessageCount.*4/u)).toBeInTheDocument();
    expect(screen.getByText(/Prompt.CompactionSummaryCount.*2/u)).toBeInTheDocument();

    const modelRequestButton = screen.getByRole('button', { name: 'Prompt.ModelRequest' });
    expect(modelRequestButton).toBeEnabled();
    await user.click(modelRequestButton);
    await waitFor(() => {
      expect(controller.getAuditDetail).toHaveBeenCalledOnce();
    });
    const exactRequest = await screen.findByTestId('prompt-preview-audit-detail');
    expect(exactRequest).toHaveTextContent('provider-exact');
    expect(exactRequest).toHaveTextContent('logical-exact');
    expect(exactRequest).toHaveTextContent('wire-exact');
    expect(exactRequest).toHaveTextContent('responses');
  });

  it('localizes built-in paths and inline sources without changing request text, custom captions or editor IDs', async () => {
    const user = userEvent.setup();
    const controller = previewController();
    const audit = auditExecution();
    const item = audit.initialPage.items[0];
    item.source = 'prompt';
    item.promptPath = [{ id: 'builtin-system', fieldPaths: ['prompts', 'builtin-system'] }];
    item.inlineSources = [
      { id: 'workspaces-list-default', depth: 1, caption: 'Available Workspaces' },
      { id: 'ask-question-tool-list-123', depth: 1, caption: 'Ask Question Tools' },
      { id: 'spawnAgent-tool-list-123', depth: 1, caption: 'My delegated tasks' },
      { id: 'custom', depth: 1, caption: 'Goal' },
    ];
    item.preview = 'builtin-system: Available Workspaces';
    const original = structuredClone(item);
    const state = previewState({ result: { flatPrompts: [], processedPrompts: [], audit } });
    render(
      <TestWrapper>
        <PreviewTabsView isFullScreen={false} state={state} controller={controller} />
      </TestWrapper>,
    );
    expect(screen.getByText('Schema.WorkspacesList.Title')).toBeVisible();
    expect(screen.getByText('Prompt.BuiltinSource.AskQuestion')).toBeVisible();
    expect(screen.getByText('My delegated tasks')).toBeVisible();
    expect(screen.getByText('Goal')).toBeVisible();
    expect(screen.getByText('builtin-system: Available Workspaces')).toBeVisible();
    const system = screen.getByText('Prompt.AuditSource.System');
    await user.click(within(system).getByRole('button', { name: 'Prompt.Edit' }));
    expect(controller.setFormFieldsToScrollTo).toHaveBeenCalledWith(['prompts', 'builtin-system']);
    expect(item).toEqual(original);
  });

  it('also localizes later history pages and preserves a renamed built-in system prompt', async () => {
    const user = userEvent.setup();
    const controller = previewController();
    const audit = auditExecution('last');
    const page = audit.initialPage;
    page.hasMoreAfter = true;
    page.nextCursor = 'next';
    page.totalEntries += 1;
    const later = {
      ...page.items[0],
      entryId: 'later',
      entryIndex: page.items.length,
      promptPath: [{ id: 'builtin-system', caption: 'My system rules' }],
      inlineSources: [{ id: 'builtin:goal', caption: 'Goal', depth: 1 }],
    };
    vi.mocked(controller.getAuditPage).mockResolvedValueOnce({ ...page, hasMoreAfter: false, items: [later] });
    const state = previewState({ result: { flatPrompts: [], processedPrompts: [], audit } });
    render(
      <TestWrapper>
        <PreviewTabsView isFullScreen={false} historical state={state} controller={controller} />
      </TestWrapper>,
    );
    await user.click(screen.getByRole('button', { name: 'Prompt.NextPage' }));
    expect(await screen.findByText('Prompt.BuiltinSource.Goal')).toBeVisible();
    expect(screen.getByText('My system rules')).toBeVisible();
    expect(later.inlineSources[0].caption).toBe('Goal');
  });

  it('groups generated tool prompts in an expandable tree and forwards the selected editor path', async () => {
    const user = userEvent.setup();
    const controller = previewController();
    const audit = auditExecution();
    audit.initialPage.items[0].promptPath = [
      { id: 'tools', caption: 'Wiki tools' },
      { id: 'search-tools', caption: 'Search tools', fieldPaths: ['plugins', 'search-plugin'] },
    ];
    const state = previewState({
      result: {
        flatPrompts: [],
        processedPrompts: [],
        audit,
      },
    });
    render(
      <TestWrapper>
        <PreviewTabsView isFullScreen={false} state={state} controller={controller} />
      </TestWrapper>,
    );

    const search = screen.getByText('Search tools');
    const wiki = screen.getByText('Wiki tools');
    expect(search).toBeVisible();
    await user.click(wiki);
    expect(search).not.toBeVisible();
    await user.click(wiki);
    await user.click(within(search).getByRole('button', { name: 'Prompt.Edit' }));
    expect(controller.setFormFieldsToScrollTo).toHaveBeenLastCalledWith(['plugins', 'search-plugin']);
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
    currentPlugin: null,
    result: null,
    lastUpdated: null,
    formFieldsToScrollTo: [],
    ...overrides,
  };
}

function previewController(): PromptPreviewController {
  return {
    generate: vi.fn(async () => null),
    getAuditPage: vi.fn(async () => auditExecution().initialPage),
    getAuditDetail: vi.fn(async request => ({
      sessionId: request.sessionId,
      revision: request.expectedRevision,
      target: request.target,
      canonicalUtf8: new TextEncoder().encode(
        '{"apiMode":"responses","logicalModelId":"logical-exact","providerId":"provider-exact","wireModelId":"wire-exact"}',
      ),
      complete: true,
    })),
    setActiveTab: vi.fn(),
    setFormFieldsToScrollTo: vi.fn(),
  } as unknown as PromptPreviewController;
}

function auditExecution(source: 'next' | 'last' = 'next') {
  const store = new PromptPreviewAuditSessionStore({
    createSessionId: () => `session-ui-${source}`,
    createRevision: () => `revision-ui-${source}`,
  });
  const execution = store.createSession({
    request: {
      providerId: 'provider-exact',
      logicalModelId: 'logical-exact',
      wireModelId: 'wire-exact',
      apiMode: 'responses',
      messages: [
        { role: 'system', content: 'system exact' },
        { role: 'assistant', content: 'durable compaction one' },
        { role: 'user', content: 'historical user turn' },
        { role: 'assistant', content: 'historical assistant turn' },
        { role: 'user', content: source === 'last' ? 'previously sent input' : 'current unsent input' },
      ],
    },
    sources: [
      'system',
      'context-compaction-summary',
      'conversation-message',
      'conversation-message',
      source === 'last' ? 'conversation-message' : 'preview-input',
    ],
    compactionSummaryCount: 2,
  });
  return { ...execution, contextStats: { messageCount: 4, compactionSummaryCount: 2 } };
}
