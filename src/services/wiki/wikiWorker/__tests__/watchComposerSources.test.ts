// @vitest-environment node
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ITiddlyWiki } from 'tiddlywiki';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { watchComposerSources } from '../watchComposerSources';

const { TiddlyWiki } = createRequire(import.meta.url)('tiddlywiki') as { TiddlyWiki: () => ITiddlyWiki };
const tags = ['$:/tags/AI/Workflow'];
let tw: ITiddlyWiki;
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'tidgi-composer-'));
  tw = TiddlyWiki();
  tw.boot.argv = [directory, '--version'];
  await new Promise<void>(resolve => {
    tw.boot.boot(resolve);
  });
});

afterAll(async () => {
  if (directory) await rmdir(directory);
});

it('follows raw JSON in text/plain metadata across entry edits, replacement and deletion', () => {
  const { wiki } = tw;
  wiki.addTiddlers([
    { title: 'Flow', tags, 'ai-workflow': 'mjs@1', type: 'application/json', text: '{"metadata":"  Options  "}' },
    { title: 'Options', type: 'text/plain', text: '{"entry":"  Program  "}' },
    { title: 'Program', text: 'export default () => 1' },
  ]);
  const changed = watchComposerSources(wiki);
  wiki.setText('Program', 'text', undefined, 'export default () => 2');
  expect(changed('Program')).toBe(true);
  wiki.setText('Options', 'text', undefined, '{"entry":"Replacement"}');
  expect(changed('Options')).toBe(true);
  expect(changed('Program')).toBe(false);
  wiki.addTiddler({ title: 'Replacement', text: 'export default () => 3' });
  expect(changed('Replacement')).toBe(true);
  wiki.deleteTiddler('Options');
  expect(changed('Options')).toBe(true);
  expect(changed('Replacement')).toBe(false);
  wiki.addTiddler({ title: 'Options', text: '{"entry":"Program"}' });
  expect(changed('Options')).toBe(true);
  expect(changed('Program')).toBe(true);
  wiki.deleteTiddler('Flow');
  expect(changed('Flow')).toBe(true);
  expect(changed('Program')).toBe(false);
});

it('matches declaration > manifest > metadata precedence and tracks repairs without following malformed references', () => {
  const { wiki } = tw;
  const declaration = { title: 'Selection', tags, 'ai-workflow': 'mjs@1', type: 'application/json', metadata: 'Details' };
  const text = '{"metadata":"Ignored","entry":"Manifest entry"}';
  wiki.addTiddlers([
    { ...declaration, text, entry: 'Explicit entry' },
    { title: 'Details', type: 'text/plain', text: '{"entry":"Metadata entry"}' },
  ]);
  const changed = watchComposerSources(wiki);
  expect(changed('Ignored')).toBe(false);
  expect(changed('Explicit entry')).toBe(true);
  expect(changed('Manifest entry')).toBe(false);
  expect(changed('Metadata entry')).toBe(false);
  wiki.addTiddler({ ...declaration, text });
  expect(changed('Selection')).toBe(true);
  expect(changed('Manifest entry')).toBe(true);
  expect(changed('Explicit entry')).toBe(false);
  wiki.addTiddler({ ...declaration, text: '{"entry":null}' });
  expect(changed('Selection')).toBe(true);
  expect(changed('Metadata entry')).toBe(false);
  wiki.addTiddler({ ...declaration, text: '{}' });
  expect(changed('Selection')).toBe(true);
  expect(changed('Metadata entry')).toBe(true);
  for (const invalid of ['{', '[]', 'null', '{"entry":"Bad[title]"}', `{"entry":"Oversized"}${' '.repeat(32_768)}`]) {
    wiki.setText('Details', 'text', undefined, invalid);
    expect(changed('Details')).toBe(true);
    expect(changed('Metadata entry')).toBe(false);
    expect(changed('Bad[title]')).toBe(false);
    expect(changed('Oversized')).toBe(false);
  }
  wiki.setText('Details', 'text', undefined, '{"entry":"Repaired"}');
  expect(changed('Details')).toBe(true);
  expect(changed('Repaired')).toBe(true);
});

it('only tracks dependencies while the tagged declaration itself opts in to mjs@1', () => {
  const { wiki } = tw;
  const title = 'Protocol selection';
  wiki.addTiddlers([
    { title, tags, type: 'application/json', text: '{"ai-workflow":"mjs@1","metadata":"Protocol settings"}' },
    { title: 'Protocol settings', text: '{"entry":"Protocol script"}' },
  ]);
  const changed = watchComposerSources(wiki);
  expect(changed('Protocol settings')).toBe(false);
  expect(changed('Protocol script')).toBe(false);
  wiki.setText(title, 'ai-workflow', undefined, 'mjs@1');
  expect(changed(title)).toBe(true);
  expect(changed('Protocol settings')).toBe(true);
  expect(changed('Protocol script')).toBe(true);
  wiki.setText(title, 'ai-workflow', undefined, 'mjs@2');
  expect(changed(title)).toBe(true);
  expect(changed('Protocol settings')).toBe(false);
  expect(changed('Protocol script')).toBe(false);
});
