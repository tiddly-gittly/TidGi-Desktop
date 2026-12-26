// @vitest-environment node
import { WikiChannel } from '@/constants/channels';
import type { IWikiService } from '@services/wiki/interface';
import { WikiOperationsInWikiWorker } from '@services/wiki/wikiOperations/executor/wikiOperationInServer';
import { watchComposerSources } from '@services/wiki/wikiWorker/watchComposerSources';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ITiddlyWiki } from 'tiddlywiki';
import { expect, it } from 'vitest';
import { readWikiOfferings, wikiDigest } from '../wikiWorkflowSource';

const { TiddlyWiki } = createRequire(import.meta.url)('tiddlywiki') as { TiddlyWiki: () => ITiddlyWiki };

it('reads effective tagged shadows, overrides and metadata through the real Wiki operations without importing MJS', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tidgi-workflow-'));
  try {
    const tw = TiddlyWiki();
    tw.boot.argv = [directory, '--version'];
    const plugin = '$:/plugins/example/workflows';
    const title = `${plugin}/Review.mjs`;
    const source = 'throw new Error("not imported"); export default () => 1';
    const tags = ['$:/tags/AI/Workflow'];
    const shadow = { title, tags, 'ai-workflow': 'mjs@1', text: source, metadata: 'Review metadata', creator: 'Editor', category: 'example' };
    tw.preloadTiddler({
      title: plugin,
      type: 'application/json',
      'plugin-type': 'plugin',
      text: JSON.stringify({ tiddlers: { [title]: shadow } }),
    });
    await new Promise<void>(resolve => {
      tw.boot.boot(resolve);
    });
    tw.wiki.addTiddlers([
      { title: 'Review metadata', type: 'application/json', text: JSON.stringify({ caption: 'Review', version: '2' }) },
      { title: 'Draft', tags, 'ai-workflow': 'mjs@1', 'draft.of': 'Review', text: source },
      { title: 'Missing protocol', tags, text: source },
      { title: 'Unsupported protocol', tags, 'ai-workflow': 'mjs@2', text: source },
      { title: 'Manifest only', tags, type: 'application/json', text: JSON.stringify({ 'ai-workflow': 'mjs@1', entry: title }) },
    ]);
    const worker = new WikiOperationsInWikiWorker();
    worker.setWikiInstance(tw, 'test');
    const queries: string[] = [];
    const wiki = {
      async wikiOperationInServer(channel: keyof typeof worker.wikiOperationsInServer, workspaceId: string, args: unknown[]) {
        expect(workspaceId).toBe('test');
        if (channel === WikiChannel.getTiddlersAsJson) queries.push(String(args[0]));
        const result: unknown = await Reflect.apply(worker.wikiOperationsInServer[channel], undefined, structuredClone(args));
        return structuredClone(result);
      },
    } as unknown as IWikiService;
    const list = (onlyTitle?: string) => readWikiOfferings(wiki, { workspaceId: 'test', workspaceName: 'Test Wiki' }, onlyTitle);
    const initial = await list();
    expect(await list(title)).toEqual(initial);
    expect(initial).toMatchObject([{
      protocol: 'mjs@1',
      label: 'Review',
      origins: [`shadow:${plugin}`, 'local'],
      info: { entry: title, plugin, version: '2', digest: wikiDigest(source), override: false },
    }]);
    tw.wiki.addTiddler(shadow);
    const overridden = await list();
    expect(overridden).toMatchObject([{ info: { override: true, plugin } }]);
    expect(overridden[0].key).not.toBe(initial[0].key);
    tw.wiki.addTiddler({ ...shadow, tags: [] });
    expect(await list()).toEqual([]);
    expect(await list(title)).toEqual([]);
    tw.wiki.deleteTiddler(title);
    expect(await list()).toEqual(initial);

    // Move the existing shadow past two page boundaries without changing its approval key.
    const earlier = Array.from({ length: 128 }, (_, index) => ({
      title: `${plugin}/Flow-${String(index).padStart(3, '0')}.mjs`,
      tags,
      'ai-workflow': 'mjs@1',
      text: `export default () => ${index}`,
    }));
    tw.wiki.addTiddlers(earlier.toReversed());
    queries.length = 0;
    const offerings = await list();
    expect(offerings.map(item => item.info.title)).toEqual([...earlier.map(item => item.title), title]);
    expect(offerings.at(-1)).toEqual(initial[0]);
    expect(queries).toHaveLength(3);
    for (const [index, suffix] of ['sort[title]limit[64]', 'sort[title]rest[64]limit[64]', 'sort[title]rest[128]limit[64]'].entries()) {
      expect(queries[index]).toContain(suffix);
    }
    queries.length = 0;
    expect(await list('bad] [all[tiddlers]')).toEqual([]);
    expect(await list(title)).toEqual(initial);
    expect(queries).toEqual([`[[${title}]tag[${tags[0]}]!is[draft]]`]);
    const changed = watchComposerSources(tw.wiki);
    tw.wiki.setText('Review metadata', 'text', undefined, '{"version":"3"}');
    expect(changed('Review metadata')).toBe(true);
    expect((await list(title))[0].key).not.toBe(initial[0].key);
    tw.wiki.addTiddler({ ...shadow, 'draft.of': title });
    expect(await list(title)).toEqual([]);

    const example = tw.loadTiddlersFromFile(path.resolve('features/fixtures/wiki-workflow.tid'));
    tw.wiki.addTiddlers(example.tiddlers);
    expect(await list('Review example')).toMatchObject([{
      protocol: 'mjs@1',
      label: 'Review',
      origins: ['local'],
      source: expect.stringContaining('ctx.finish("Review complete")'),
      info: { approved: false, entry: 'Review example' },
    }]);
  } finally {
    await rmdir(directory);
  }
});

it('skips a full page of unsupported declarations without reading any of their references', async () => {
  const tags = ['$:/tags/AI/Workflow'];
  const protocols = [undefined, 'mjs@2', 'mjs', 'MJS@1', ' mjs@1 ', ['mjs@1']];
  const invalid = Array.from({ length: 64 }, (_, index) => ({
    title: `Unsupported ${index}`,
    tags,
    'ai-workflow': protocols[index % protocols.length],
    type: 'application/json',
    text: '{"ai-workflow":"mjs@1","metadata":"Details","entry":"Program"}',
  }));
  const valid = { title: 'Valid', tags, 'ai-workflow': 'mjs@1', text: 'export default () => 1' };
  const reads: string[] = [];
  const wiki = {
    async wikiOperationInServer(channel: WikiChannel, _workspace: string, [query]: string[]) {
      if (channel === WikiChannel.getTiddlersAsJson) return query.includes('rest[64]') ? [valid] : invalid;
      reads.push(query);
      return [];
    },
  } as unknown as IWikiService;
  expect(await readWikiOfferings(wiki, { workspaceId: 'test', workspaceName: 'Test Wiki' })).toMatchObject([{ label: 'Valid' }]);
  expect(reads).toEqual([expect.stringContaining('[[Valid]')]);
});

it('stops on a repeated worker page without processing the same workflow twice', async () => {
  let pages = 0;
  const page = Array.from({ length: 64 }, (_, index) => ({
    title: `Workflow ${index}`,
    tags: ['$:/tags/AI/Workflow'],
    'ai-workflow': 'mjs@1',
    text: `export default () => ${index}`,
  }));
  const wiki = {
    async wikiOperationInServer(channel: WikiChannel) {
      if (channel !== WikiChannel.getTiddlersAsJson) return [];
      if (++pages > 2) throw new Error('Repeated page');
      return page;
    },
  } as unknown as IWikiService;
  expect(await readWikiOfferings(wiki, { workspaceId: 'test', workspaceName: 'Test Wiki' })).toHaveLength(64);
  expect(pages).toBe(2);
});
