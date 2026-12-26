import { WikiChannel } from '@/constants/channels';
import type { IWikiWorkspace } from '@services/workspaces/interface';
import { describe, expect, it, vi } from 'vitest';
import { defaultWorkflowId, defaultWorkflowSendMode, desktopWorkflowId, hasKnowledgeTools, inlineWorkflowModulePrefix } from '../../workflowSettings';
import { createWorkflowKnowledge } from '../workflowKnowledge';

const note = { conversationId: 'fixture', title: 'Memeloop/fixture/peer-2-message', text: 'A verified result.' };

function fixture() {
  const workspace = { id: 'target', name: 'Fixture wiki', wikiFolderLocation: 'mock', readOnlyMode: false } as IWikiWorkspace;
  const authorize = vi.fn().mockResolvedValue({ noteHandoff: true, knowledgeWorkspaceId: workspace.id });
  const get = vi.fn().mockResolvedValue(workspace);
  const wikiOperationInServer = vi.fn();
  const port = createWorkflowKnowledge({ authorize, workspaces: { get }, wiki: { wikiOperationInServer } });
  return { workspace, authorize, get, wikiOperationInServer, port };
}

describe('Desktop workflow preferences', () => {
  it('shares builtin scripts by id, isolates inline scripts and falls back when a mode is removed', () => {
    const workflow = { kind: 'builtin' as const, id: defaultWorkflowId };
    expect(desktopWorkflowId({ id: 'one', workflow })).toBe(desktopWorkflowId({ id: 'two', workflow }));
    expect(desktopWorkflowId({ id: 'one' })).toBe(defaultWorkflowId);
    expect(desktopWorkflowId({ id: 'custom', workflow: { kind: 'specifier', specifier: 'custom' } })).toBe('specifier:custom');
    expect(desktopWorkflowId({ id: 'one', workflow: { kind: 'source', source: 'sensitive' } })).toBe('profile:one');
    const modes = { sendModes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] };
    expect(defaultWorkflowSendMode(modes, { defaultSendMode: 'b' })).toBe('b');
    expect(defaultWorkflowSendMode(modes, { defaultSendMode: 'b' }, { defaultSendMode: 'a' })).toBe('a');
    expect(defaultWorkflowSendMode(modes, { defaultSendMode: 'c' })).toBe('a');
    expect(defaultWorkflowSendMode({})).toBeUndefined();
  });

  it('isolates identical inline scripts by origin, never by file name or portable metadata', () => {
    const workflow = Object.freeze({ kind: 'source' as const, source: 'same source', name: 'same.mjs' });
    const persona = Object.freeze({ id: 'persona', workflow, metadata: Object.freeze({ profileId: 'untrusted', inlineOrigin: 'forged' }) });
    const bound = (origin: string) => ({ ...persona, workflow: { ...workflow, name: `${inlineWorkflowModulePrefix}${origin}` } });
    const first = bound('first');
    const second = bound('second');
    expect(desktopWorkflowId(first)).toBe('profile:first');
    expect(desktopWorkflowId(second)).toBe('profile:second');
    expect(desktopWorkflowId(persona)).toBe('profile:persona');
    expect(desktopWorkflowId({ ...persona, id: 'different' })).toBe('profile:different');
    expect(desktopWorkflowId(structuredClone(bound('custom:assistant.mjs')))).toBe('profile:custom:assistant.mjs');
  });

  it('respects explicit selection, exclusions and interactive wiki approvals', () => {
    const allowedTools = ['wikiOperation', 'wikiSearch'];
    expect(hasKnowledgeTools({ toolPolicy: { allowedTools } })).toBe(true);
    expect(hasKnowledgeTools({ toolPolicy: { allowedTools: [] } })).toBe(false);
    expect(hasKnowledgeTools({ toolPolicy: { allowedTools, disabledTools: ['wikiSearch'] } })).toBe(false);
    expect(hasKnowledgeTools({ toolPolicy: { allowedTools, disabledTools: ['wiki-operation'] } })).toBe(false);
    expect(hasKnowledgeTools({ toolPolicy: { allowedTools, options: { wikiOperation: { approval: { mode: 'confirm' } } } } })).toBe(false);
  });
});

describe('Desktop workflow knowledge handoff (in-memory wiki)', () => {
  it('writes to the opted-in ID, verifies exact text and reuses the same version on retry', async () => {
    const { port, get, wikiOperationInServer } = fixture();
    wikiOperationInServer.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValue(note.text);
    const reference = await port.writeAndRead(note);
    expect(JSON.parse(reference)).toEqual({ workspaceId: 'target', workspaceName: 'Fixture wiki', title: note.title });
    expect(await port.writeAndRead(note)).toBe(reference);
    expect(get).toHaveBeenCalledWith('target');
    expect(wikiOperationInServer.mock.calls.map(([operation]) => String(operation))).toEqual([
      WikiChannel.getTiddlerText,
      WikiChannel.addTiddler,
      WikiChannel.getTiddlerText,
      WikiChannel.getTiddlerText,
    ]);
    expect(wikiOperationInServer.mock.calls[1]).toMatchObject([WikiChannel.addTiddler, 'target', [note.title, note.text, '{"type":"text/plain"}', '{"withDate":true}'], undefined]);
  });

  it('never writes without consent, to a read-only wiki, outside the conversation, or after cancellation', async () => {
    const { workspace, port, authorize, wikiOperationInServer } = fixture();
    authorize.mockResolvedValueOnce({ noteHandoff: false, knowledgeWorkspaceId: 'target' });
    await expect(port.writeAndRead(note)).rejects.toThrow('not_authorized');
    await expect(port.writeAndRead({ ...note, title: 'Memeloop/other/x' })).rejects.toThrow('not_authorized');
    workspace.readOnlyMode = true;
    await expect(port.writeAndRead(note)).rejects.toThrow('workspace_unavailable');
    await expect(port.writeAndRead({ ...note, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(wikiOperationInServer).not.toHaveBeenCalled();
  });

  it('refuses to overwrite a different version or return an unverified reference', async () => {
    const { port, wikiOperationInServer } = fixture();
    wikiOperationInServer.mockResolvedValueOnce('User edit');
    await expect(port.writeAndRead(note)).rejects.toThrow('version_conflict');
    expect(wikiOperationInServer).toHaveBeenCalledTimes(1);
    wikiOperationInServer.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce('different');
    await expect(port.writeAndRead(note)).rejects.toThrow('verification_failed');
  });
});
