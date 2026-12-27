// @vitest-environment node
import { wikiPromptTags } from '@memeloop/tiddlywiki';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ITiddlyWiki } from 'tiddlywiki';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { wikiGuide } from './guide';

const { TiddlyWiki } = createRequire(import.meta.url)('tiddlywiki') as { TiddlyWiki: () => ITiddlyWiki };
const board = '$:/plugins/first/board';
const other = '$:/plugins/second/board';
const { Describe: describeTag, DataSource: dataSourceTag, Actions: actionsTag } = wikiPromptTags;
const scope = { readOnly: false, modules: [] };
const prompts = [
  { title: `${board}/Intro`, tags: [describeTag], plugin: board, text: 'Task board' },
  { title: 'Board data', tags: [dataSourceTag], text: 'Cards', filter: '[tag[Card]]' },
  { title: 'Board actions', tags: [actionsTag], plugin: board, text: 'List cards' },
];
let tw: ITiddlyWiki;
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'tidgi-guide-'));
  tw = TiddlyWiki();
  tw.boot.argv = [directory, '--version'];
  const preload = (title: string, items: Array<{ title: string; tags: string[]; text: string }>) => {
    tw.preloadTiddler({
      title,
      type: 'application/json',
      'plugin-type': 'plugin',
      text: JSON.stringify({ tiddlers: Object.fromEntries(items.map(item => [item.title, item])) }),
    });
  };
  preload(board, prompts);
  preload(other, [
    { title: `${other}/Intro`, tags: [describeTag], text: 'Another board' },
    { title: `${board}/Foreign`, tags: [actionsTag], text: 'Other plugin' },
    ...[describeTag, dataSourceTag, actionsTag].map(tag => ({ title: `Fake ${tag}`, tags: [tag], plugin: board, text: 'Forged' })),
  ]);
  await new Promise<void>(resolve => {
    tw.boot.boot(resolve);
  });
});

afterAll(async () => {
  if (directory) await rmdir(directory);
});

it('uses the actual plugin for every prompt, rejecting forged fields and extra local titles in installed namespaces', () => {
  const { wiki } = tw;
  const guide = wikiGuide(tw, 'test');
  for (const tag of [describeTag, dataSourceTag, actionsTag]) {
    wiki.addTiddlers([
      { title: `Loose ${tag}`, tags: [tag], plugin: board, text: 'Forged' },
      { title: `${board}/Extra ${tag}`, tags: [tag], text: 'Forged' },
    ]);
  }
  const snapshot = guide.list(scope);
  expect(snapshot.summary).toContain(`${board} (und) ${board}/Intro: Task board`);
  expect(snapshot.summary).toContain(`${other} (und) ${other}/Intro: Another board`);
  const search = (source: string, query: string) => guide.run(scope, 'wiki_plugin_guide', { operation: 'search', query, source }, snapshot.revision);
  return Promise.all([
    expect(search(board, 'Fake')).resolves.toMatchObject({ total: 0 }),
    expect(search(board, 'Extra')).resolves.toMatchObject({ total: 0 }),
    expect(search('local', 'Extra')).resolves.toMatchObject({ total: 3 }),
    expect(search(other, 'Foreign')).resolves.toMatchObject({ items: [{ title: `${board}/Foreign`, source: other }] }),
  ]);
});

it.each(prompts)('pins the origin of $title even for a byte-identical local override', async prompt => {
  const { wiki } = tw;
  const guide = wikiGuide(tw, 'test');
  const original = guide.list(scope);
  wiki.addTiddler(prompt);
  try {
    const overridden = guide.list(scope);
    expect(overridden.summary).toBe(original.summary);
    expect(overridden.revision).not.toBe(original.revision);
    await expect(guide.run(scope, 'wiki_plugin_guide', { operation: 'read', title: prompt.title }, original.revision)).rejects.toThrow('changed');
  } finally {
    wiki.deleteTiddler(prompt.title);
  }
  expect(guide.list(scope)).toEqual(original);
});

it('allows local edits but never reassigns an override to a different plugin', async () => {
  const { wiki } = tw;
  const title = 'Board actions';
  wiki.addTiddler({ title, tags: [actionsTag], text: 'Local instructions' });
  try {
    const guide = wikiGuide(tw, 'test');
    const read = () => guide.run(scope, 'wiki_plugin_guide', { operation: 'read', title }, guide.list(scope).revision);
    await expect(read()).resolves.toMatchObject({ title, source: board, origin: 'override', text: 'Local instructions' });
    wiki.setText(title, 'plugin', undefined, other);
    await expect(read()).resolves.toMatchObject({ title, source: board, origin: 'override' });
  } finally {
    wiki.deleteTiddler(title);
  }
});
