import type { AgentDefinition } from 'memeloop';
import { describe, expect, it } from 'vitest';

import { appliedPromptChanges, personaConfig, visiblePromptTrees } from '../personaConfig';
import { promptToolGroups, togglePromptTool } from '../promptEditorConfig';

const definition: AgentDefinition = {
  id: 'memeloop:general-assistant',
  name: 'Customized assistant',
  description: 'Keep me',
  workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
  contributions: {
    prompts: [{ id: 'system', enabled: true, text: 'Custom prompt' }],
    settings: { review: true },
    promptTrees: { review: [{ id: 'system', text: 'Review rules' }], summary: [{ id: 'system', text: 'Summary rules' }] },
  },
  toolPolicy: {
    options: { wikiSearch: { sourceType: 'custom-wiki' } },
    disabledTools: ['wikiSearch', 'customTool'],
  },
  workflowInputs: { notes: 'Private definition notes' },
};

describe('persona editing', () => {
  it('keeps settings, named trees, tool policy and inputs independent of identity and workflow', () => {
    const { contributions, toolPolicy, workflowInputs } = definition;
    expect(personaConfig(definition)).toStrictEqual({ contributions, toolPolicy, workflowInputs });
    expect(personaConfig({})).toStrictEqual({});
  });

  it('includes disabled and configured tools without copying the registry or changing options', () => {
    const config = personaConfig(definition);
    expect(promptToolGroups(config).map(group => group.id)).toEqual(['wikiSearch', 'customTool']);
    expect(config.toolPolicy?.options?.wikiSearch).toEqual({ sourceType: 'custom-wiki' });
    expect(togglePromptTool(config, 'wikiSearch', true).toolPolicy).toEqual({ options: definition.toolPolicy?.options, disabledTools: ['customTool'] });
    expect(definition.toolPolicy?.disabledTools).toEqual(['wikiSearch', 'customTool']);
  });

  it('treats current plugin names as opaque IDs regardless of the executor', () => {
    const groups = ['fullReplacement', 'dynamicPosition', 'todoWrite', 'manage-todo', 'tiddlywikiPlugin', 'tiddlywiki-plugin'];
    for (const remote of [false, true]) {
      const config = togglePromptTool({}, 'manage-todo', false);
      const rows = promptToolGroups(config, undefined, { groups, remote });
      expect(rows.map(row => row.id).sort()).toEqual([...groups].sort());
      expect(rows.filter(row => !row.checked).map(row => row.id)).toEqual(['manage-todo']);
      expect(togglePromptTool(config, 'manage-todo', true).toolPolicy?.disabledTools).toEqual([]);
    }
  });

  it('uses the supplied call names for partial, full and inherited exclusions', () => {
    const calls = ['plugin.fetch', 'plugin.write'];
    const catalog = { remote: true, groups: ['plugin', ...calls], callsByGroup: { plugin: calls } };
    const inherited = { toolPolicy: { disabledTools: ['plugin.write'] } };
    const [mixed] = promptToolGroups({}, inherited, catalog);
    expect(mixed).toMatchObject({ id: 'plugin', locked: false, partial: true, enableOnClick: false });
    const config = { toolPolicy: { disabledTools: ['plugin.fetch', 'unrelated'] } };
    expect(promptToolGroups(config, inherited, catalog)).toMatchObject([{ id: 'plugin', checked: false, partial: false, locked: false }]);
    expect(promptToolGroups({}, { toolPolicy: { disabledTools: calls } }, catalog)).toMatchObject([{ checked: false, partial: false, locked: true }]);
    const [row] = promptToolGroups(config, undefined, catalog);
    expect(row).toMatchObject({ checked: false, partial: true, enableOnClick: true });
    expect(togglePromptTool(config, row.id, true, row.calls).toolPolicy?.disabledTools).toEqual(['unrelated']);
    expect(promptToolGroups(config, undefined, { ...catalog, groups: calls }).map(tool => tool.id)).toEqual(calls);
  });

  it('changes only the disabled IDs when editing a definition', () => {
    const edited = { ...definition, ...togglePromptTool(personaConfig(definition), 'newTool', false) };
    expect(edited).toEqual({ ...definition, toolPolicy: { ...definition.toolPolicy, disabledTools: ['wikiSearch', 'customTool', 'newTool'] } });
    expect(edited.contributions).toBe(definition.contributions);
    expect(edited.workflowInputs).toBe(definition.workflowInputs);
    expect(edited.toolPolicy?.options).toBe(definition.toolPolicy?.options);
  });

  it('inherits missing trees but respects intentionally empty slots and main prompts', () => {
    const local = { contributions: { promptTrees: { review: [] } } };
    expect(visiblePromptTrees(local, definition)).toEqual({
      prompts: definition.contributions?.prompts,
      promptTrees: { review: [], summary: definition.contributions?.promptTrees?.summary },
    });
    expect(visiblePromptTrees({ contributions: { prompts: [] } }, definition).prompts).toEqual([]);
    expect(local.contributions).not.toHaveProperty('prompts');
  });

  it('copies applied trees and denials without copying chat settings, grants, tool options or private inputs', () => {
    const changes = appliedPromptChanges(definition, {
      contributions: { settings: { review: false }, prompts: [], promptTrees: { review: [] } },
      toolPolicy: { allowedTools: ['other'], options: { wikiSearch: { private: true } }, disabledTools: ['customTool', 'other'] },
      workflowInputs: { notes: 'Private chat notes' },
    });
    expect(changes).toStrictEqual({
      contributions: { ...definition.contributions, prompts: [], promptTrees: { ...definition.contributions?.promptTrees, review: [] } },
      toolPolicy: { ...definition.toolPolicy, disabledTools: ['wikiSearch', 'customTool', 'other'] },
    });
  });
});
