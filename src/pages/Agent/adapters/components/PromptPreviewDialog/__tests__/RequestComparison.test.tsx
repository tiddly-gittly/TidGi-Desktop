import '@testing-library/jest-dom/vitest';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '@services/theme/defaultTheme';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PromptPreviewAuditSessionStore, type PromptPreviewClient, type PromptPreviewPrepareRequest } from 'memeloop';
import { useSyncExternalStore } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import * as desktop from '../../../DesktopPromptPreviewController';
import { PromptPreviewDialog } from '../index';

vi.mock('@/windows/Preferences/sections/ExternalAPI/useAgentFrameworkConfigManagement', () => ({
  useAgentFrameworkConfigManagement: () => ({ loading: false, config: { prompts: [], plugins: [] } }),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

function renderPreview() {
  let sequence = 0;
  const store = new PromptPreviewAuditSessionStore({ createSessionId: () => `audit-${++sequence}`, createRevision: () => `revision-${sequence}` });
  const prepare = vi.fn(async ({ source, inputText }: PromptPreviewPrepareRequest) =>
    store.createSession({
      request: {
        providerId: 'test',
        logicalModelId: 'model',
        wireModelId: 'model',
        apiMode: 'responses',
        messages: [{ role: 'system', content: 'common' }, { role: 'user', content: source ? 'sent' : inputText ?? '' }],
      },
      sources: ['system', source ? 'conversation-message' : 'preview-input'],
    })
  );
  const release = vi.fn<PromptPreviewClient['releaseAuditSession']>(async request => {
    store.release(request);
  });
  const detail = vi.fn<PromptPreviewClient['getAuditDetail']>(async request => {
    const chunk = store.getDetail(request);
    return { ...chunk, canonicalUtf8: new Uint8Array(chunk.canonicalUtf8) };
  });
  const cancel = vi.fn(async () => undefined);
  const factory = desktop.createDesktopPromptPreviewController;
  const create = () =>
    factory({
      bridge: { preparePromptPreviewExecutionModelRequest: prepare, cancelPromptPreview: cancel },
      previewClient: { getAuditPage: vi.fn(), getAuditDetail: detail, releaseAuditSession: release },
      createRequestId: () => `request-${prepare.mock.calls.length}`,
    });
  const controller = create();
  const createOther = vi.spyOn(desktop, 'createDesktopPromptPreviewController').mockImplementation(create);
  controller.open();

  function Connected() {
    const state = useSyncExternalStore(listener => controller.subscribe(listener), () => controller.getState());
    return <PromptPreviewDialog agentId='conversation' agentDefinitionId='definition' state={state} controller={controller} inputText='  draft  ' open onClose={vi.fn()} />;
  }
  const theme = createTheme(lightTheme, { components: { MuiDialog: { defaultProps: { container: () => document.getElementById('comparison-portal') } } } });
  const view = render(
    <ThemeProvider theme={theme}>
      <div id='comparison-portal' />
      <Connected />
    </ThemeProvider>,
  );
  return { view, controller, createOther, prepare, detail, release, cancel, store };
}

it('compares in either direction without replacing the displayed audit or adding a draft to history', async () => {
  const { createOther, prepare, detail, release, controller, store } = renderPreview();
  const compare = await screen.findByTestId('prompt-preview-compare');
  expect(createOther).not.toHaveBeenCalled();
  expect(detail).not.toHaveBeenCalled();
  fireEvent.click(compare);
  const summary = await screen.findByText(/First change: message #2/);
  expect(summary).toHaveTextContent('Common prefix: 0 tool definitions, 1 message');
  expect(prepare.mock.calls[1][0]).toEqual({ conversationId: 'conversation', requestId: 'request-1', source: 'last-request' });
  expect(release).toHaveBeenCalledWith({ sessionId: 'audit-2', expectedRevision: 'revision-2' });
  expect(controller.getState().result?.audit.sessionId).toBe('audit-1');
  fireEvent.click(screen.getByRole('button', { name: 'Prompt.LastRequest' }));
  await screen.findByText('sent');
  fireEvent.click(screen.getByTestId('prompt-preview-compare'));
  await screen.findByText(/First change: message #2/);
  expect(prepare.mock.calls[3][0]).toEqual({ conversationId: 'conversation', requestId: 'request-3', inputText: '  draft  ' });
  expect(detail.mock.calls.map(([request]) => request.sessionId)).toEqual(['audit-2', 'audit-1', 'audit-3', 'audit-4']);
  expect(store.size).toBe(1);
  expect(controller.getState().result?.audit.sessionId).toBe('audit-3');
});

it('distinguishes missing history from read errors and cancels a pending comparison on close', async () => {
  const { view, prepare, cancel, detail } = renderPreview();
  const compare = await screen.findByTestId('prompt-preview-compare');
  prepare.mockRejectedValueOnce(new Error('prompt_preview_last_request_unavailable'));
  fireEvent.click(compare);
  await screen.findByText(/is unavailable/);
  expect(detail).not.toHaveBeenCalled();
  prepare.mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(compare);
  await screen.findByText(/Could not compare requests/);
  prepare.mockImplementationOnce(() => new Promise(() => {}));
  fireEvent.click(compare);
  await waitFor(() => {
    expect(prepare).toHaveBeenCalledTimes(4);
  });
  view.unmount();
  expect(cancel).toHaveBeenCalledWith('request-3');
});
