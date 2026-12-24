// @vitest-environment node
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ITiddlyWiki } from 'tiddlywiki';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { wikiGuide, wikiPromptTags } from './guide';

const { TiddlyWiki } = createRequire(import.meta.url)('tiddlywiki') as { TiddlyWiki: () => ITiddlyWiki };
const board = '$:/plugins/first/board';
const other = '$:/plugins/second/board';
const { describeTag, dataSourceTag, actionsTag } = wikiPromptTags;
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
  const original = wikiGuide(wiki).directory;
  for (const tag of [describeTag, dataSourceTag, actionsTag]) {
    wiki.addTiddlers([
      { title: `Loose ${tag}`, tags: [tag], plugin: board, text: 'Forged' },
      { title: `${board}/Extra ${tag}`, tags: [tag], text: 'Forged' },
    ]);
  }
  const guide = wikiGuide(wiki);
  expect(guide.directory).toEqual(original);
  expect(guide.directory.summary.split('\n').sort()).toEqual([`${board}: Task board`, `${other}: Another board`]);
  expect(guide.instructions(board)).toEqual({
    pluginTitle: board,
    dataSources: [{ title: 'Board data', text: 'Cards', filter: '[tag[Card]]' }],
    actions: [{ title: 'Board actions', text: 'List cards' }],
  });
  expect(guide.instructions(other).actions).toEqual([{ title: `${board}/Foreign`, text: 'Other plugin' }]);
  expect(() => guide.instructions('board')).toThrow('rpc_resource_not_found');
});

it.each(prompts)('pins the origin of $title even for a byte-identical local override', prompt => {
  const { wiki } = tw;
  const original = wikiGuide(wiki);
  wiki.addTiddler(prompt);
  try {
    const overridden = wikiGuide(wiki);
    expect(overridden.directory.summary).toBe(original.directory.summary);
    expect(overridden.instructions(board)).toEqual(original.instructions(board));
    expect(overridden.directory.revision).not.toBe(original.directory.revision);
    expect(() => overridden.instructions(board, original.directory.revision)).toThrow('rpc_resource_not_found');
  } finally {
    wiki.deleteTiddler(prompt.title);
  }
  expect(wikiGuide(wiki).directory).toEqual(original.directory);
});

it('allows local edits but never reassigns an override to a different plugin', () => {
  const { wiki } = tw;
  const title = 'Board actions';
  wiki.addTiddler({ title, tags: [actionsTag], text: 'Local instructions' });
  try {
    expect(wikiGuide(wiki).instructions(board).actions).toEqual([{ title, text: 'Local instructions' }]);
    wiki.setText(title, 'plugin', undefined, other);
    expect(wikiGuide(wiki).instructions(board).actions).toEqual([]);
    expect(wikiGuide(wiki).instructions(other).actions).not.toContainEqual({ title, text: 'Local instructions' });
  } finally {
    wiki.deleteTiddler(title);
  }
});
