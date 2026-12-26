/** @vitest-environment node */
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

// The starter Wiki is a separate Git submodule. Type-checking the desktop
// bridge cannot detect a stale prebuilt plugin pinned in that repository.
it('ships the Persona editor and its React dependency in the starter Wiki', () => {
  const system = path.join(process.cwd(), 'template', 'wiki', 'tiddlers', 'system');
  const read = (file: string) => fs.readFileSync(path.join(system, file), 'utf8');
  const plugin = JSON.parse(read('$__plugins_linonetwo_tidgi-language-model.json')) as {
    title: string;
    dependents: string;
    text: string;
  };
  const { tiddlers } = JSON.parse(plugin.text) as { tiddlers: Record<string, { tags?: string; text: string }> };
  expect(plugin.title).toBe('$:/plugins/linonetwo/tidgi-language-model');
  expect(plugin.dependents.split(/\s+/u)).toContain('$:/plugins/linonetwo/tw-react');
  expect(read('$__plugins_linonetwo_tw-react.json.meta')).toMatch(/^title: \$:\/plugins\/linonetwo\/tw-react\s*$/mu);
  expect(fs.statSync(path.join(system, '$__plugins_linonetwo_tw-react.json')).size).toBeGreaterThan(0);
  expect(tiddlers[`${plugin.title}/SidebarTab`].tags).toContain('$:/tags/SideBar');

  const bridge: keyof IAgentInstanceService = 'getPersonaContributionsSchema';
  const components = tiddlers[`${plugin.title}/components.js`].text;
  expect(components.includes(bridge), `Starter Wiki must use ${bridge}`).toBe(true);
  expect(components.includes('agentFrameworkConfig'), 'Starter Wiki must not write retired configuration').toBe(false);
});
