// @vitest-environment node
import { dialog } from 'electron';
import { expect, it, vi } from 'vitest';
import { confirmWikiWorkflow } from '../wikiWorkflowConsent';

vi.hoisted(() => {
  vi.resetModules();
});
vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() } }));
vi.mock('@services/libs/i18n', () => ({ i18n: { t: (key: string) => key } }));

it('defaults to cancellation and shows host provenance and exact code revision before approval', async () => {
  const review = () =>
    confirmWikiWorkflow({
      label: 'Review\n\u202Euntrusted',
      key: 'key',
      identity: 'identity',
      source: 'not evaluated',
      info: {
        workspaceId: 'one',
        workspaceName: 'Notes',
        title: 'Declaration',
        entry: 'review.mjs',
        metadataTitle: 'Details',
        loopId: 'agent-agent-loop',
        approved: false,
        digest: '012345',
        version: '2',
        permissions: 'write',
      },
      origins: ['override:$:/plugins/test', 'shadow:$:/plugins/test', 'local'],
    });
  const prompt = vi.mocked(dialog.showMessageBox);
  prompt.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
  expect(await review()).toBe(false);
  expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
    type: 'warning',
    message: 'agent:Workflow.TrustWarning',
    defaultId: 0,
    cancelId: 0,
    buttons: ['Cancel', 'agent:Workflow.TrustVersion'],
    detail: [
      'Wiki: Notes (one)',
      'agent:Workflow.Label: Review  untrusted · agent-agent-loop',
      'SHA-256: 012345',
      'review.mjs — override:$:/plugins/test',
      'Declaration — shadow:$:/plugins/test',
      'Details — local',
      'agent:Workflow.CodeVersion: 2',
      'agent:Workflow.DeclaredPermissions: write',
    ].join('\n'),
  }));
  prompt.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
  expect(await review()).toBe(true);
});
