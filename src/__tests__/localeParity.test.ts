/** @vitest-environment node */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const localesDirectory = path.join(process.cwd(), 'localization', 'locales');
const locales = fs.readdirSync(localesDirectory, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .map(entry => entry.name);

function flattenValues(value: unknown, prefix = '', values: Record<string, string> = {}): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    values[prefix] = String(value);
    return values;
  }
  for (const [key, child] of Object.entries(value)) {
    flattenValues(child, prefix ? `${prefix}.${key}` : key, values);
  }
  return values;
}

function interpolationVariables(value: string): string[] {
  return [...value.matchAll(/{{\s*([^}\s]+)\s*}}/g)].map(match => match[1]).sort();
}

describe.each(['agent', 'translation'])('%s locale resources', namespace => {
  const readLocale = (locale: string) => flattenValues(JSON.parse(fs.readFileSync(path.join(localesDirectory, locale, `${namespace}.json`), 'utf8')));
  const english = readLocale('en');

  it.each(locales)('%s contains nonempty translations with matching interpolation variables', locale => {
    const translated = readLocale(locale);
    expect(Object.entries(translated).filter(([, value]) => value.trim() === '')).toEqual([]);
    for (const [key, value] of Object.entries(english)) {
      expect(translated, key).toHaveProperty([key]);
      expect(interpolationVariables(translated[key]), key).toEqual(interpolationVariables(value));
    }
  });
});

it.each(locales)('%s labels tool groups separately from callable tools and uses current names in prompts', locale => {
  const readAgent = (name: string) => flattenValues(JSON.parse(fs.readFileSync(path.join(localesDirectory, name, 'agent.json'), 'utf8')));
  const agent = readAgent(locale);
  const prefix = 'Prompt.ToolNames.';
  const names = (resource: Record<string, string>) => Object.keys(resource).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)).sort();
  const ids = names(agent);
  expect(ids).toEqual(names(readAgent('en')));
  const groups = [
    'alarmClock',
    'backlinks',
    'conversationTrash',
    'editAgentDefinition',
    'editTiddler',
    'getErrors',
    'git',
    'listTiddlers',
    'mcpClient',
    'recent',
    'toc',
    'webFetch',
    'wikiOperation',
    'wikiSearch',
    'workspacesList',
    'zxScript',
  ];
  expect(ids).toEqual(expect.arrayContaining([
    ...groups,
    'agent-delegate',
    'ask-question',
    'run-tool-script',
    'conversation-get',
    'conversation-update',
    'folder-list',
    'wiki-create',
    'tiddler-list',
    'conversation-set-avatar',
    'image-generate',
    'schedule-create',
    'schedule-list',
    'schedule-update',
    'schedule-delete',
    'background-task-on-finish',
    'background-task-read',
    'conversation-trash',
    'conversation-purge',
    'git-run',
    'mcp-call',
    'mcp-discover',
    'web-fetch',
    'wiki-list',
    'tiddler-read',
    'tiddler-put',
    'tiddler-patch',
    'tiddler-delete',
    'wiki-run-action',
  ]));
  for (const id of ids) {
    if (!groups.includes(id) && !['goal', 'orchestration'].includes(id)) expect(id).toMatch(/^[a-z]+(?:-[a-z]+)+$/u);
    expect(agent[prefix + id]).not.toBe(id);
  }
  expect(ids).not.toContain('schedule-task');
  expect(ids).not.toContain('background-task-list');
  expect(ids).not.toContain('background-task-get');
  expect(ids).not.toContain('wiki-operation');
  expect(agent[`${prefix}conversation-trash`]).not.toBe(agent[`${prefix}conversation-purge`]);
  expect(agent[`${prefix}schedule-create`]).not.toBe(agent[`${prefix}background-task-on-finish`]);
  const avatar = agent['Chat.Participant.GeneratePrompt'];
  expect(avatar).toMatch(/image-generate.*conversation-set-avatar/u);
  expect(avatar).not.toMatch(/generateImage|updateAvatar/u);
  expect(interpolationVariables(avatar)).toEqual(['name']);
  expect(agent['Schema.AlarmClock.TaskIdDescription']).toMatch(/schedule-create.*schedule-list/u);
  expect(agent['ConversationHistory.TrashTool']).not.toMatch(/purge/u);
});

it.each(locales)('%s uses workflow terminology in the editor and device settings', locale => {
  const agent = flattenValues(JSON.parse(fs.readFileSync(path.join(localesDirectory, locale, 'agent.json'), 'utf8')));
  const general = flattenValues(JSON.parse(fs.readFileSync(path.join(localesDirectory, locale, 'translation.json'), 'utf8')));
  const labels = [
    ...Object.entries(agent)
      .filter(([key]) => (key.startsWith('LoopScript.') && key !== 'LoopScript.Source') || key.endsWith('FrameworkConfig'))
      .map(([, value]) => value),
    agent['Workflow.RemoteSuspended'],
    agent['Workflow.SwitchFailed'],
    agent['Workflow.Default'],
    general['DeviceNetwork.SyncWorkflow'],
  ];
  for (const text of labels) {
    // The Russian label changes case in phrases such as “workflow settings”.
    if (locale === 'ru') expect(text).toMatch(/рабоч(?:ий процесс|его процесса)/iu);
    else expect(text.toLowerCase()).toContain(agent['Workflow.Label'].toLowerCase());
  }
  expect(agent['LoopScript.Description']).toContain('JavaScript');
  expect(labels.join('\n')).not.toMatch(/\b(?:loopId|agentFrameworkConfig|agent framework|mjs)\b/iu);
});

it.each([
  ['en', 'en'],
  ['fr', 'fr'],
  ['ja', 'ja'],
  ['ru', 'ru'],
  ['zh-Hans', 'zh_CN'],
  ['zh-Hant', 'zh_TW'],
])('%s maps scheduled task descriptions to the matching cron locale', (locale, descriptionLocale) => {
  const resource = flattenValues(JSON.parse(fs.readFileSync(path.join(localesDirectory, locale, 'agent.json'), 'utf8')));
  expect(resource['EditAgent.ScheduleCronLocale.cronDescriptionText']).toBe(descriptionLocale);
});
