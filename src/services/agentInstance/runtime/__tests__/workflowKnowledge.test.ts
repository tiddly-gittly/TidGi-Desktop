import { WorkspaceType } from '@services/workspaces/workspaceType';
import { type AgentDefinition, resolveWorkflowSettings, type WorkflowSettings } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';
import { defaultWorkflowId, defaultWorkflowSendMode, desktopWorkflowId, desktopWorkflowSettings, hasKnowledgeTools, inlineWorkflowModulePrefix } from '../../workflowSettings';

const profile: AgentDefinition = { id: 'assistant', name: 'Assistant', description: '', workflow: { kind: 'builtin', id: defaultWorkflowId } };
const workspace = { id: 'target', name: 'Team', wikiFolderLocation: 'mock', workspaceType: WorkspaceType.folder };
const enabled = { threshold: 0.75, noteHandoff: true, knowledgeWorkspaceId: workspace.id };
const disabled = { threshold: 0.75, noteHandoff: false };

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
    expect(hasKnowledgeTools({ toolPolicy: { allowedTools: ['wikiSearch'] } })).toBe(false);
    expect(hasKnowledgeTools({ toolPolicy: { allowedTools: ['wikiOperation'] } })).toBe(false);
    expect(hasKnowledgeTools({ toolPolicy: { allowedTools, disabledTools: ['tiddler-delete'] } })).toBe(true);
    expect(hasKnowledgeTools({ toolPolicy: { allowedTools, options: { wikiOperation: { approval: { mode: 'confirm' } } } } })).toBe(false);
    expect(hasKnowledgeTools({ toolPolicy: { allowedTools, options: { wikiSearch: { approval: { mode: 'confirm' } } } } })).toBe(false);
  });
});

describe('Desktop workflow knowledge handoff settings', () => {
  const preferences = { [defaultWorkflowId]: Object.freeze(enabled) };

  it('passes the exact local ID through a select with no static options and rechecks it on each resolution', async () => {
    const get = vi.fn().mockResolvedValueOnce(workspace).mockResolvedValueOnce({ ...workspace, hibernated: true });
    const values = await desktopWorkflowSettings(profile, preferences, { get });
    expect(get).toHaveBeenCalledWith(workspace.id);
    expect(values).toEqual(enabled);
    expect(resolveWorkflowSettings({
      settings: {
        threshold: { type: 'number', label: 'Threshold' },
        noteHandoff: { type: 'boolean', label: 'Notes', requires: 'knowledge.readWrite', default: false },
        knowledgeWorkspaceId: { type: 'select', label: 'Wiki' },
      },
    }, values)).toEqual(enabled);
    expect(await desktopWorkflowSettings(profile, preferences, { get })).toEqual(disabled);
  });

  it('does not infer consent or a target from another workflow or a malformed preference', async () => {
    const get = vi.fn();
    const other: AgentDefinition = { ...profile, workflow: { kind: 'source', source: 'custom' } };
    expect(await desktopWorkflowSettings(other, preferences, { get })).toEqual({ noteHandoff: false });
    const invalid: WorkflowSettings[] = [
      { ...enabled, noteHandoff: false },
      { ...enabled, noteHandoff: 'true' },
      { threshold: 0.75, noteHandoff: true },
      { threshold: 0.75, knowledgeWorkspaceId: workspace.id },
      ...['', ' ', ' target ', 4, true].map(knowledgeWorkspaceId => ({ ...enabled, knowledgeWorkspaceId })),
    ];
    for (const values of invalid) {
      expect(await desktopWorkflowSettings(profile, { [defaultWorkflowId]: values }, { get })).toEqual(disabled);
    }
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['wikiSearch', 'wikiOperation', 'tiddler-read', 'tiddler-search', 'tiddler-put', 'knowledge.getTiddler', 'wiki-operation'])('honors the %s exclusion', async id => {
    const get = vi.fn();
    const restricted = { ...profile, toolPolicy: { allowedTools: ['wikiSearch', 'wikiOperation'], disabledTools: [id] } };
    expect(await desktopWorkflowSettings(restricted, preferences, { get })).toEqual(disabled);
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    { id: workspace.id, name: 'Not a Wiki' },
    { ...workspace, wikiFolderLocation: '' },
    { ...workspace, id: 'other' },
    { ...workspace, readOnlyMode: true },
    { ...workspace, isSubWiki: true, mainWikiID: 'other' },
    { ...workspace, workspaceType: WorkspaceType.html },
  ])('never substitutes another workspace when the lookup returns %j', async result => {
    const get = vi.fn().mockResolvedValue(result);
    expect(await desktopWorkflowSettings(profile, preferences, { get })).toEqual(disabled);
    expect(get.mock.calls).toEqual([[workspace.id]]);
  });

  it('keeps other settings when the workspace lookup fails', async () => {
    const get = vi.fn().mockRejectedValue(new Error('unavailable'));
    expect(await desktopWorkflowSettings(profile, preferences, { get })).toEqual(disabled);
  });
});
